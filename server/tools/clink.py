"""clink tool - bridge PAL MCP requests to external AI CLIs."""

from __future__ import annotations

import asyncio
import logging
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from mcp.types import TextContent
from pydantic import BaseModel, Field

from clink import get_registry
from clink.agents import AgentOutput, CLIAgentError, create_agent
from clink.agents.base import shielded_cancel_scope
from clink.audit import (
    VALID_CLI_EFFORTS,
    VALID_SANDBOX_MODES,
    build_audit_trail,
    capture_git_snapshot_async,
    diff_git_snapshots,
    get_cli_timeout_seconds,
    resolve_cli_reasoning_effort,
    resolve_sandbox_mode,
    validate_model_override,
    validate_working_directory,
)
from clink.models import CLIRunOptions, ResolvedCLIClient, ResolvedCLIRole
from config import TEMPERATURE_BALANCED
from tools.models import ToolModelCategory, ToolOutput
from tools.shared.base_models import COMMON_FIELD_DESCRIPTIONS
from tools.shared.exceptions import ToolExecutionError
from tools.simple.base import SchemaBuilder, SimpleTool
from utils.env import get_env

logger = logging.getLogger(__name__)

MAX_RESPONSE_CHARS = 20_000
SUMMARY_PATTERN = re.compile(r"<SUMMARY>(.*?)</SUMMARY>", re.IGNORECASE | re.DOTALL)


class CLinkRequest(BaseModel):
    """Request model for clink tool."""

    prompt: str = Field(..., description="Prompt forwarded to the target CLI.")
    cli_name: str | None = Field(
        default=None,
        description="Configured CLI client name to invoke (defaults to PAL_PREFERRED_CLI or codex).",
    )
    role: str | None = Field(
        default=None,
        description="Optional role preset defined in the CLI configuration (defaults to 'default').",
    )
    working_directory: str | None = Field(
        default=None,
        description="Absolute path to the target project/repository working directory for CLI execution and git audit.",
    )
    sandbox_mode: str | None = Field(
        default=None,
        description=(
            "Execution boundary: 'read-only' (safe inspection/review) or 'workspace-write' "
            "(allows workspace edits subject to host audit; requires PAL_CLI_ALLOW_WRITE=true)."
        ),
    )
    model: str | None = Field(
        default=None,
        description="Optional model override forwarded to the CLI (e.g. gpt-5.2, sonnet).",
    )
    reasoning_effort: str | None = Field(
        default=None,
        description="Optional reasoning depth override (minimal, low, medium, high, xhigh, max).",
    )
    absolute_file_paths: list[str] = Field(
        default_factory=list,
        description=COMMON_FIELD_DESCRIPTIONS["absolute_file_paths"],
    )
    images: list[str] = Field(
        default_factory=list,
        description=COMMON_FIELD_DESCRIPTIONS["images"],
    )
    continuation_id: str | None = Field(
        default=None,
        description=COMMON_FIELD_DESCRIPTIONS["continuation_id"],
    )


class CLinkTool(SimpleTool):
    """Bridge MCP requests to configured CLI agents.

    Schema metadata is cached at construction time and execution relies on the shared
    SimpleTool hooks for conversation memory. Prompt preparation is customised so we
    pass instructions and file references suitable for another CLI agent.
    """

    def __init__(self) -> None:
        # Cache registry metadata so the schema surfaces concrete enum values.
        self._registry = get_registry()
        self._cli_names = self._registry.list_clients()
        self._role_map: dict[str, list[str]] = {name: self._registry.list_roles(name) for name in self._cli_names}
        self._all_roles: list[str] = sorted({role for roles in self._role_map.values() for role in roles})
        if "codex" in self._cli_names:
            self._default_cli_name = "codex"
        elif "gemini" in self._cli_names:
            self._default_cli_name = "gemini"
        else:
            self._default_cli_name = self._cli_names[0] if self._cli_names else None
        self._active_system_prompt: str = ""
        super().__init__()

    def get_name(self) -> str:
        return "clink"

    def get_description(self) -> str:
        return (
            "Link a request to an external AI CLI (Codex CLI, Claude Code CLI, Gemini CLI) with "
            "sandboxed working-directory execution and structured command/file audit trails."
        )

    def get_annotations(self) -> dict[str, Any]:
        return {"readOnlyHint": False}

    def requires_model(self) -> bool:
        return False

    def get_model_category(self) -> ToolModelCategory:
        return ToolModelCategory.BALANCED

    def get_default_temperature(self) -> float:
        return TEMPERATURE_BALANCED

    def get_system_prompt(self) -> str:
        return self._active_system_prompt or ""

    def get_request_model(self):
        return CLinkRequest

    def get_input_schema(self) -> dict[str, Any]:
        # Surface configured CLI names and roles directly in the schema so MCP clients
        # (and downstream agents) can discover available options without consulting
        # a separate registry call.
        role_descriptions = []
        for name in self._cli_names:
            roles = ", ".join(sorted(self._role_map.get(name, ["default"]))) or "default"
            role_descriptions.append(f"{name}: {roles}")

        if role_descriptions:
            cli_available = ", ".join(self._cli_names) if self._cli_names else "(none configured)"
            default_text = (
                f" Default: {self._default_cli_name}." if self._default_cli_name and len(self._cli_names) <= 1 else ""
            )
            cli_description = (
                "Configured CLI client name (from conf/cli_clients). Available: " + cli_available + default_text
            )
            role_description = (
                "Optional role preset defined for the selected CLI (defaults to 'default'). Roles per CLI: "
                + "; ".join(role_descriptions)
            )
        else:
            cli_description = "Configured CLI client name (from conf/cli_clients)."
            role_description = "Optional role preset defined for the selected CLI (defaults to 'default')."

        properties = {
            "prompt": {
                "type": "string",
                "description": "User request forwarded to the CLI (conversation context is pre-applied).",
            },
            "cli_name": {
                "type": "string",
                "enum": self._cli_names,
                "description": cli_description,
            },
            "role": {
                "type": "string",
                "enum": self._all_roles or ["default"],
                "description": role_description,
            },
            "working_directory": {
                "type": "string",
                "description": (
                    "Absolute path to the target project/repository root. Strongly recommended for repo-wide "
                    "exploration, edits, and independent pre/post git change auditing."
                ),
            },
            "sandbox_mode": {
                "type": "string",
                "enum": list(VALID_SANDBOX_MODES),
                "description": (
                    "Execution boundary: 'read-only' (default for codereviewer/planner) or 'workspace-write' "
                    "(allows workspace edits; host must audit audit_trail commands & git diff before accepting)."
                ),
            },
            "model": {
                "type": "string",
                "description": "Optional CLI model override (omit to use CLI default or PAL_CLI_DEFAULT_MODEL).",
            },
            "reasoning_effort": {
                "type": "string",
                "enum": list(VALID_CLI_EFFORTS),
                "description": "Optional reasoning depth override (defaults to DEFAULT_REASONING_EFFORT, usually xhigh).",
            },
            "absolute_file_paths": SchemaBuilder.SIMPLE_FIELD_SCHEMAS["absolute_file_paths"],
            "images": SchemaBuilder.COMMON_FIELD_SCHEMAS["images"],
            "continuation_id": SchemaBuilder.COMMON_FIELD_SCHEMAS["continuation_id"],
        }

        schema = {
            "type": "object",
            "properties": properties,
            "required": ["prompt"],
            "additionalProperties": False,
        }

        return schema

    def get_tool_fields(self) -> dict[str, dict[str, Any]]:
        """Unused by clink because we override the schema end-to-end."""
        return {}

    async def execute(self, arguments: dict[str, Any]) -> list[TextContent]:
        self._current_arguments = arguments
        request = self.get_request_model()(**arguments)

        path_error = self._validate_file_paths(request)
        if path_error:
            self._raise_tool_error(path_error)

        preferred_env = str(get_env("PAL_PREFERRED_CLI", "") or "").strip().lower()
        selected_cli = request.cli_name or (preferred_env if preferred_env in self._cli_names else None) or self._default_cli_name
        if not selected_cli:
            self._raise_tool_error("No CLI clients are configured for clink.")

        try:
            client_config = self._registry.get_client(selected_cli)
        except KeyError as exc:
            self._raise_tool_error(str(exc))

        try:
            role_config = client_config.get_role(request.role)
        except KeyError as exc:
            self._raise_tool_error(str(exc))

        try:
            resolved_wd = validate_working_directory(request.working_directory)
            requested_sandbox, effective_sandbox = resolve_sandbox_mode(
                request.sandbox_mode, role_name=role_config.name
            )
            model_override = validate_model_override(request.model)
            reasoning_effort = resolve_cli_reasoning_effort(request.reasoning_effort)
        except ValueError as exc:
            self._raise_tool_error(str(exc))

        run_options = CLIRunOptions(
            working_directory=resolved_wd,
            sandbox_mode=effective_sandbox,
            model=model_override,
            reasoning_effort=reasoning_effort,
        )

        absolute_file_paths = self.get_request_files(request)
        images = self.get_request_images(request)
        continuation_id = self.get_request_continuation_id(request)

        self._model_context = arguments.get("_model_context")

        system_prompt_text = role_config.prompt_path.read_text(encoding="utf-8")
        include_system_prompt = not self._use_external_system_prompt(client_config)

        try:
            prompt_text = await self._prepare_prompt_for_role(
                request,
                role_config,
                system_prompt=system_prompt_text,
                include_system_prompt=include_system_prompt,
                client_name=client_config.name,
                sandbox_mode=effective_sandbox,
                working_directory=resolved_wd,
            )
        except Exception as exc:
            logger.exception("Failed to prepare clink prompt")
            self._raise_tool_error(f"Failed to prepare prompt: {exc}")

        import time as _time
        from utils.usage_logger import record_cli_usage

        agent = create_agent(client_config)
        enforcement_kind = getattr(agent, "enforcement_kind", "unverified")
        audit_dir = resolved_wd or client_config.working_dir
        effective_timeout = get_cli_timeout_seconds(client_config.timeout_seconds)
        before_snapshot = await capture_git_snapshot_async(audit_dir)

        logger.info(
            "clink starting cli=%s role=%s sandbox=%s model=%s effort=%s timeout=%ds cwd=%s",
            client_config.name,
            role_config.name,
            effective_sandbox,
            model_override or "(cli-default)",
            reasoning_effort or "",
            effective_timeout,
            str(audit_dir) if audit_dir else "(none)",
        )

        progress_cb = self._build_mcp_progress_callback()
        partial_state: dict[str, Any] = {}
        _cli_started = _time.perf_counter()
        try:
            result = await agent.run(
                role=role_config,
                prompt=prompt_text,
                system_prompt=system_prompt_text if system_prompt_text.strip() else None,
                files=absolute_file_paths,
                images=images,
                run_options=run_options,
                timeout_override=effective_timeout,
                partial_state=partial_state,
                progress_callback=progress_cb,
            )
        except asyncio.CancelledError:
            elapsed_ms = int((_time.perf_counter() - _cli_started) * 1000)
            try:
                with shielded_cancel_scope():
                    after_snapshot = await capture_git_snapshot_async(audit_dir, timeout=2.0)
            except Exception as snap_exc:
                after_snapshot = {
                    "available": False,
                    "reason": type(snap_exc).__name__,
                    "entries": {},
                    "hashes": {},
                    "dirty": False,
                }
            fs_diff = diff_git_snapshots(before_snapshot, after_snapshot)
            partial_meta = partial_state.get("parsed_metadata") if isinstance(partial_state.get("parsed_metadata"), dict) else {}
            partial_usage = partial_meta.get("usage") if isinstance(partial_meta.get("usage"), dict) else None
            effective_model = str(partial_meta.get("model_used") or model_override or client_config.name)
            audit_trail = build_audit_trail(
                cli_name=client_config.name,
                role_name=role_config.name,
                working_directory=audit_dir,
                requested_sandbox=requested_sandbox,
                effective_sandbox=effective_sandbox,
                enforcement_kind=enforcement_kind,
                model_used=effective_model,
                reasoning_effort=reasoning_effort,
                return_code=None,
                parsed_metadata=partial_meta,
                fs_diff=fs_diff,
            )
            logger.warning(
                "clink cancelled by MCP client after %.1fs (cli=%s, model=%s, sandbox=%s, cmds=%d, observed_changes=%d)",
                elapsed_ms / 1000.0,
                client_config.name,
                effective_model,
                effective_sandbox,
                audit_trail.get("commands_executed_count", 0),
                audit_trail.get("total_observed_changes", 0),
            )
            record_cli_usage(
                cli_name=client_config.name,
                model_used=effective_model,
                reasoning_effort=reasoning_effort or "",
                latency_ms=elapsed_ms,
                status="error",
                error=f"Cancelled by MCP client after {elapsed_ms / 1000.0:.1f}s (likely host MCP timeout)",
                usage=partial_usage,
            )
            raise
        except CLIAgentError as exc:
            elapsed_ms = int((_time.perf_counter() - _cli_started) * 1000)
            after_snapshot = await capture_git_snapshot_async(audit_dir)
            fs_diff = diff_git_snapshots(before_snapshot, after_snapshot)
            partial_meta = exc.partial_metadata if isinstance(getattr(exc, "partial_metadata", None), dict) else {}
            partial_usage = partial_meta.get("usage") if isinstance(partial_meta.get("usage"), dict) else None
            effective_model = str(partial_meta.get("model_used") or model_override or client_config.name)
            audit_trail = build_audit_trail(
                cli_name=client_config.name,
                role_name=role_config.name,
                working_directory=audit_dir,
                requested_sandbox=requested_sandbox,
                effective_sandbox=effective_sandbox,
                enforcement_kind=enforcement_kind,
                model_used=effective_model,
                reasoning_effort=reasoning_effort,
                return_code=exc.returncode,
                parsed_metadata=partial_meta,
                fs_diff=fs_diff,
            )
            logger.warning(
                "clink failed after %.1fs (cli=%s, model=%s, rc=%s, observed_changes=%d): %s",
                elapsed_ms / 1000.0,
                client_config.name,
                effective_model,
                exc.returncode,
                audit_trail.get("total_observed_changes", 0),
                exc,
            )
            record_cli_usage(
                cli_name=client_config.name,
                model_used=effective_model,
                reasoning_effort=reasoning_effort or "",
                latency_ms=elapsed_ms,
                status="error",
                error=str(exc),
                usage=partial_usage,
            )
            metadata = self._build_error_metadata(client_config, exc)
            metadata["audit_trail"] = audit_trail
            self._raise_tool_error(
                f"CLI '{client_config.name}' execution failed: {exc}",
                metadata=metadata,
            )

        elapsed_ms = int((_time.perf_counter() - _cli_started) * 1000)
        after_snapshot = await capture_git_snapshot_async(audit_dir)
        fs_diff = diff_git_snapshots(before_snapshot, after_snapshot)

        _parsed_meta = result.parsed.metadata if isinstance(getattr(result.parsed, "metadata", None), dict) else {}
        _cli_usage = _parsed_meta.get("usage") if isinstance(_parsed_meta.get("usage"), dict) else None
        effective_model = str(_parsed_meta.get("model_used") or model_override or client_config.name)
        audit_trail = build_audit_trail(
            cli_name=client_config.name,
            role_name=role_config.name,
            working_directory=audit_dir,
            requested_sandbox=requested_sandbox,
            effective_sandbox=effective_sandbox,
            enforcement_kind=enforcement_kind,
            model_used=effective_model,
            reasoning_effort=reasoning_effort,
            return_code=result.returncode,
            parsed_metadata=_parsed_meta,
            fs_diff=fs_diff,
        )

        logger.info(
            "clink completed cli=%s model=%s sandbox=%s latency_ms=%d cmds=%d observed_changes=%d",
            client_config.name,
            effective_model,
            effective_sandbox,
            elapsed_ms,
            audit_trail.get("commands_executed_count", 0),
            audit_trail.get("total_observed_changes", 0),
        )

        record_cli_usage(
            cli_name=client_config.name,
            model_used=effective_model,
            reasoning_effort=reasoning_effort or "",
            latency_ms=elapsed_ms,
            status="ok",
            usage=_cli_usage,
        )

        metadata = self._build_success_metadata(client_config, role_config, result)
        metadata["audit_trail"] = audit_trail
        metadata = self._prune_metadata(metadata, client_config, reason="normal")

        content, metadata = self._apply_output_limit(
            client_config,
            result.parsed.content,
            metadata,
        )

        model_info = {
            "provider": client_config.name,
            "model_name": result.parsed.metadata.get("model_used"),
        }

        if continuation_id:
            try:
                self._record_assistant_turn(continuation_id, content, request, model_info)
            except Exception:
                logger.debug("Failed to record assistant turn for continuation %s", continuation_id, exc_info=True)

        continuation_offer = self._create_continuation_offer(request, model_info)
        if continuation_offer:
            tool_output = self._create_continuation_offer_response(
                content,
                continuation_offer,
                request,
                model_info,
            )
            tool_output.metadata = self._merge_metadata(tool_output.metadata, metadata)
        else:
            tool_output = ToolOutput(
                status="success",
                content=content,
                content_type="text",
                metadata=metadata,
            )

        return [TextContent(type="text", text=tool_output.model_dump_json())]

    async def prepare_prompt(self, request) -> str:
        client_config = self._registry.get_client(request.cli_name)
        role_config = client_config.get_role(request.role)
        system_prompt_text = role_config.prompt_path.read_text(encoding="utf-8")
        include_system_prompt = not self._use_external_system_prompt(client_config)
        return await self._prepare_prompt_for_role(
            request,
            role_config,
            system_prompt=system_prompt_text,
            include_system_prompt=include_system_prompt,
        )

    async def _prepare_prompt_for_role(
        self,
        request: CLinkRequest,
        role: ResolvedCLIRole,
        *,
        system_prompt: str,
        include_system_prompt: bool,
        client_name: str = "cli",
        sandbox_mode: str = "read-only",
        working_directory: Path | None = None,
    ) -> str:
        """Load the role prompt and assemble the final user message."""
        self._active_system_prompt = system_prompt
        try:
            user_content = self.handle_prompt_file_with_fallback(request).strip()
            guidance = self._agent_capabilities_guidance(client_name, sandbox_mode, working_directory)
            file_section = self._format_file_references(self.get_request_files(request))

            sections: list[str] = []
            active_prompt = self.get_system_prompt().strip()
            if include_system_prompt and active_prompt:
                sections.append(active_prompt)
            sections.append(guidance)
            sections.append("=== USER REQUEST ===\n" + user_content)
            if file_section:
                sections.append("=== FILE REFERENCES ===\n" + file_section)
            sections.append("Provide your response below using your own CLI tools as needed:")
            return "\n\n".join(sections)
        finally:
            self._active_system_prompt = ""

    def _use_external_system_prompt(self, client: ResolvedCLIClient) -> bool:
        runner_name = (client.runner or client.name).lower()
        return runner_name == "claude"

    def _build_success_metadata(
        self,
        client: ResolvedCLIClient,
        role: ResolvedCLIRole,
        result: AgentOutput,
    ) -> dict[str, Any]:
        """Capture execution metadata for successful CLI calls."""
        metadata: dict[str, Any] = {
            "cli_name": client.name,
            "role": role.name,
            "command": result.sanitized_command,
            "duration_seconds": round(result.duration_seconds, 3),
            "parser": result.parser_name,
            "return_code": result.returncode,
        }
        metadata.update(result.parsed.metadata)

        if result.stderr.strip():
            metadata.setdefault("stderr", result.stderr.strip())
        if result.output_file_content and "raw" not in metadata:
            metadata["raw_output_file"] = result.output_file_content
        return metadata

    def _merge_metadata(self, base: dict[str, Any] | None, extra: dict[str, Any]) -> dict[str, Any]:
        merged = dict(base or {})
        merged.update(extra)
        return merged

    def _apply_output_limit(
        self,
        client: ResolvedCLIClient,
        content: str,
        metadata: dict[str, Any],
    ) -> tuple[str, dict[str, Any]]:
        if len(content) <= MAX_RESPONSE_CHARS:
            return content, metadata

        summary = self._extract_summary(content)
        if summary:
            summary_text = summary
            if len(summary_text) > MAX_RESPONSE_CHARS:
                logger.debug(
                    "Clink summary from %s exceeded %d chars; truncating summary to fit.",
                    client.name,
                    MAX_RESPONSE_CHARS,
                )
                summary_text = summary_text[:MAX_RESPONSE_CHARS]
            summary_metadata = self._prune_metadata(metadata, client, reason="summary")
            summary_metadata.update(
                {
                    "output_summarized": True,
                    "output_original_length": len(content),
                    "output_summary_length": len(summary_text),
                    "output_limit": MAX_RESPONSE_CHARS,
                }
            )
            logger.info(
                "Clink compressed %s output via <SUMMARY>: original=%d chars, summary=%d chars",
                client.name,
                len(content),
                len(summary_text),
            )
            return summary_text, summary_metadata

        truncated_metadata = self._prune_metadata(metadata, client, reason="truncated")
        truncated_metadata.update(
            {
                "output_truncated": True,
                "output_original_length": len(content),
                "output_limit": MAX_RESPONSE_CHARS,
            }
        )

        excerpt_limit = min(4000, MAX_RESPONSE_CHARS // 2)
        excerpt = content[:excerpt_limit]
        truncated_metadata["output_excerpt_length"] = len(excerpt)

        logger.warning(
            "Clink truncated %s output: original=%d chars exceeds limit=%d; excerpt_length=%d",
            client.name,
            len(content),
            MAX_RESPONSE_CHARS,
            len(excerpt),
        )

        message = (
            f"CLI '{client.name}' produced {len(content)} characters, exceeding the configured clink limit "
            f"({MAX_RESPONSE_CHARS} characters). The full output was suppressed to stay within MCP response caps. "
            "Please narrow the request (review fewer files, summarize results) or run the CLI directly for the full log.\n\n"
            f"--- Begin excerpt ({len(excerpt)} of {len(content)} chars) ---\n{excerpt}\n--- End excerpt ---"
        )

        return message, truncated_metadata

    def _extract_summary(self, content: str) -> str | None:
        match = SUMMARY_PATTERN.search(content)
        if not match:
            return None
        summary = match.group(1).strip()
        return summary or None

    def _prune_metadata(
        self,
        metadata: dict[str, Any],
        client: ResolvedCLIClient,
        *,
        reason: str,
    ) -> dict[str, Any]:
        cleaned = dict(metadata)
        # Drop bulky raw event arrays while strictly preserving structured `audit_trail`
        events = cleaned.pop("events", None)
        cleaned.pop("raw_events", None)
        if events is not None:
            cleaned[f"events_removed_for_{reason}"] = True
            logger.debug(
                "Clink dropped %s events metadata for %s response (%s)",
                client.name,
                reason,
                type(events).__name__,
            )
        return cleaned

    def _build_error_metadata(self, client: ResolvedCLIClient, exc: CLIAgentError) -> dict[str, Any]:
        """Assemble metadata for failed CLI calls."""
        metadata: dict[str, Any] = {
            "cli_name": client.name,
            "return_code": exc.returncode,
        }
        if exc.stdout:
            metadata["stdout"] = exc.stdout.strip()
        if exc.stderr:
            metadata["stderr"] = exc.stderr.strip()
        return metadata

    def _raise_tool_error(self, message: str, metadata: dict[str, Any] | None = None) -> None:
        error_output = ToolOutput(status="error", content=message, content_type="text", metadata=metadata)
        raise ToolExecutionError(error_output.model_dump_json())

    @staticmethod
    def _build_mcp_progress_callback():
        """Return an async progress notifier when invoked inside an active MCP request with a progressToken."""
        try:
            import sys

            srv = None
            for mod_name in ("__main__", "server"):
                mod = sys.modules.get(mod_name)
                cand = getattr(mod, "server", None) if mod is not None else None
                if cand is not None and hasattr(cand, "request_context"):
                    srv = cand
                    break
            if srv is None:
                return None

            req_ctx = getattr(srv, "request_context", None)
            if req_ctx is None:
                return None
            meta = getattr(req_ctx, "meta", None)
            token = getattr(meta, "progressToken", None) if meta is not None else None
            session = getattr(req_ctx, "session", None)
            if token is None or session is None:
                return None

            async def _notify(progress: float, message: str) -> None:
                try:
                    await session.send_progress_notification(
                        progress_token=token,
                        progress=progress,
                        message=message,
                    )
                except Exception:
                    pass

            return _notify
        except Exception:
            return None

    def _agent_capabilities_guidance(
        self,
        client_name: str = "cli",
        sandbox_mode: str = "read-only",
        working_directory: Path | None = None,
    ) -> str:
        cli_label = {
            "codex": "Codex CLI",
            "claude": "Claude Code CLI",
            "gemini": "Gemini CLI",
        }.get(client_name.lower(), f"{client_name} CLI")
        wd_note = f" Working root: {working_directory}." if working_directory else ""
        if sandbox_mode == "workspace-write":
            mode_note = (
                "Execution mode: workspace-write. Stay strictly within the working directory, avoid destructive "
                "or remote-mutating shell commands (e.g. rm -rf, git push, git reset --hard), and clearly list "
                "every modified file and key command executed so the host orchestrator can audit all changes."
            )
        else:
            mode_note = (
                "Execution mode: read-only. Do NOT modify files or mutate repository state; inspect code, trace "
                "callers/tests directly with your read-only tools, and return evidence-backed findings."
            )
        return (
            f"You are operating through the {cli_label} agent invoked by PAL MCP.{wd_note} {mode_note} "
            "Gather code context directly inside the repository and deliver the final answer without asking "
            "the host to perform file reads for you."
        )

    def _format_file_references(self, files: list[str]) -> str:
        if not files:
            return ""

        references: list[str] = []
        for file_path in files:
            try:
                path = Path(file_path)
                stat = path.stat()
                modified = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat()
                size = stat.st_size
                references.append(f"- {file_path} (last modified {modified}, {size} bytes)")
            except OSError:
                references.append(f"- {file_path} (unavailable)")
        return "\n".join(references)
