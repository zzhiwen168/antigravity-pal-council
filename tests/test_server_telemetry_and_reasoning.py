"""Regression tests for PAL MCP Server telemetry, reasoning_effort, SSE streaming,
non-blocking concurrency, and optional fallback model switching.

Run with:
    python tests/test_server_telemetry_and_reasoning.py
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import threading
import time
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

REPO_ROOT = Path(__file__).resolve().parent.parent
SERVER_DIR = REPO_ROOT / "server"
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))

from providers.openai_compatible import OpenAICompatibleProvider  # noqa: E402
from providers.registry import ModelProviderRegistry  # noqa: E402
from providers.shared import ModelCapabilities, ModelResponse, ProviderType  # noqa: E402
from tools.consensus import ConsensusTool  # noqa: E402
from utils import env as env_utils  # noqa: E402
from utils import usage_logger  # noqa: E402
from utils.execution_helpers import (  # noqa: E402
    generate_content_async,
    get_consensus_concurrency,
    is_transient_service_error,
    run_in_thread_with_context,
)


class _DummyOpenAIProvider(OpenAICompatibleProvider):
    FRIENDLY_NAME = "Dummy OpenAI"

    def __init__(self, capabilities_map: dict[str, ModelCapabilities], fake_client=None):
        self._caps_map = capabilities_map
        super().__init__(api_key="test-key", base_url="http://127.0.0.1:9999/v1")
        if fake_client is not None:
            self._client = fake_client

    def get_provider_type(self) -> ProviderType:
        return ProviderType.CUSTOM

    def get_all_model_capabilities(self) -> dict[str, ModelCapabilities]:
        return self._caps_map


def _make_caps(model_name: str, *, thinking: bool = True, default_effort: str | None = None) -> ModelCapabilities:
    return ModelCapabilities(
        provider=ProviderType.CUSTOM,
        model_name=model_name,
        friendly_name=model_name,
        context_window=200000,
        max_output_tokens=32768,
        supports_extended_thinking=thinking,
        supports_streaming=True,
        default_reasoning_effort=default_effort,
    )


def _fake_stream_chunk(
    *,
    content: str | None = None,
    reasoning_content: str | None = None,
    finish_reason: str | None = None,
    model: str = "gpt-5.2",
    usage=None,
):
    delta = types.SimpleNamespace(content=content, reasoning_content=reasoning_content)
    choice = types.SimpleNamespace(delta=delta, finish_reason=finish_reason)
    return types.SimpleNamespace(
        id="chatcmpl-test",
        created=1700000000,
        model=model,
        choices=[choice],
        usage=usage,
    )


def _fake_usage(prompt=120, completion=80, cached=40, reasoning=50, total=200):
    return types.SimpleNamespace(
        prompt_tokens=prompt,
        completion_tokens=completion,
        total_tokens=total,
        prompt_tokens_details=types.SimpleNamespace(cached_tokens=cached),
        completion_tokens_details=types.SimpleNamespace(reasoning_tokens=reasoning),
    )


def _set_test_env(mapping: dict[str, str]):
    env_utils.reload_env({"PAL_MCP_FORCE_ENV_OVERRIDE": "true", **mapping})


class TestReasoningEffortPolicy(unittest.TestCase):
    def setUp(self):
        _set_test_env({})

    def test_floor_blocks_downgrade_and_allows_upgrade(self):
        _set_test_env({"DEFAULT_REASONING_EFFORT": "xhigh", "REASONING_EFFORT_POLICY": "floor"})
        caps = _make_caps("gpt-5.2")

        # Explicit downgrade to medium is lifted to xhigh floor
        self.assertEqual(
            OpenAICompatibleProvider._resolve_reasoning_effort("gpt-5.2", caps, "medium", thinking_mode_explicit=True),
            ("xhigh", "xhigh"),
        )
        # Explicit upgrade to max is allowed
        self.assertEqual(
            OpenAICompatibleProvider._resolve_reasoning_effort("gpt-5.2", caps, "max", thinking_mode_explicit=True),
            ("max", "max"),
        )

    def test_lock_and_override_policies(self):
        caps = _make_caps("gpt-5.2")

        _set_test_env({"DEFAULT_REASONING_EFFORT": "xhigh", "REASONING_EFFORT_POLICY": "lock"})
        self.assertEqual(
            OpenAICompatibleProvider._resolve_reasoning_effort("gpt-5.2", caps, "max", thinking_mode_explicit=True),
            ("xhigh", "xhigh"),
        )

        _set_test_env({"DEFAULT_REASONING_EFFORT": "xhigh", "REASONING_EFFORT_POLICY": "override"})
        self.assertEqual(
            OpenAICompatibleProvider._resolve_reasoning_effort("gpt-5.2", caps, "low", thinking_mode_explicit=True),
            ("low", "low"),
        )

    def test_inline_cpa_suffix_and_off_and_model_family_clamping(self):
        caps = _make_caps("gpt-5.2")
        self.assertEqual(
            OpenAICompatibleProvider._resolve_reasoning_effort("gpt-5.2(high)", caps, "low", thinking_mode_explicit=True),
            (None, "high"),
        )

        off_caps = _make_caps("gpt-5.2", default_effort="off")
        self.assertEqual(
            OpenAICompatibleProvider._resolve_reasoning_effort("gpt-5.2", off_caps, "xhigh", thinking_mode_explicit=True),
            (None, None),
        )

        # GPT-6 rejects none/minimal -> low; legacy O-series clamps xhigh/max -> high
        self.assertEqual(OpenAICompatibleProvider._normalize_effort_for_model("minimal", "gpt-6-demo"), "low")
        self.assertEqual(OpenAICompatibleProvider._normalize_effort_for_model("xhigh", "gpt-6-demo"), "xhigh")
        self.assertEqual(OpenAICompatibleProvider._normalize_effort_for_model("xhigh", "o3-mini"), "high")
        self.assertEqual(OpenAICompatibleProvider._normalize_effort_for_model("none", "o3-mini"), "low")


class TestStreamingAnd400Adaptation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.log_path = Path(self.tmp.name) / "usage_history.jsonl"
        os.environ["PAL_USAGE_LOG_PATH"] = str(self.log_path)
        os.environ["PAL_LOG_PROMPT_PREVIEW"] = "false"
        _set_test_env(
            {
                "PAL_OPENAI_INTERNAL_STREAMING": "true",
                "DEFAULT_REASONING_EFFORT": "xhigh",
                "REASONING_EFFORT_POLICY": "floor",
            }
        )

    def tearDown(self):
        os.environ.pop("PAL_USAGE_LOG_PATH", None)
        os.environ.pop("PAL_LOG_PROMPT_PREVIEW", None)
        self.tmp.cleanup()

    def test_sse_assembly_ttft_reasoning_chars_and_privacy(self):
        secret_thought = "TOP_SECRET_CHAIN_OF_THOUGHT_DO_NOT_LOG"
        chunks = [
            _fake_stream_chunk(reasoning_content=secret_thought),
            _fake_stream_chunk(content="Hello "),
            _fake_stream_chunk(content="world!", finish_reason="stop", usage=_fake_usage()),
        ]
        captured_kwargs = []

        def fake_create(**kwargs):
            captured_kwargs.append(dict(kwargs))
            return iter(chunks)

        fake_client = types.SimpleNamespace(
            chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=fake_create))
        )
        provider = _DummyOpenAIProvider({"gpt-5.2": _make_caps("gpt-5.2")}, fake_client=fake_client)
        usage_logger.wrap_provider_for_usage_logging(provider)

        resp = provider.generate_content(prompt="Say hello", model_name="gpt-5.2")
        self.assertEqual(resp.content, "Hello world!")
        self.assertTrue(captured_kwargs[0]["stream"])
        self.assertEqual(captured_kwargs[0]["stream_options"], {"include_usage": True})
        self.assertEqual(captured_kwargs[0]["reasoning_effort"], "xhigh")
        self.assertTrue(resp.metadata["internal_stream"])
        self.assertIsNotNone(resp.metadata["ttft_ms"])
        self.assertGreaterEqual(resp.metadata["ttft_ms"], 0)
        self.assertEqual(resp.metadata["reasoning_chars"], len(secret_thought))
        self.assertEqual(resp.metadata["retry_count"], 0)

        # Verify JSONL recorded numeric stats ONLY — never the raw reasoning text
        raw_log = self.log_path.read_text(encoding="utf-8")
        self.assertNotIn(secret_thought, raw_log)
        rec = json.loads(raw_log.strip().splitlines()[-1])
        self.assertEqual(rec["reasoning_chars"], len(secret_thought))
        self.assertEqual(rec["reasoning_tokens"], 50)
        self.assertEqual(rec["cached_tokens"], 40)
        self.assertTrue(rec["internal_stream"])
        self.assertIsNotNone(rec["ttft_ms"])
        self.assertEqual(rec["prompt_preview"], "")

    def test_400_adaptation_for_stream_options_and_reasoning_effort(self):
        calls = []

        class BadReq400(Exception):
            status_code = 400

        def fake_create(**kwargs):
            calls.append(dict(kwargs))
            if "stream_options" in kwargs:
                raise BadReq400("400 extra_forbidden: stream_options not supported")
            if kwargs.get("reasoning_effort") == "xhigh":
                raise BadReq400("400 invalid reasoning_effort value 'xhigh'")
            return iter([_fake_stream_chunk(content="Adapted OK", finish_reason="stop", usage=_fake_usage())])

        fake_client = types.SimpleNamespace(
            chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=fake_create))
        )
        provider = _DummyOpenAIProvider({"gpt-5.2": _make_caps("gpt-5.2")}, fake_client=fake_client)
        resp = provider.generate_content(prompt="Test adapt", model_name="gpt-5.2")

        self.assertEqual(resp.content, "Adapted OK")
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[2].get("reasoning_effort"), "high")
        self.assertNotIn("stream_options", calls[2])
        self.assertEqual(resp.metadata["reasoning_effort"], "high")


class TestUsageLoggerSafetyAndConcurrency(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.log_path = Path(self.tmp.name) / "usage_history.jsonl"
        os.environ["PAL_USAGE_LOG_PATH"] = str(self.log_path)

    def tearDown(self):
        os.environ.pop("PAL_USAGE_LOG_PATH", None)
        os.environ.pop("PAL_LOG_PROMPT_PREVIEW", None)
        self.tmp.cleanup()

    def test_telemetry_failure_never_breaks_provider_response(self):
        class GoodProvider:
            FRIENDLY_NAME = "Good"

            def get_provider_type(self):
                return ProviderType.CUSTOM

            def generate_content(self, prompt, model_name, **kwargs):
                return ModelResponse(
                    content="Safe output",
                    usage={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
                    model_name=model_name,
                    friendly_name="Good",
                    provider=ProviderType.CUSTOM,
                )

        provider = usage_logger.wrap_provider_for_usage_logging(GoodProvider())
        with patch.object(usage_logger, "append_usage_record", side_effect=OSError("disk full")):
            resp = provider.generate_content(prompt="hello", model_name="gpt-5.2")
        self.assertEqual(resp.content, "Safe output")

    def test_secret_redaction_and_unicode_line_separator_escaping(self):
        os.environ["PAL_LOG_PROMPT_PREVIEW"] = "true"
        token, ctx = usage_logger.begin_tool_context(
            "chat",
            {
                "prompt": "Key sk-proj-ABCDEF1234567890abcd and Bearer secret_token_123456789 \u2028 line2 \u2029 line3"
            },
        )
        try:
            self.assertNotIn("ABCDEF1234567890abcd", ctx["prompt_preview"])
            self.assertNotIn("secret_token_123456789", ctx["prompt_preview"])
            self.assertIn("[REDACTED", ctx["prompt_preview"])
            dumped = usage_logger._dumps_jsonl_line({"text": "a\u2028b\u2029c"})
            self.assertNotIn("\u2028", dumped)
            self.assertNotIn("\u2029", dumped)
            self.assertIn("\\u2028", dumped)
            self.assertIn("\\u2029", dumped)
        finally:
            usage_logger.end_tool_context(token, ctx)

    def test_append_only_link_event(self):
        class OkProvider:
            FRIENDLY_NAME = "Ok"

            def get_provider_type(self):
                return ProviderType.CUSTOM

            def generate_content(self, prompt, model_name, **kwargs):
                return ModelResponse(
                    content="ok",
                    usage={"input_tokens": 5, "output_tokens": 5, "total_tokens": 10},
                    model_name=model_name,
                    friendly_name="Ok",
                    provider=ProviderType.CUSTOM,
                )

        provider = usage_logger.wrap_provider_for_usage_logging(OkProvider())
        tok, ctx = usage_logger.begin_tool_context("chat", {"prompt": "hi"})
        provider.generate_content(prompt="hi", model_name="gpt-5.2")
        fake_result = [types.SimpleNamespace(text=json.dumps({"continuation_id": "thread-abc-123"}))]
        usage_logger.end_tool_context(tok, ctx, result=fake_result)

        lines = [json.loads(ln) for ln in self.log_path.read_text(encoding="utf-8").strip().split("\n")]
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["record_type"], "call")
        self.assertEqual(lines[1]["record_type"], "link")
        self.assertEqual(lines[1]["continuation_id"], "thread-abc-123")
        self.assertEqual(lines[1]["record_ids"], [lines[0]["id"]])

    def test_concurrent_contextvars_isolation(self):
        class SlowProvider:
            FRIENDLY_NAME = "Slow"

            def get_provider_type(self):
                return ProviderType.CUSTOM

            def generate_content(self, prompt, model_name, **kwargs):
                time.sleep(0.05)
                return ModelResponse(
                    content=f"echo:{prompt}",
                    usage={"input_tokens": 10, "output_tokens": 10, "total_tokens": 20},
                    model_name=model_name,
                    friendly_name="Slow",
                    provider=ProviderType.CUSTOM,
                )

        provider = usage_logger.wrap_provider_for_usage_logging(SlowProvider())

        async def _run_one(tool_name: str, model_name: str):
            tok, ctx = usage_logger.begin_tool_context(tool_name, {"continuation_id": f"cid-{tool_name}"})
            try:
                return await run_in_thread_with_context(provider.generate_content, prompt=tool_name, model_name=model_name)
            finally:
                usage_logger.end_tool_context(tok, ctx)

        async def _main():
            return await asyncio.gather(
                _run_one("codereview", "gpt-5.2"),
                _run_one("thinkdeep", "claude-sonnet-4-5"),
            )

        res = asyncio.run(_main())
        self.assertEqual([r.content for r in res], ["echo:codereview", "echo:thinkdeep"])
        recs = [json.loads(ln) for ln in self.log_path.read_text(encoding="utf-8").strip().split("\n")]
        by_tool = {r["tool_name"]: r for r in recs}
        self.assertEqual(by_tool["codereview"]["continuation_id"], "cid-codereview")
        self.assertEqual(by_tool["thinkdeep"]["continuation_id"], "cid-thinkdeep")
        self.assertNotEqual(by_tool["codereview"]["call_group_id"], by_tool["thinkdeep"]["call_group_id"])


class TestFallbackAndParallelConsensus(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.log_path = Path(self.tmp.name) / "usage_history.jsonl"
        os.environ["PAL_USAGE_LOG_PATH"] = str(self.log_path)
        _set_test_env({})

    def tearDown(self):
        os.environ.pop("PAL_USAGE_LOG_PATH", None)
        _set_test_env({})
        self.tmp.cleanup()

    def test_fallback_model_switches_on_503_and_skips_on_400(self):
        class FailingPrimary:
            FRIENDLY_NAME = "Primary"

            def __init__(self, exc):
                self._exc = exc

            def get_provider_type(self):
                return ProviderType.CUSTOM

            def _resolve_model_name(self, name):
                return name

            def generate_content(self, prompt, model_name, **kwargs):
                err = self._exc
                err._pal_retry_count = 3
                raise err

        class HealthyBackup:
            FRIENDLY_NAME = "Backup"

            def get_provider_type(self):
                return ProviderType.CUSTOM

            def _resolve_model_name(self, name):
                return name

            def get_capabilities(self, name):
                return _make_caps(name)

            def generate_content(self, prompt, model_name, **kwargs):
                return ModelResponse(
                    content="Recovered by backup",
                    usage={"input_tokens": 30, "output_tokens": 20, "total_tokens": 50},
                    model_name=model_name,
                    friendly_name="Backup",
                    provider=ProviderType.CUSTOM,
                    metadata={"model": model_name, "reasoning_effort": "xhigh", "internal_stream": True, "ttft_ms": 120},
                )

        _set_test_env({"PAL_FALLBACK_MODEL": "gpt-6-backup"})
        primary_503 = usage_logger.wrap_provider_for_usage_logging(
            FailingPrimary(RuntimeError("Custom API error after 4 attempts: 503 Service temporarily unavailable"))
        )
        backup = usage_logger.wrap_provider_for_usage_logging(HealthyBackup())

        with patch.object(ModelProviderRegistry, "get_provider_for_model", return_value=backup):
            tok, ctx = usage_logger.begin_tool_context("chat", {})
            try:
                resp = asyncio.run(generate_content_async(primary_503, prompt="ping", model_name="gpt-6-primary"))
            finally:
                usage_logger.end_tool_context(tok, ctx)

        self.assertEqual(resp.content, "Recovered by backup")
        self.assertEqual(resp.metadata["fallback_from"], "gpt-6-primary")

        recs = [json.loads(ln) for ln in self.log_path.read_text(encoding="utf-8").strip().split("\n")]
        self.assertEqual(len(recs), 2)
        self.assertEqual(recs[0]["status"], "error")
        self.assertEqual(recs[0]["retry_count"], 3)
        self.assertEqual(recs[1]["status"], "ok")
        self.assertEqual(recs[1]["model_requested"], "gpt-6-primary")
        self.assertEqual(recs[1]["model_used"], "gpt-6-backup")
        self.assertEqual(recs[1]["fallback_from"], "gpt-6-primary")
        self.assertEqual(recs[0]["call_group_id"], recs[1]["call_group_id"])

        # Permanent 400 error MUST NOT trigger fallback
        err_400 = RuntimeError("Error code: 400 - invalid request")
        self.assertFalse(is_transient_service_error(err_400))
        primary_400 = FailingPrimary(err_400)
        with patch.object(ModelProviderRegistry, "get_provider_for_model", return_value=backup) as mock_get:
            with self.assertRaises(RuntimeError):
                asyncio.run(generate_content_async(primary_400, prompt="ping", model_name="gpt-6-primary"))
            mock_get.assert_not_called()

    def test_consensus_concurrency_parallel_and_sequential(self):
        _set_test_env({"PAL_CONSENSUS_CONCURRENCY": "2"})
        self.assertEqual(get_consensus_concurrency(), 2)
        _set_test_env({"PAL_CONSENSUS_CONCURRENCY": "99"})
        self.assertEqual(get_consensus_concurrency(), 5)
        _set_test_env({"PAL_CONSENSUS_CONCURRENCY": "0"})
        self.assertEqual(get_consensus_concurrency(), 1)

        # Parallel step 1 executes both models concurrently
        _set_test_env({"PAL_CONSENSUS_CONCURRENCY": "2"})
        tool = ConsensusTool()
        active_lock = threading.Lock()
        active_now = {"count": 0, "peak": 0}

        async def fake_consult(mc, request, original_proposal=None):
            def _blocking():
                with active_lock:
                    active_now["count"] += 1
                    active_now["peak"] = max(active_now["peak"], active_now["count"])
                time.sleep(0.08)
                with active_lock:
                    active_now["count"] -= 1
                return {
                    "model": mc["model"],
                    "stance": mc.get("stance", "neutral"),
                    "status": "success",
                    "verdict": f"verdict:{mc['model']}:{mc.get('stance')}",
                }

            return await run_in_thread_with_context(_blocking)

        tool._consult_model = fake_consult
        out = asyncio.run(
            tool.execute_workflow(
                {
                    "step": "Evaluate adopting event sourcing",
                    "step_number": 1,
                    "total_steps": 2,
                    "next_step_required": True,
                    "findings": "Initial neutral assessment",
                    "models": [
                        {"model": "gpt-5.2", "stance": "for"},
                        {"model": "claude-sonnet-4-5", "stance": "against"},
                    ],
                }
            )
        )
        payload = json.loads(out[0].text)
        self.assertTrue(payload["consensus_complete"])
        self.assertTrue(payload["parallel_execution"])
        self.assertFalse(payload["next_step_required"])
        self.assertEqual(len(payload["model_responses"]), 2)
        self.assertEqual(payload["model_responses"][0]["model"], "gpt-5.2")
        self.assertEqual(payload["model_responses"][1]["model"], "claude-sonnet-4-5")
        self.assertGreaterEqual(active_now["peak"], 2)

        # Sequential mode (PAL_CONSENSUS_CONCURRENCY=1) consults one model per step
        _set_test_env({"PAL_CONSENSUS_CONCURRENCY": "1"})
        seq_tool = ConsensusTool()
        seq_tool._consult_model = fake_consult
        out_seq = asyncio.run(
            seq_tool.execute_workflow(
                {
                    "step": "Evaluate adopting event sourcing",
                    "step_number": 1,
                    "total_steps": 2,
                    "next_step_required": True,
                    "findings": "Initial neutral assessment",
                    "models": [
                        {"model": "gpt-5.2", "stance": "for"},
                        {"model": "claude-sonnet-4-5", "stance": "against"},
                    ],
                }
            )
        )
        seq_payload = json.loads(out_seq[0].text)
        self.assertTrue(seq_payload["next_step_required"])
        self.assertNotIn("parallel_execution", seq_payload)
        self.assertEqual(seq_payload["model_consulted"], "gpt-5.2")
        self.assertEqual(len(seq_payload["accumulated_responses"]), 1)


class TestClinkSecurityAuditAndLifecycle(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        _set_test_env({"DEFAULT_REASONING_EFFORT": "xhigh", "PAL_CLI_ALLOW_WRITE": "true"})

    def tearDown(self):
        _set_test_env({})
        self.tmp.cleanup()

    def test_sandbox_policy_working_dir_and_command_builders(self):
        from clink.agents.base import CLIAgentError
        from clink.agents.claude import ClaudeAgent
        from clink.agents.codex import CodexAgent
        from clink.agents.gemini import GeminiAgent
        from clink.audit import resolve_sandbox_mode, validate_working_directory
        from clink.models import CLIRunOptions
        from clink.registry import ClinkRegistry

        # danger-full-access is NEVER permitted
        with self.assertRaises(ValueError):
            resolve_sandbox_mode("danger-full-access")

        # Host policy PAL_CLI_ALLOW_WRITE=false fails closed (no silent downgrade)
        _set_test_env({"PAL_CLI_ALLOW_WRITE": "false"})
        with self.assertRaises(ValueError):
            resolve_sandbox_mode("workspace-write")
        self.assertEqual(resolve_sandbox_mode(None, role_name="codereviewer"), ("read-only", "read-only"))

        # Working directory validation rejects filesystem root & paths outside PAL_CLI_ALLOWED_ROOTS
        root_dir = Path(self.tmp.name).anchor
        with self.assertRaises(ValueError):
            validate_working_directory(root_dir)

        allowed_sub = Path(self.tmp.name) / "allowed_repo"
        outside_sub = Path(self.tmp.name) / "outside_repo"
        allowed_sub.mkdir()
        outside_sub.mkdir()
        _set_test_env({"PAL_CLI_ALLOWED_ROOTS": str(allowed_sub), "PAL_CLI_ALLOW_WRITE": "true"})
        self.assertEqual(validate_working_directory(str(allowed_sub)), allowed_sub.resolve())
        with self.assertRaises(ValueError):
            validate_working_directory(str(outside_sub))

        # Verify built-in CLI configs never include dangerous bypass flags and enforce sandbox flags
        reg = ClinkRegistry()
        codex_cfg = reg.get_client("codex")
        self.assertNotIn("--dangerously-bypass-approvals-and-sandbox", codex_cfg.config_args)
        codex_agent = CodexAgent(codex_cfg)
        codex_cmd = codex_agent._build_command(
            role=codex_cfg.get_role("codereviewer"),
            system_prompt=None,
            run_options=CLIRunOptions(
                working_directory=allowed_sub,
                sandbox_mode="read-only",
                model="gpt-5.2",
                reasoning_effort="xhigh",
            ),
        )
        self.assertIn("-s", codex_cmd)
        self.assertEqual(codex_cmd[codex_cmd.index("-s") + 1], "read-only")
        self.assertIn("-C", codex_cmd)
        self.assertIn("-m", codex_cmd)
        self.assertIn('model_reasoning_effort="xhigh"', codex_cmd)

        claude_cfg = reg.get_client("claude")
        claude_agent = ClaudeAgent(claude_cfg)
        claude_ro = claude_agent._build_command(
            role=claude_cfg.get_role("codereviewer"),
            system_prompt="Review",
            run_options=CLIRunOptions(sandbox_mode="read-only", reasoning_effort="xhigh"),
        )
        self.assertIn("plan", claude_ro)
        self.assertIn("--disallowedTools", claude_ro)
        self.assertIn("--permission-prompts", claude_ro)

        claude_rw = claude_agent._build_command(
            role=claude_cfg.get_role("default"),
            system_prompt="Edit",
            run_options=CLIRunOptions(sandbox_mode="workspace-write", reasoning_effort="minimal"),
        )
        self.assertIn("acceptEdits", claude_rw)
        self.assertIn("low", claude_rw)

        # Gemini fails closed on workspace-write
        gemini_cfg = reg.get_client("gemini")
        self.assertNotIn("--yolo", gemini_cfg.config_args)
        with self.assertRaises(CLIAgentError):
            GeminiAgent(gemini_cfg)._build_command(
                role=gemini_cfg.get_role("default"),
                system_prompt=None,
                run_options=CLIRunOptions(sandbox_mode="workspace-write"),
            )

    def test_codex_parser_audit_trail_pruning_and_git_diff(self):
        import subprocess
        from clink.audit import build_audit_trail, capture_git_snapshot, diff_git_snapshots
        from clink.parsers.codex import CodexJSONLParser
        from clink.registry import ClinkRegistry
        from tools.clink import CLinkTool

        # 1. Independent pre/post git snapshot detects tracked edits, dirty-file re-edits, AND untracked files
        repo = Path(self.tmp.name) / "repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=str(repo), check=True)
        subprocess.run(["git", "config", "user.email", "ci@example.com"], cwd=str(repo), check=True)
        subprocess.run(["git", "config", "user.name", "CI"], cwd=str(repo), check=True)
        tracked = repo / "app.py"
        tracked.write_text("x = 1\n", encoding="utf-8")
        subprocess.run(["git", "add", "app.py"], cwd=str(repo), check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(repo), check=True)

        # Dirty tracked file BEFORE CLI runs
        tracked.write_text("x = 2\n", encoding="utf-8")
        before = capture_git_snapshot(repo)
        self.assertTrue(before["available"])
        self.assertTrue(before["dirty"])

        # Simulate CLI modifying the already-dirty tracked file AND adding an untracked file
        tracked.write_text("x = 3\n", encoding="utf-8")
        (repo / "new_untracked.py").write_text("y = 4\n", encoding="utf-8")
        after = capture_git_snapshot(repo)
        fs_diff = diff_git_snapshots(before, after)
        self.assertTrue(fs_diff["fs_audit_complete"])
        self.assertTrue(fs_diff["dirty_before_run"])
        self.assertIn("app.py", fs_diff["files_changed_observed"]["modified"])
        self.assertIn("new_untracked.py", fs_diff["files_changed_observed"]["untracked"])

        # 2. Codex JSONL parser normalizes cached_input_tokens without double-counting and captures commands/files
        jsonl_out = "\n".join(
            [
                json.dumps({"type": "thread.started", "model": "gpt-5.2"}),
                json.dumps(
                    {
                        "type": "item.completed",
                        "item": {
                            "type": "command_execution",
                            "command": "rm -rf /tmp/stale && git status",
                            "exit_code": 0,
                            "status": "completed",
                        },
                    }
                ),
                json.dumps(
                    {
                        "type": "item.completed",
                        "item": {
                            "type": "file_change",
                            "changes": [{"path": "app.py", "kind": "update"}],
                        },
                    }
                ),
                json.dumps(
                    {
                        "type": "item.completed",
                        "item": {"type": "agent_message", "text": "Audit complete."},
                    }
                ),
                json.dumps(
                    {
                        "type": "turn.completed",
                        "usage": {"input_tokens": 1000, "cached_input_tokens": 600, "output_tokens": 200},
                    }
                ),
            ]
        )
        parsed = CodexJSONLParser().parse(jsonl_out, "")
        self.assertEqual(parsed.content, "Audit complete.")
        self.assertEqual(parsed.metadata["usage"]["input_tokens"], 1000)
        self.assertEqual(parsed.metadata["usage"]["cached_tokens"], 600)
        self.assertEqual(parsed.metadata["usage"]["output_tokens"], 200)
        self.assertEqual(parsed.metadata["usage"]["total_tokens"], 1200)

        audit = build_audit_trail(
            cli_name="codex",
            role_name="default",
            working_directory=repo,
            requested_sandbox="workspace-write",
            effective_sandbox="workspace-write",
            enforcement_kind="os_sandbox",
            model_used="gpt-5.2",
            reasoning_effort="xhigh",
            return_code=0,
            parsed_metadata=parsed.metadata,
            fs_diff=fs_diff,
        )
        self.assertTrue(audit["audit_complete"])
        self.assertTrue(audit["requires_host_review"])
        self.assertEqual(len(audit["high_risk_commands"]), 1)
        self.assertIn("destructive_delete", audit["high_risk_commands"][0]["risk_flags"])

        # 3. Pruning raw events MUST preserve `audit_trail`
        tool = CLinkTool()
        codex_cfg = ClinkRegistry().get_client("codex")
        pruned = tool._prune_metadata(
            {"events": [{"type": "x"}], "audit_trail": audit},
            codex_cfg,
            reason="normal",
        )
        self.assertNotIn("events", pruned)
        self.assertEqual(pruned["audit_trail"]["total_observed_changes"], 2)

    def test_timeout_terminates_spawned_child_process_tree(self):
        from clink.agents.base import BaseCLIAgent, CLIAgentError
        from clink.models import ResolvedCLIClient, ResolvedCLIRole

        pid_file = Path(self.tmp.name) / "grandchild.pid"
        spawner_script = Path(self.tmp.name) / "spawn_tree.py"
        spawner_script.write_text(
            (
                "import subprocess, sys, time\n"
                "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                f"open({str(pid_file)!r}, 'w').write(str(child.pid))\n"
                "time.sleep(60)\n"
            ),
            encoding="utf-8",
        )
        prompt_file = Path(self.tmp.name) / "p.txt"
        prompt_file.write_text("test", encoding="utf-8")

        role = ResolvedCLIRole(name="default", prompt_path=prompt_file, role_args=[])
        client = ResolvedCLIClient(
            name="codex",
            executable=[sys.executable, str(spawner_script)],
            working_dir=Path(self.tmp.name),
            internal_args=[],
            config_args=[],
            env={},
            timeout_seconds=1,
            parser="codex_jsonl",
            runner="codex",
            roles={"default": role},
        )
        agent = BaseCLIAgent(client)
        with self.assertRaises(CLIAgentError):
            asyncio.run(agent.run(role=role, prompt="hi", files=[], images=[]))

        # Wait briefly and assert the spawned grandchild process is no longer alive
        time.sleep(0.3)
        self.assertTrue(pid_file.exists(), "Test helper should have recorded grandchild PID")
        grandchild_pid = int(pid_file.read_text(encoding="utf-8").strip())
        if os.name == "nt":
            import ctypes

            SYNCHRONIZE = 0x00100000
            handle = ctypes.windll.kernel32.OpenProcess(SYNCHRONIZE, False, grandchild_pid)
            if handle:
                wait_rc = ctypes.windll.kernel32.WaitForSingleObject(handle, 500)
                ctypes.windll.kernel32.CloseHandle(handle)
                self.assertEqual(wait_rc, 0, f"Grandchild process {grandchild_pid} survived timeout!")
        else:
            with self.assertRaises(ProcessLookupError):
                os.kill(grandchild_pid, 0)

    def test_workflow_mixin_resets_state_on_new_thread(self):
        from tools.thinkdeep import ThinkDeepTool

        tool = ThinkDeepTool()
        tool.work_history = [{"step": "stale prior session", "step_number": 1, "findings": "stale"}]
        tool.consolidated_findings.findings.append("Step 1: stale prior session")

        out = asyncio.run(
            tool.execute_workflow(
                {
                    "step": "Brand new investigation",
                    "step_number": 1,
                    "total_steps": 2,
                    "next_step_required": True,
                    "findings": "Fresh findings only",
                    "model": "gpt-5.2",
                }
            )
        )
        self.assertEqual(len(tool.work_history), 1)
        self.assertEqual(tool.work_history[0]["findings"], "Fresh findings only")
        self.assertEqual(len(tool.consolidated_findings.findings), 1)
        self.assertNotIn("stale", out[0].text)

    def test_cancelled_clink_records_telemetry_and_partial_usage(self):
        from clink.audit import get_cli_timeout_seconds
        from clink.models import ResolvedCLIClient, ResolvedCLIRole
        from tools.clink import CLinkTool

        # Verify generous default timeout (1800s) and clamping (60..7200)
        _set_test_env({})
        self.assertEqual(get_cli_timeout_seconds(), 1800)
        _set_test_env({"PAL_CLI_TIMEOUT_SECONDS": "2400"})
        self.assertEqual(get_cli_timeout_seconds(), 2400)
        _set_test_env({"PAL_CLI_TIMEOUT_SECONDS": "10"})
        self.assertEqual(get_cli_timeout_seconds(), 60)

        log_path = Path(self.tmp.name) / "clink_cancel_usage.jsonl"
        os.environ["PAL_USAGE_LOG_PATH"] = str(log_path)
        try:
            emitter = Path(self.tmp.name) / "emit_then_sleep.py"
            emitter.write_text(
                (
                    "import json, sys, time\n"
                    "print(json.dumps({'type':'thread.started','model':'gpt-5.2'}), flush=True)\n"
                    "print(json.dumps({'type':'item.completed','item':{'type':'command_execution','command':'git status','exit_code':0,'status':'completed'}}), flush=True)\n"
                    "print(json.dumps({'type':'turn.completed','usage':{'input_tokens':1500,'cached_input_tokens':500,'output_tokens':120}}), flush=True)\n"
                    "time.sleep(60)\n"
                ),
                encoding="utf-8",
            )
            prompt_file = Path(self.tmp.name) / "p.txt"
            prompt_file.write_text("review", encoding="utf-8")
            role = ResolvedCLIRole(name="default", prompt_path=prompt_file, role_args=[])
            fake_client = ResolvedCLIClient(
                name="codex",
                executable=[sys.executable, str(emitter)],
                working_dir=Path(self.tmp.name),
                internal_args=[],
                config_args=[],
                env={},
                timeout_seconds=1800,
                parser="codex_jsonl",
                runner="codex",
                roles={"default": role},
            )

            tool = CLinkTool()
            _set_test_env({"PAL_CLI_ALLOW_WRITE": "true", "DEFAULT_REASONING_EFFORT": "xhigh"})

            async def _run_and_cancel():
                with patch.object(tool._registry, "get_client", return_value=fake_client):
                    task = asyncio.create_task(
                        tool.execute(
                            {
                                "cli_name": "codex",
                                "working_directory": str(self.tmp.name),
                                "sandbox_mode": "read-only",
                                "prompt": "check repo",
                            }
                        )
                    )
                    await asyncio.sleep(0.5)
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await task

            asyncio.run(_run_and_cancel())

            lines = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").strip().splitlines()]
            self.assertEqual(len(lines), 1)
            rec = lines[0]
            self.assertEqual(rec["provider"], "cli:codex")
            self.assertEqual(rec["tool_name"], "clink")
            self.assertEqual(rec["status"], "error")
            self.assertIn("Cancelled by MCP client", rec["error"])
            self.assertEqual(rec["model_used"], "gpt-5.2")
            self.assertEqual(rec["reasoning_effort"], "xhigh")
            self.assertEqual(rec["input_tokens"], 1500)
            self.assertEqual(rec["cached_tokens"], 500)
            self.assertEqual(rec["output_tokens"], 120)
            self.assertEqual(rec["total_tokens"], 1620)
            self.assertEqual(rec["usage_source"], "api")
        finally:
            os.environ.pop("PAL_USAGE_LOG_PATH", None)

    def test_git_snapshot_does_not_deadlock_with_blocked_stdin_pipe(self):
        import subprocess

        repo = Path(self.tmp.name) / "stdin_pipe_repo"
        repo.mkdir()
        subprocess.run(["git", "init", "-q"], cwd=str(repo), stdin=subprocess.DEVNULL, check=True)
        subprocess.run(["git", "config", "user.email", "ci@example.com"], cwd=str(repo), stdin=subprocess.DEVNULL, check=True)
        subprocess.run(["git", "config", "user.name", "CI"], cwd=str(repo), stdin=subprocess.DEVNULL, check=True)
        (repo / "README.md").write_text("hello\n", encoding="utf-8")
        subprocess.run(["git", "add", "README.md"], cwd=str(repo), stdin=subprocess.DEVNULL, check=True)
        subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=str(repo), stdin=subprocess.DEVNULL, check=True)

        child_code = (
            "import json, sys, threading, time\n"
            "from pathlib import Path\n"
            f"sys.path.insert(0, {str(SERVER_DIR)!r})\n"
            "from clink.audit import capture_git_snapshot\n"
            "threading.Thread(target=sys.stdin.readline, daemon=True).start()\n"
            "time.sleep(0.15)\n"
            "snap = capture_git_snapshot(Path(sys.argv[1]))\n"
            "print(json.dumps({'available': snap['available'], 'dirty': snap['dirty']}), flush=True)\n"
        )
        proc = subprocess.Popen(
            [sys.executable, "-c", child_code, str(repo)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            # Deliberately keep proc.stdin open and idle to emulate an active MCP stdio server ReadFile(stdin)
            t0 = time.monotonic()
            line = ""
            assert proc.stdout is not None
            # Wait for child to finish while stdin remains open
            proc.wait(timeout=10)
            elapsed = time.monotonic() - t0
            line = proc.stdout.read().strip()
            err = proc.stderr.read().strip() if proc.stderr else ""
            self.assertEqual(proc.returncode, 0, f"Child failed: {err}")
            self.assertLess(elapsed, 8.0, f"capture_git_snapshot stalled for {elapsed:.2f}s")
            payload = json.loads(line)
            self.assertTrue(payload["available"])
            self.assertFalse(payload["dirty"])
        finally:
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except Exception:
                        pass
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

    def test_anyio_cancel_scope_still_kills_cli_and_logs_usage(self):
        try:
            import anyio
        except ImportError:
            self.skipTest("anyio not installed")

        from clink.models import ResolvedCLIClient, ResolvedCLIRole
        from tools.clink import CLinkTool

        log_path = Path(self.tmp.name) / "anyio_cancel_usage.jsonl"
        pid_file = Path(self.tmp.name) / "anyio_child.pid"
        os.environ["PAL_USAGE_LOG_PATH"] = str(log_path)
        try:
            emitter = Path(self.tmp.name) / "anyio_emitter.py"
            emitter.write_text(
                (
                    "import json, os, sys, time\n"
                    f"open({str(pid_file)!r}, 'w').write(str(os.getpid()))\n"
                    "print(json.dumps({'type':'thread.started','model':'gpt-5.2'}), flush=True)\n"
                    "time.sleep(60)\n"
                ),
                encoding="utf-8",
            )
            prompt_file = Path(self.tmp.name) / "p_anyio.txt"
            prompt_file.write_text("review", encoding="utf-8")
            role = ResolvedCLIRole(name="default", prompt_path=prompt_file, role_args=[])
            fake_client = ResolvedCLIClient(
                name="codex",
                executable=[sys.executable, str(emitter)],
                working_dir=Path(self.tmp.name),
                internal_args=[],
                config_args=[],
                env={},
                timeout_seconds=1800,
                parser="codex_jsonl",
                runner="codex",
                roles={"default": role},
            )
            tool = CLinkTool()
            _set_test_env({"PAL_CLI_ALLOW_WRITE": "true", "DEFAULT_REASONING_EFFORT": "xhigh"})

            async def _run_in_anyio():
                with patch.object(tool._registry, "get_client", return_value=fake_client):
                    with anyio.CancelScope() as scope:
                        async def _cancel_soon():
                            await anyio.sleep(0.5)
                            scope.cancel()

                        async with anyio.create_task_group() as tg:
                            tg.start_soon(_cancel_soon)
                            await tool.execute(
                                {
                                    "cli_name": "codex",
                                    "working_directory": str(self.tmp.name),
                                    "sandbox_mode": "read-only",
                                    "prompt": "inspect",
                                }
                            )

            anyio.run(_run_in_anyio)

            # 1. Verify usage record was written despite active anyio CancelScope cancellation
            self.assertTrue(log_path.exists(), "Cancelled clink inside anyio.CancelScope did not write usage log")
            lines = [json.loads(ln) for ln in log_path.read_text(encoding="utf-8").strip().splitlines()]
            self.assertEqual(len(lines), 1)
            self.assertEqual(lines[0]["provider"], "cli:codex")
            self.assertEqual(lines[0]["status"], "error")
            self.assertIn("Cancelled by MCP client", lines[0]["error"])

            # 2. Verify spawned child process was actually killed (not orphaned by unshielded await)
            self.assertTrue(pid_file.exists(), "Emitter child did not record its PID")
            child_pid = int(pid_file.read_text(encoding="utf-8").strip())
            time.sleep(0.3)
            if os.name == "nt":
                import ctypes

                SYNCHRONIZE = 0x00100000
                handle = ctypes.windll.kernel32.OpenProcess(SYNCHRONIZE, False, child_pid)
                if handle:
                    wait_rc = ctypes.windll.kernel32.WaitForSingleObject(handle, 500)
                    ctypes.windll.kernel32.CloseHandle(handle)
                    self.assertEqual(wait_rc, 0, f"Child process {child_pid} survived anyio cancellation!")
            else:
                with self.assertRaises(ProcessLookupError):
                    os.kill(child_pid, 0)
        finally:
            os.environ.pop("PAL_USAGE_LOG_PATH", None)


if __name__ == "__main__":
    unittest.main(verbosity=2)
