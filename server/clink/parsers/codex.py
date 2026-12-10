"""Parser for Codex CLI JSONL output with structured command/file audit & usage normalization."""

from __future__ import annotations

import json
from typing import Any

from .base import BaseParser, ParsedCLIResponse, ParserError


def _safe_nonneg_int(val: Any) -> int | None:
    if val is None or isinstance(val, bool):
        return None
    try:
        n = int(val)
        return n if n >= 0 else None
    except (TypeError, ValueError):
        return None


def _normalize_codex_usage(raw_usage: dict[str, Any]) -> dict[str, int]:
    """Normalize Codex CLI turn.completed usage into PAL's canonical usage schema.

    Note: Codex's `input_tokens` already includes `cached_input_tokens`, so
    `cached_tokens` is recorded separately without double-counting into `total_tokens`.
    """
    in_tok = _safe_nonneg_int(raw_usage.get("input_tokens"))
    out_tok = _safe_nonneg_int(raw_usage.get("output_tokens"))
    cached_tok = _safe_nonneg_int(raw_usage.get("cached_input_tokens"))
    if cached_tok is None:
        cached_tok = _safe_nonneg_int(raw_usage.get("cached_tokens"))
    reason_tok = _safe_nonneg_int(raw_usage.get("reasoning_output_tokens"))
    if reason_tok is None:
        reason_tok = _safe_nonneg_int(raw_usage.get("reasoning_tokens"))
    tot_tok = _safe_nonneg_int(raw_usage.get("total_tokens"))

    normalized: dict[str, int] = {}
    if in_tok is not None:
        normalized["input_tokens"] = in_tok
    if out_tok is not None:
        normalized["output_tokens"] = out_tok
    if cached_tok is not None and cached_tok > 0:
        normalized["cached_tokens"] = cached_tok
    if reason_tok is not None and reason_tok > 0:
        normalized["reasoning_tokens"] = reason_tok
    if tot_tok is not None:
        normalized["total_tokens"] = tot_tok
    elif in_tok is not None or out_tok is not None:
        normalized["total_tokens"] = (in_tok or 0) + (out_tok or 0)
    return normalized


def _accumulate_usage(acc: dict[str, int] | None, nxt: dict[str, int]) -> dict[str, int]:
    if not acc:
        return dict(nxt)
    merged = dict(acc)
    for k in ("input_tokens", "output_tokens", "cached_tokens", "reasoning_tokens", "total_tokens"):
        if k in nxt:
            merged[k] = merged.get(k, 0) + nxt[k]
    return merged


class CodexJSONLParser(BaseParser):
    """Parse stdout emitted by `codex exec --json`."""

    name = "codex_jsonl"

    def _scan_events(self, stdout: str, stderr: str) -> tuple[list[str], list[str], dict[str, Any]]:
        lines = [line.strip() for line in (stdout or "").splitlines() if line.strip()]
        events: list[dict[str, Any]] = []
        agent_messages: list[str] = []
        commands_executed: list[dict[str, Any]] = []
        files_changed: list[dict[str, str]] = []
        tool_calls: list[dict[str, Any]] = []
        errors: list[str] = []
        usage: dict[str, int] | None = None
        raw_usage: dict[str, Any] | None = None
        model_used: str = ""

        for line in lines:
            if not line.startswith("{"):
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if not isinstance(event, dict):
                continue

            events.append(event)
            event_type = event.get("type")

            if not model_used:
                ev_model = event.get("model")
                if isinstance(ev_model, str) and ev_model.strip():
                    model_used = ev_model.strip()

            if event_type == "item.completed":
                item = event.get("item") or {}
                if not isinstance(item, dict):
                    continue
                item_type = item.get("type")
                if item_type == "agent_message":
                    text = item.get("text")
                    if isinstance(text, str) and text.strip():
                        agent_messages.append(text.strip())
                elif item_type == "command_execution":
                    cmd = item.get("command")
                    if isinstance(cmd, str) and cmd.strip():
                        commands_executed.append(
                            {
                                "command": cmd.strip(),
                                "exit_code": item.get("exit_code"),
                                "status": str(item.get("status") or ""),
                            }
                        )
                elif item_type == "file_change":
                    changes = item.get("changes")
                    if isinstance(changes, list):
                        for ch in changes:
                            if isinstance(ch, dict) and ch.get("path"):
                                files_changed.append(
                                    {
                                        "path": str(ch.get("path")),
                                        "kind": str(ch.get("kind") or "update"),
                                    }
                                )
                    elif item.get("path"):
                        files_changed.append(
                            {
                                "path": str(item.get("path")),
                                "kind": str(item.get("kind") or "update"),
                            }
                        )
                elif item_type == "mcp_tool_call":
                    tool_calls.append(
                        {
                            "server": str(item.get("server") or ""),
                            "tool": str(item.get("tool") or ""),
                            "status": str(item.get("status") or ""),
                        }
                    )
            elif event_type in {"error", "turn.failed"}:
                err_obj = event.get("error")
                message = event.get("message") or (err_obj.get("message") if isinstance(err_obj, dict) else None)
                if isinstance(message, str) and message.strip():
                    errors.append(message.strip())
            elif event_type == "turn.completed":
                turn_usage = event.get("usage")
                if isinstance(turn_usage, dict):
                    raw_usage = turn_usage
                    normalized = _normalize_codex_usage(turn_usage)
                    if normalized:
                        usage = _accumulate_usage(usage, normalized)

        metadata: dict[str, Any] = {
            "events": events,
            "commands_executed": commands_executed,
            "files_changed": files_changed,
        }
        if tool_calls:
            metadata["tool_calls"] = tool_calls
        if model_used:
            metadata["model_used"] = model_used
        if errors:
            metadata["errors"] = errors
        if usage:
            metadata["usage"] = usage
        if raw_usage:
            metadata["raw_usage"] = raw_usage
        if stderr and stderr.strip():
            metadata["stderr"] = stderr.strip()

        return agent_messages, errors, metadata

    def parse(self, stdout: str, stderr: str) -> ParsedCLIResponse:
        agent_messages, errors, metadata = self._scan_events(stdout, stderr)
        if not agent_messages and errors:
            agent_messages.extend(errors)

        if not agent_messages:
            raise ParserError("Codex CLI JSONL output did not include an agent_message item")

        content = "\n\n".join(agent_messages).strip()
        return ParsedCLIResponse(content=content, metadata=metadata)

    def parse_partial_metadata(self, stdout: str, stderr: str) -> dict[str, Any]:
        """Extract partial commands, file changes, model, and usage even when no final agent_message arrived."""
        agent_messages, _errors, metadata = self._scan_events(stdout, stderr)
        metadata.pop("events", None)
        if agent_messages:
            metadata["partial_messages_count"] = len(agent_messages)
        return metadata
