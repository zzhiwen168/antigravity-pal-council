"""Persistent JSONL usage & session telemetry logger for PAL MCP Server.

Records every external model invocation (Custom, OpenRouter, OpenAI, Gemini, xAI,
Azure, DIAL) as well as external CLI invocations (`clink`) to
`logs/usage_history.jsonl`.

Key guarantees:
- Telemetry failures NEVER alter or break model/tool responses.
- Append-only JSONL writes (including `record_type: "link"` continuation_id backfills)
  coordinated across Python & Node processes via an atomic exclusive `.lock` file.
- Dual-bound retention (max bytes + max records) with unique temp files and strict LF
  line boundaries (`\\u2028`/`\\u2029` escaped).
- Privacy-first defaults: prompt previews are OFF unless `PAL_LOG_PROMPT_PREVIEW=true`,
  and secrets/tokens are redacted before persistence.
"""

from __future__ import annotations

import contextlib
import contextvars
import errno
import json
import logging
import os
import random
import re
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path
from typing import Any, Iterator, Optional

logger = logging.getLogger(__name__)

_PROJECT_ROOT = Path(__file__).resolve().parent.parent
_DEFAULT_LOG_PATH = _PROJECT_ROOT / "logs" / "usage_history.jsonl"
_WRITE_LOCK = threading.Lock()

_MAX_RECORDS = 5000
_MAX_BYTES = 6 * 1024 * 1024  # 6 MiB hard target after trim
_TRIM_TRIGGER_BYTES = int(6.5 * 1024 * 1024)
_LOCK_TIMEOUT_SEC = 3.0
_LOCK_STALE_SEC = 15.0

_CURRENT_TOOL_CTX: contextvars.ContextVar[Optional[dict[str, Any]]] = contextvars.ContextVar(
    "pal_usage_tool_ctx", default=None
)
_FALLBACK_CTX: contextvars.ContextVar[Optional[dict[str, str]]] = contextvars.ContextVar(
    "pal_usage_fallback_ctx", default=None
)


@contextlib.contextmanager
def fallback_telemetry_context(fallback_from: str, fallback_reason: str = "") -> Iterator[None]:
    """Tag a fallback invocation with original requested model and redacted failure reason."""
    token = _FALLBACK_CTX.set(
        {
            "fallback_from": str(fallback_from or "").strip(),
            "fallback_reason": _redact_secrets(str(fallback_reason or ""))[:140],
        }
    )
    try:
        yield
    finally:
        _FALLBACK_CTX.reset(token)

_SECRET_PATTERNS: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._\-+/=]{12,}"), r"\1[REDACTED]"),
    (re.compile(r"\bsk-(?:proj-|or-v1-|ant-)?[A-Za-z0-9_\-]{12,}\b"), "[REDACTED_KEY]"),
    (re.compile(r"\b(?:AIza[0-9A-Za-z_\-]{20,}|xai-[A-Za-z0-9_\-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,})\b"), "[REDACTED_KEY]"),
    (re.compile(r"\beyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b"), "[REDACTED_JWT]"),
    (
        re.compile(r"(?i)((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*['\"]?)([^\s'\",;}{]{8,})"),
        r"\1[REDACTED]",
    ),
]

_SAFETY_FINISH_REASONS = {
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "CONTENT_FILTER",
}


def get_usage_log_path() -> Path:
    override = os.getenv("PAL_USAGE_LOG_PATH", "").strip()
    if override:
        return Path(override)
    return _DEFAULT_LOG_PATH


def _prompt_preview_enabled() -> bool:
    raw = os.getenv("PAL_LOG_PROMPT_PREVIEW", "false").strip().lower()
    return raw in {"1", "true", "yes", "on"}


def _redact_secrets(text: str) -> str:
    out = text
    for pattern, repl in _SECRET_PATTERNS:
        out = pattern.sub(repl, out)
    return out


def _sanitize_preview(text: Any, max_len: int = 160) -> str:
    if not isinstance(text, str):
        return ""
    cleaned = re.sub(r"\s+", " ", text).strip()
    if not cleaned:
        return ""
    if cleaned.startswith("=== CONVERSATION HISTORY"):
        return ""
    cleaned = _redact_secrets(cleaned)
    if len(cleaned) > max_len:
        return cleaned[: max_len - 1] + "…"
    return cleaned


def _classify_error(exc: BaseException) -> str:
    name = type(exc).__name__
    msg = re.sub(r"\s+", " ", str(exc) or "").strip()
    status_match = re.search(r"\b(?:HTTP\s*|status[_\s]*code[:=\s]*)([45]\d{2})\b", msg, re.IGNORECASE)
    prefix = f"{name} (HTTP {status_match.group(1)})" if status_match else name
    if not msg:
        return prefix
    redacted = _redact_secrets(msg)
    summary = f"{prefix}: {redacted}" if not redacted.startswith(name) else redacted
    if len(summary) > 140:
        return summary[:139] + "…"
    return summary


def _extract_prompt_preview(arguments: dict[str, Any]) -> str:
    if not _prompt_preview_enabled():
        return ""
    for key in ("prompt", "step", "issue", "findings", "hypothesis", "question", "topic"):
        val = arguments.get(key)
        if isinstance(val, str) and val.strip():
            preview = _sanitize_preview(val, 160)
            if preview:
                return preview
    return ""


def _extract_workspace_hint(arguments: dict[str, Any]) -> str:
    for key in ("working_directory", "working_directory_absolute_path", "repo_path", "path"):
        val = arguments.get(key)
        if isinstance(val, str) and val.strip():
            p = Path(val.strip())
            return p.name or str(p)
    for key in ("relevant_files", "files", "absolute_file_paths", "files_checked"):
        vals = arguments.get(key)
        if isinstance(vals, list) and vals:
            first = str(vals[0] or "").strip()
            if first:
                parts = [p for p in re.split(r"[/\\]+", first) if p and not p.endswith(":")]
                if len(parts) >= 2:
                    return parts[-2]
                if parts:
                    return parts[-1]
    return ""


def _dumps_jsonl_line(obj: dict[str, Any]) -> str:
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    # Escape Unicode line/paragraph separators so Python & Node split strictly on LF
    line = line.replace("\u2028", "\\u2028").replace("\u2029", "\\u2029")
    return line


def _safe_nonneg_int(value: Any) -> Optional[int]:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = int(value)
        return num if num >= 0 else None
    except (TypeError, ValueError):
        return None


def _estimate_tokens(text: Any) -> int:
    if not isinstance(text, str) or not text:
        return 0
    ascii_chars = sum(1 for ch in text if ord(ch) < 128)
    non_ascii = len(text) - ascii_chars
    return max(1, int(ascii_chars / 4 + non_ascii / 1.5))


@contextlib.contextmanager
def _cross_process_lock(log_path: Path, timeout_sec: float = _LOCK_TIMEOUT_SEC) -> Iterator[bool]:
    """Acquire an atomic cross-process `.lock` file shared with Node.js Sidecar."""
    lock_path = Path(f"{log_path}.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + timeout_sec
    acquired = False

    while True:
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                payload = json.dumps({"pid": os.getpid(), "ts": int(time.time() * 1000)}).encode("utf-8")
                os.write(fd, payload)
            finally:
                os.close(fd)
            acquired = True
            break
        except OSError as exc:
            if exc.errno not in (errno.EEXIST, errno.EACCES):
                break
            # Recover stale lock from a crashed holder
            try:
                st = lock_path.stat()
                if (time.time() - st.st_mtime) > _LOCK_STALE_SEC:
                    try:
                        lock_path.unlink()
                        continue
                    except OSError:
                        pass
            except OSError:
                continue
            if time.monotonic() >= deadline:
                break
            time.sleep(0.015 + random.uniform(0.0, 0.02))

    try:
        yield acquired
    finally:
        if acquired:
            try:
                lock_path.unlink()
            except OSError:
                pass


def _replace_with_retry(src: Path, dst: Path, attempts: int = 6) -> None:
    last_err: Optional[OSError] = None
    for idx in range(attempts):
        try:
            os.replace(str(src), str(dst))
            return
        except PermissionError as exc:
            last_err = exc
            time.sleep(0.02 * (idx + 1))
        except OSError as exc:
            last_err = exc
            break
    if last_err is not None:
        raise last_err


def _trim_log_locked(log_path: Path) -> None:
    """Enforce both max record count AND max byte size while holding cross-process lock."""
    if not log_path.exists():
        return
    try:
        size = log_path.stat().st_size
    except OSError:
        return
    if size <= _TRIM_TRIGGER_BYTES:
        return

    raw_text = log_path.read_text(encoding="utf-8", errors="replace")
    # Split strictly on LF (\n) and strip optional CR (\r) — never Python .splitlines()
    raw_lines = [ln.rstrip("\r") for ln in raw_text.split("\n") if ln.strip()]

    kept_rev: list[str] = []
    kept_bytes = 0
    for ln in reversed(raw_lines):
        ln_bytes = len(ln.encode("utf-8")) + 1
        if kept_rev and (len(kept_rev) >= _MAX_RECORDS or (kept_bytes + ln_bytes) > _MAX_BYTES):
            break
        kept_rev.append(ln)
        kept_bytes += ln_bytes

    kept_rev.reverse()
    tmp = Path(f"{log_path}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}")
    try:
        tmp.write_text("\n".join(kept_rev) + ("\n" if kept_rev else ""), encoding="utf-8", newline="\n")
        _replace_with_retry(tmp, log_path)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def append_usage_record(record: dict[str, Any]) -> None:
    log_path = get_usage_log_path()
    try:
        line = _dumps_jsonl_line(record) + "\n"
        with _WRITE_LOCK:
            with _cross_process_lock(log_path) as locked:
                if not locked:
                    logger.debug("Skipped PAL usage append: could not acquire lock within timeout")
                    return
                log_path.parent.mkdir(parents=True, exist_ok=True)
                with log_path.open("a", encoding="utf-8", newline="\n") as fh:
                    fh.write(line)
                try:
                    _trim_log_locked(log_path)
                except Exception as trim_exc:
                    logger.debug("PAL usage trim skipped: %s", trim_exc)
    except Exception as exc:
        logger.debug("Failed to write PAL usage record: %s", exc)


def begin_tool_context(
    tool_name: str,
    arguments: dict[str, Any],
    raw_arguments: Optional[dict[str, Any]] = None,
) -> tuple[contextvars.Token, dict[str, Any]]:
    """Bind per-call telemetry metadata without performing any blocking I/O."""
    source_args = raw_arguments if isinstance(raw_arguments, dict) else arguments
    env_conv = os.getenv("ANTIGRAVITY_CONVERSATION_ID", "").strip()
    ctx = {
        "call_group_id": str(uuid.uuid4()),
        "tool_name": str(tool_name or ""),
        "continuation_id": str((source_args or {}).get("continuation_id") or arguments.get("continuation_id") or "").strip(),
        "conversation_id": env_conv,
        "conversation_title": "",
        "attribution_source": "env" if env_conv else "none",
        "workspace": _extract_workspace_hint(source_args or {}) or _extract_workspace_hint(arguments or {}),
        "prompt_preview": _extract_prompt_preview(source_args or {}),
        "record_ids": [],
    }
    token = _CURRENT_TOOL_CTX.set(ctx)
    return token, ctx


def _extract_continuation_id_from_result(result: Any) -> str:
    try:
        items = result if isinstance(result, list) else [result]
        for item in items:
            text = getattr(item, "text", None)
            if not isinstance(text, str) or "continuation_id" not in text:
                continue
            try:
                parsed = json.loads(text)
            except Exception:
                m = re.search(r'"continuation_id"\s*:\s*"([^"]+)"', text)
                return m.group(1).strip() if m else ""
            if isinstance(parsed, dict):
                direct = parsed.get("continuation_id")
                if isinstance(direct, str) and direct.strip():
                    return direct.strip()
                offer = parsed.get("continuation_offer")
                if isinstance(offer, dict):
                    cid = offer.get("continuation_id")
                    if isinstance(cid, str) and cid.strip():
                        return cid.strip()
                meta = parsed.get("metadata")
                if isinstance(meta, dict):
                    cid = meta.get("thread_id") or meta.get("continuation_id")
                    if isinstance(cid, str) and cid.strip():
                        return cid.strip()
    except Exception:
        pass
    return ""


def _append_continuation_link(record_ids: list[str], continuation_id: str) -> None:
    """Append-only link event so turn-1 records bind to continuation_id without rewriting JSONL."""
    if not record_ids or not continuation_id:
        return
    now = datetime.now().astimezone()
    link_event = {
        "record_type": "link",
        "record_ids": list(dict.fromkeys(record_ids)),
        "continuation_id": continuation_id,
        "ts": now.isoformat(timespec="milliseconds"),
        "ts_ms": int(now.timestamp() * 1000),
    }
    append_usage_record(link_event)


def end_tool_context(token: contextvars.Token, ctx: dict[str, Any], result: Any = None) -> None:
    try:
        if not ctx.get("continuation_id") and ctx.get("record_ids") and result:
            new_cid = _extract_continuation_id_from_result(result)
            if new_cid:
                ctx["continuation_id"] = new_cid
                _append_continuation_link(ctx["record_ids"], new_cid)
    except Exception:
        pass
    finally:
        _CURRENT_TOOL_CTX.reset(token)


def _detect_blocked_status(response: Any) -> tuple[str, str]:
    meta = getattr(response, "metadata", None)
    if not isinstance(meta, dict):
        return "ok", ""
    if meta.get("is_blocked_by_safety"):
        reason = _sanitize_preview(str(meta.get("safety_feedback") or "Safety blocked"), 120)
        return "blocked", reason
    finish = str(meta.get("finish_reason") or "").upper()
    if finish in _SAFETY_FINISH_REASONS:
        return "blocked", f"Blocked ({finish})"
    return "ok", ""


def _extract_tokens_and_source(
    response: Any,
    prompt: Any,
    system_prompt: Any,
) -> tuple[int, int, int, int, int, str]:
    raw_usage = getattr(response, "usage", None)
    usage = raw_usage if isinstance(raw_usage, dict) else {}

    in_raw = _safe_nonneg_int(usage.get("input_tokens"))
    out_raw = _safe_nonneg_int(usage.get("output_tokens"))
    cached_raw = _safe_nonneg_int(usage.get("cached_tokens"))
    reason_raw = _safe_nonneg_int(usage.get("reasoning_tokens"))
    tot_raw = _safe_nonneg_int(usage.get("total_tokens"))

    has_api_usage = any(v is not None for v in (in_raw, out_raw, tot_raw))
    if has_api_usage:
        in_tok = in_raw or 0
        out_tok = out_raw or 0
        cached_tok = cached_raw or 0
        reason_tok = reason_raw or 0
        tot_tok = tot_raw if tot_raw is not None else (in_tok + out_tok)
        return in_tok, out_tok, cached_tok, reason_tok, tot_tok, "api"

    content = getattr(response, "content", None)
    if isinstance(content, str) and (content or prompt):
        in_tok = _estimate_tokens((system_prompt or "") + "\n" + (prompt or ""))
        out_tok = _estimate_tokens(content)
        return in_tok, out_tok, 0, 0, in_tok + out_tok, "estimated"

    return 0, 0, 0, 0, 0, "unknown"


def _build_base_record(
    *,
    ctx: dict[str, Any],
    provider_type: str,
    provider_label: str,
    model_requested: str,
    fallback_prompt: Any = "",
) -> dict[str, Any]:
    now = datetime.now().astimezone()
    rec_id = str(uuid.uuid4())
    preview = ctx.get("prompt_preview") or (
        _sanitize_preview(fallback_prompt, 160) if _prompt_preview_enabled() else ""
    )
    return {
        "record_type": "call",
        "id": rec_id,
        "ts": now.isoformat(timespec="milliseconds"),
        "ts_ms": int(now.timestamp() * 1000),
        "call_group_id": ctx.get("call_group_id", ""),
        "tool_name": ctx.get("tool_name", "direct"),
        "continuation_id": ctx.get("continuation_id", ""),
        "conversation_id": ctx.get("conversation_id", ""),
        "conversation_title": ctx.get("conversation_title", ""),
        "attribution_source": ctx.get("attribution_source", "none"),
        "workspace": ctx.get("workspace", ""),
        "prompt_preview": preview,
        "provider": provider_type,
        "provider_label": provider_label,
        "model_requested": str(model_requested or ""),
        "model_used": str(model_requested or ""),
        "reasoning_effort": "",
        "input_tokens": 0,
        "output_tokens": 0,
        "cached_tokens": 0,
        "reasoning_tokens": 0,
        "total_tokens": 0,
        "usage_source": "unknown",
        "latency_ms": 0,
        "ttft_ms": None,
        "reasoning_chars": 0,
        "retry_count": 0,
        "internal_stream": None,
        "fallback_from": "",
        "fallback_reason": "",
        "status": "ok",
        "error": "",
    }


def record_cli_usage(
    *,
    cli_name: str,
    model_used: str = "",
    reasoning_effort: str = "",
    latency_ms: int = 0,
    status: str = "ok",
    error: str = "",
    usage: Optional[dict[str, Any]] = None,
) -> None:
    """Best-effort telemetry hook for external CLI invocations (e.g. `clink`)."""
    try:
        ctx = _CURRENT_TOOL_CTX.get() or {}
        rec = _build_base_record(
            ctx=ctx,
            provider_type=f"cli:{cli_name}",
            provider_label=f"CLI ({cli_name})",
            model_requested=model_used or cli_name,
        )
        rec["tool_name"] = ctx.get("tool_name") or "clink"
        rec["model_used"] = str(model_used or cli_name)
        rec["reasoning_effort"] = str(reasoning_effort or "")
        rec["latency_ms"] = max(0, int(latency_ms))
        rec["status"] = "error" if status == "error" else "ok"
        rec["error"] = _redact_secrets(str(error or ""))[:140]

        if isinstance(usage, dict) and status != "error":
            in_tok = _safe_nonneg_int(usage.get("input_tokens"))
            out_tok = _safe_nonneg_int(usage.get("output_tokens"))
            cached_tok = _safe_nonneg_int(usage.get("cached_tokens")) or 0
            reason_tok = _safe_nonneg_int(usage.get("reasoning_tokens")) or 0
            tot_tok = _safe_nonneg_int(usage.get("total_tokens"))
            if any(v is not None for v in (in_tok, out_tok, tot_tok)):
                rec["input_tokens"] = in_tok or 0
                rec["output_tokens"] = out_tok or 0
                rec["cached_tokens"] = cached_tok
                rec["reasoning_tokens"] = reason_tok
                rec["total_tokens"] = tot_tok if tot_tok is not None else ((in_tok or 0) + (out_tok or 0))
                rec["usage_source"] = "api"

        append_usage_record(rec)
        if isinstance(ctx.get("record_ids"), list):
            with _WRITE_LOCK:
                ctx["record_ids"].append(rec["id"])
    except Exception as exc:
        logger.debug("record_cli_usage failed: %s", exc)


def wrap_provider_for_usage_logging(provider: Any) -> Any:
    """Wrap provider.generate_content once to log every external model invocation safely."""
    if provider is None or getattr(provider, "_pal_usage_wrapped", False):
        return provider

    orig_generate = getattr(provider, "generate_content", None)
    if not callable(orig_generate):
        return provider

    def wrapped_generate_content(*args: Any, **kwargs: Any) -> Any:
        prompt = kwargs.get("prompt") if "prompt" in kwargs else (args[0] if len(args) > 0 else "")
        model_name = kwargs.get("model_name") if "model_name" in kwargs else (args[1] if len(args) > 1 else "")
        system_prompt = (
            kwargs.get("system_prompt")
            if "system_prompt" in kwargs
            else (args[2] if len(args) > 2 else None)
        )

        started = time.perf_counter()
        ctx = _CURRENT_TOOL_CTX.get() or {}
        fb_ctx = _FALLBACK_CTX.get() or {}
        fallback_from = str(fb_ctx.get("fallback_from") or "").strip()
        fallback_reason = str(fb_ctx.get("fallback_reason") or "").strip()
        effective_requested_model = fallback_from or str(model_name or "")
        try:
            provider_type = provider.get_provider_type().value
        except Exception:
            provider_type = type(provider).__name__
        provider_label = str(getattr(provider, "FRIENDLY_NAME", provider_type) or provider_type)

        # Phase 1: execute the underlying provider call in its own isolated try/except
        try:
            response = orig_generate(*args, **kwargs)
        except Exception as exc:
            try:
                latency_ms = int((time.perf_counter() - started) * 1000)
                retry_count = _safe_nonneg_int(getattr(exc, "_pal_retry_count", 0)) or 0
                raw_stream_flag = getattr(exc, "_pal_internal_stream", None)
                internal_stream = raw_stream_flag if isinstance(raw_stream_flag, bool) else None
                rec = _build_base_record(
                    ctx=ctx,
                    provider_type=provider_type,
                    provider_label=provider_label,
                    model_requested=effective_requested_model,
                    fallback_prompt=prompt,
                )
                rec.update(
                    {
                        "model_used": str(model_name or ""),
                        "reasoning_effort": str(kwargs.get("thinking_mode") or ""),
                        "latency_ms": latency_ms,
                        "retry_count": retry_count,
                        "internal_stream": internal_stream,
                        "fallback_from": fallback_from,
                        "fallback_reason": fallback_reason,
                        "status": "error",
                        "usage_source": "unknown",
                        "error": _classify_error(exc),
                    }
                )
                append_usage_record(rec)
                if isinstance(ctx.get("record_ids"), list):
                    with _WRITE_LOCK:
                        ctx["record_ids"].append(rec["id"])
            except Exception as tel_exc:
                logger.debug("Error telemetry logging failed: %s", tel_exc)
            raise

        # Phase 2: strictly best-effort telemetry; MUST NEVER alter or fail a successful response
        try:
            latency_ms = int((time.perf_counter() - started) * 1000)
            in_tok, out_tok, cached_tok, reason_tok, tot_tok, usage_source = _extract_tokens_and_source(
                response, prompt, system_prompt
            )
            status, status_detail = _detect_blocked_status(response)
            meta = getattr(response, "metadata", None)
            meta_dict = meta if isinstance(meta, dict) else {}
            meta_model = meta_dict.get("model")
            meta_effort = meta_dict.get("reasoning_effort") or meta_dict.get("thinking_mode")
            model_used = str(meta_model or getattr(response, "model_name", "") or model_name or "")
            ttft_ms = _safe_nonneg_int(meta_dict.get("ttft_ms"))
            reasoning_chars = _safe_nonneg_int(meta_dict.get("reasoning_chars")) or 0
            retry_count = _safe_nonneg_int(meta_dict.get("retry_count")) or 0
            raw_stream_flag = meta_dict.get("internal_stream")
            internal_stream = raw_stream_flag if isinstance(raw_stream_flag, bool) else None
            meta_fb_from = str(meta_dict.get("fallback_from") or fallback_from or "").strip()
            meta_fb_reason = _redact_secrets(str(meta_dict.get("fallback_reason") or fallback_reason or ""))[:140]
            final_requested = meta_fb_from or effective_requested_model

            rec = _build_base_record(
                ctx=ctx,
                provider_type=provider_type,
                provider_label=provider_label,
                model_requested=final_requested,
                fallback_prompt=prompt,
            )
            rec.update(
                {
                    "model_used": model_used,
                    "reasoning_effort": str(meta_effort or ""),
                    "input_tokens": in_tok,
                    "output_tokens": out_tok,
                    "cached_tokens": cached_tok,
                    "reasoning_tokens": reason_tok,
                    "total_tokens": tot_tok,
                    "usage_source": usage_source,
                    "latency_ms": latency_ms,
                    "ttft_ms": ttft_ms,
                    "reasoning_chars": reasoning_chars,
                    "retry_count": retry_count,
                    "internal_stream": internal_stream,
                    "fallback_from": meta_fb_from,
                    "fallback_reason": meta_fb_reason,
                    "status": status,
                    "error": status_detail,
                }
            )
            append_usage_record(rec)
            if isinstance(ctx.get("record_ids"), list):
                with _WRITE_LOCK:
                    ctx["record_ids"].append(rec["id"])
        except Exception as tel_exc:
            logger.debug("Post-call telemetry logging failed (response unaffected): %s", tel_exc)

        return response

    provider.generate_content = wrapped_generate_content
    provider._pal_usage_wrapped = True
    return provider
