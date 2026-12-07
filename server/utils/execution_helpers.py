"""Async execution, context propagation, and optional fallback helpers for PAL MCP tools.

Centralizes three server-side reliability improvements:
1. Offloading blocking provider SDK calls onto worker threads via ``asyncio.to_thread``
   while preserving ``contextvars`` (so telemetry context stays isolated across concurrent calls).
2. Controlled concurrency settings for multi-model ``consensus`` workflows.
3. Optional automatic fallback to ``PAL_FALLBACK_MODEL`` after a primary model exhausts
   retries on transient upstream errors (503 / 502 / 504 / 524 / 429 / timeouts).
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
from typing import Any, Callable, TypeVar

from utils.env import get_env

logger = logging.getLogger(__name__)

T = TypeVar("T")

_NON_FALLBACK_INDICATORS = (
    "invalid_api_key",
    "incorrect api key",
    "authentication",
    "unauthorized",
    "forbidden",
    "context_length_exceeded",
    "maximum context length",
    "not allowed by restriction policy",
    "unsupported model",
    "model not found",
    "safety",
    "content_filter",
    "status code: 400",
    "error code: 400",
    "status code: 401",
    "error code: 401",
    "status code: 403",
    "error code: 403",
    "status code: 404",
    "error code: 404",
    "status code: 422",
    "error code: 422",
)

_TRANSIENT_INDICATORS = (
    "502",
    "503",
    "504",
    "524",
    "408",
    "429",
    "temporarily unavailable",
    "service unavailable",
    "temporarily",
    "unavailable",
    "overloaded",
    "bad gateway",
    "gateway timeout",
    "timed out",
    "timeout",
    "connection reset",
    "connection refused",
    "connection error",
    "apiconnectionerror",
    "apitimeouterror",
    "remoteprotocolerror",
    "rate limit",
    "too many requests",
)


def get_consensus_concurrency() -> int:
    """Return bounded concurrency for multi-model consensus consultations (1..5, default 2)."""
    raw = str(get_env("PAL_CONSENSUS_CONCURRENCY", "2") or "2").strip()
    try:
        parsed = int(raw)
    except ValueError:
        return 2
    return max(1, min(5, parsed))


def get_fallback_model() -> str:
    """Return configured optional fallback model name, or empty string when disabled."""
    return str(get_env("PAL_FALLBACK_MODEL", "") or "").strip()


def is_transient_service_error(exc: BaseException) -> bool:
    """Return True when ``exc`` indicates an upstream transient outage eligible for fallback."""
    status = getattr(exc, "status_code", None)
    if status in (400, 401, 403, 404, 422):
        return False

    msg = str(exc or "").lower()
    cause = getattr(exc, "__cause__", None)
    if cause is not None:
        cause_status = getattr(cause, "status_code", None)
        if cause_status in (400, 401, 403, 404, 422):
            return False
        if cause_status in (408, 429, 500, 502, 503, 504, 524):
            # Exclude permanent token-size 429s
            if cause_status == 429 and ("context_length_exceeded" in msg or "'type': 'tokens'" in msg):
                return False
            return True
        msg = f"{msg} {str(cause).lower()}"

    if any(tok in msg for tok in _NON_FALLBACK_INDICATORS):
        return False

    if status in (408, 429, 500, 502, 503, 504, 524):
        if status == 429 and ("context_length_exceeded" in msg or "'type': 'tokens'" in msg):
            return False
        return True

    if "429" in msg and ("'type': 'tokens'" in msg or '"type": "tokens"' in msg):
        return False

    return any(tok in msg for tok in _TRANSIENT_INDICATORS)


async def run_in_thread_with_context(func: Callable[..., T], /, *args: Any, **kwargs: Any) -> T:
    """Run a blocking callable in a worker thread while preserving current contextvars."""
    ctx = contextvars.copy_context()
    return await asyncio.to_thread(ctx.run, func, *args, **kwargs)


async def generate_content_async(provider: Any, *, model_name: str, **kwargs: Any) -> Any:
    """Invoke ``provider.generate_content`` off the event loop with optional fallback model.

    If ``PAL_FALLBACK_MODEL`` is configured and the primary model fails with a transient
    service error (e.g. 503 / temporarily unavailable / 524 / timeout) after its own retries,
    automatically attempts one call against the configured fallback model and annotates
    both telemetry and ``ModelResponse.metadata`` with ``fallback_from`` & ``fallback_reason``.
    """
    try:
        return await run_in_thread_with_context(provider.generate_content, model_name=model_name, **kwargs)
    except Exception as primary_exc:
        fallback_model = get_fallback_model()
        if not fallback_model:
            raise
        if fallback_model.lower() == str(model_name or "").strip().lower():
            raise
        if not is_transient_service_error(primary_exc):
            raise

        from providers.registry import ModelProviderRegistry
        from utils.usage_logger import _classify_error, fallback_telemetry_context

        fallback_provider = ModelProviderRegistry.get_provider_for_model(fallback_model)
        if fallback_provider is None:
            logger.warning(
                "PAL_FALLBACK_MODEL='%s' could not be resolved to any configured provider; re-raising primary error",
                fallback_model,
            )
            raise

        # Avoid falling back onto the exact same canonical model via alias
        try:
            primary_canonical = provider._resolve_model_name(model_name)
            fallback_canonical = fallback_provider._resolve_model_name(fallback_model)
            if str(primary_canonical).strip().lower() == str(fallback_canonical).strip().lower():
                raise primary_exc
        except Exception as canonical_exc:
            if canonical_exc is primary_exc:
                raise

        # Adapt temperature & thinking_mode safely for fallback model capabilities
        fb_kwargs = dict(kwargs)
        try:
            fb_caps = fallback_provider.get_capabilities(fallback_model)
            if fb_caps is not None:
                if "temperature" in fb_kwargs and fb_kwargs["temperature"] is not None:
                    eff_temp = fb_caps.get_effective_temperature(fb_kwargs["temperature"])
                    if eff_temp is not None:
                        fb_kwargs["temperature"] = eff_temp
                supports_thinking = bool(getattr(fb_caps, "supports_extended_thinking", False)) or bool(
                    getattr(fb_caps, "default_reasoning_effort", None)
                )
                if not supports_thinking:
                    fb_kwargs["thinking_mode"] = None
        except Exception as cap_exc:
            logger.debug("Fallback capability adjustment skipped for '%s': %s", fallback_model, cap_exc)

        fallback_reason = _classify_error(primary_exc)
        logger.warning(
            "Primary model '%s' failed with transient error (%s); falling back to PAL_FALLBACK_MODEL='%s'",
            model_name,
            fallback_reason,
            fallback_model,
        )

        with fallback_telemetry_context(fallback_from=str(model_name), fallback_reason=fallback_reason):
            fb_response = await run_in_thread_with_context(
                fallback_provider.generate_content,
                model_name=fallback_model,
                **fb_kwargs,
            )

        # Ensure metadata on returned ModelResponse records fallback provenance even when unwrapped
        try:
            if getattr(fb_response, "metadata", None) is None:
                fb_response.metadata = {}
            if isinstance(fb_response.metadata, dict):
                fb_response.metadata.setdefault("fallback_from", str(model_name))
                fb_response.metadata.setdefault("fallback_reason", fallback_reason)
        except Exception:
            pass

        return fb_response
