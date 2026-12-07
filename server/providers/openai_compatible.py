"""Base class for OpenAI-compatible API providers."""

import copy
import ipaddress
import logging
import re
import time
from typing import Optional
from urllib.parse import urlparse

from openai import OpenAI

from utils.env import get_env, suppress_env_vars
from utils.image_utils import validate_image

from .base import ModelProvider
from .shared import (
    ModelCapabilities,
    ModelResponse,
    ProviderType,
)


class OpenAICompatibleProvider(ModelProvider):
    """Shared implementation for OpenAI API lookalikes.

    The class owns HTTP client configuration (timeouts, proxy hardening,
    custom headers) and normalises the OpenAI SDK responses into
    :class:`~providers.shared.ModelResponse`.  Concrete subclasses only need to
    provide capability metadata and any provider-specific request tweaks.
    """

    DEFAULT_HEADERS = {}
    FRIENDLY_NAME = "OpenAI Compatible"

    _VALID_EFFORTS = {"none", "minimal", "low", "medium", "high", "xhigh", "max"}
    _EFFORT_RANK = {
        "none": 0,
        "minimal": 1,
        "low": 2,
        "medium": 3,
        "high": 4,
        "xhigh": 5,
        "max": 6,
    }
    _INLINE_EFFORT_RE = re.compile(r"\((none|minimal|low|medium|high|xhigh|max)\)\s*$", re.IGNORECASE)
    _LEGACY_O_SERIES_RE = re.compile(r"(?:^|/)o[134](?:$|[-.])", re.IGNORECASE)

    @classmethod
    def _normalize_effort_for_model(cls, effort: str, resolved_model: str) -> str:
        tier = str(effort or "").strip().lower()
        if tier not in cls._VALID_EFFORTS:
            return "xhigh"
        low_model = str(resolved_model or "").lower()
        # GPT-6 (Sol / Astra) rejects `none` and uses `low` as floor
        if "gpt-6" in low_model:
            if tier in {"none", "minimal"}:
                return "low"
            return tier
        # Legacy O-series (o1, o3, o4-mini without codex-max) supports low/medium/high
        if cls._LEGACY_O_SERIES_RE.search(low_model) and "codex-max" not in low_model:
            if tier in {"none", "minimal"}:
                return "low"
            if tier in {"xhigh", "max"}:
                return "high"
            return tier
        # General GPT-5 / Codex / CPA / OpenRouter reasoning models
        return tier

    @classmethod
    def _resolve_reasoning_effort(
        cls,
        resolved_model: str,
        capabilities: Optional[ModelCapabilities],
        thinking_mode: Optional[str],
        thinking_mode_explicit: bool = False,
        for_responses_api: bool = False,
    ) -> tuple[Optional[str], Optional[str]]:
        """Resolve (payload_effort, telemetry_effort).

        Policy (`REASONING_EFFORT_POLICY`, default `floor`):
          - Inline CPA suffix in model name e.g. `gpt-5.4(high)` always wins (no duplicate body field).
          - Model default `off` disables sending `reasoning_effort`.
          - Baseline `configured_default`: model `default_reasoning_effort` > env `DEFAULT_REASONING_EFFORT` > `"xhigh"`.
          - `floor` (default): never drop below `configured_default` (prevents calling Agents from downgrading
            to `low`/`medium` behind the user's back, while still allowing upward overrides such as `max`).
          - `lock`: always use `configured_default` regardless of per-call `thinking_mode`.
          - `override`: allow explicit per-call `thinking_mode` to raise OR lower below `configured_default`.
        """
        inline_match = cls._INLINE_EFFORT_RE.search(str(resolved_model or ""))
        if inline_match:
            return None, inline_match.group(1).lower()

        model_default = (
            str(getattr(capabilities, "default_reasoning_effort", "") or "").strip().lower()
            if capabilities
            else ""
        )
        if model_default == "off":
            return None, None

        supports_thinking = bool(getattr(capabilities, "supports_extended_thinking", False)) if capabilities else False
        explicit_tier = str(thinking_mode or "").strip().lower() if thinking_mode_explicit else ""
        tool_tier = str(thinking_mode or "").strip().lower() if thinking_mode else ""
        env_default = str(get_env("DEFAULT_REASONING_EFFORT", "") or "").strip().lower()
        policy = str(get_env("REASONING_EFFORT_POLICY", "floor") or "floor").strip().lower()
        if policy not in {"floor", "lock", "override"}:
            policy = "floor"

        if not supports_thinking and not model_default and not for_responses_api:
            return None, None

        if model_default in cls._VALID_EFFORTS:
            configured_default = model_default
        elif env_default in cls._VALID_EFFORTS:
            configured_default = env_default
        else:
            configured_default = "xhigh"

        if policy == "lock":
            chosen = configured_default
        elif policy == "override":
            if explicit_tier in cls._VALID_EFFORTS:
                chosen = explicit_tier
            elif model_default in cls._VALID_EFFORTS:
                chosen = model_default
            elif env_default in cls._VALID_EFFORTS:
                chosen = env_default
            elif tool_tier in cls._VALID_EFFORTS:
                chosen = tool_tier
            else:
                chosen = configured_default
        else:
            # Default policy = "floor": use configured_default as minimum floor
            candidate = (
                explicit_tier
                if explicit_tier in cls._VALID_EFFORTS
                else (tool_tier if tool_tier in cls._VALID_EFFORTS else configured_default)
            )
            if cls._EFFORT_RANK.get(candidate, 0) < cls._EFFORT_RANK.get(configured_default, 0):
                if explicit_tier in cls._VALID_EFFORTS:
                    logging.info(
                        "Raised per-call thinking_mode='%s' to configured floor '%s' for %s "
                        "(set REASONING_EFFORT_POLICY=override to allow downgrades)",
                        explicit_tier,
                        configured_default,
                        resolved_model,
                    )
                chosen = configured_default
            else:
                chosen = candidate

        normalized = cls._normalize_effort_for_model(chosen, resolved_model)
        return normalized, normalized

    @staticmethod
    def _is_reasoning_effort_400(exc: Exception) -> bool:
        status = getattr(exc, "status_code", None)
        msg = str(exc or "").lower()
        is_400 = status == 400 or "400" in msg or "badrequest" in type(exc).__name__.lower()
        if not is_400:
            return False
        return any(tok in msg for tok in ("reasoning_effort", "reasoning.effort", "reasoning", "effort", "unrecognized", "extra_forbidden"))

    @staticmethod
    def _is_stream_options_400(exc: Exception) -> bool:
        status = getattr(exc, "status_code", None)
        msg = str(exc or "").lower()
        is_400 = status == 400 or "400" in msg or "badrequest" in type(exc).__name__.lower()
        return is_400 and any(tok in msg for tok in ("stream_options", "include_usage", "extra_forbidden", "unrecognized"))

    @staticmethod
    def _is_stream_400(exc: Exception) -> bool:
        status = getattr(exc, "status_code", None)
        msg = str(exc or "").lower()
        is_400 = status == 400 or "400" in msg or "badrequest" in type(exc).__name__.lower()
        return is_400 and "stream" in msg

    @staticmethod
    def _fallback_effort_on_400(current_effort: str) -> Optional[str]:
        if current_effort in {"max", "xhigh"}:
            return "high"
        if current_effort in {"none", "minimal"}:
            return "low"
        return None

    @staticmethod
    def _extract_reasoning_text_length(obj) -> int:
        """Return character count of reasoning fields on a delta/message without persisting text."""
        if obj is None:
            return 0
        total = 0
        seen: set[int] = set()
        for field in ("reasoning_content", "reasoning"):
            val = getattr(obj, field, None)
            if isinstance(val, str) and val and id(val) not in seen:
                seen.add(id(val))
                total += len(val)
        extra = getattr(obj, "model_extra", None)
        if isinstance(extra, dict):
            for field in ("reasoning_content", "reasoning"):
                val = extra.get(field)
                if isinstance(val, str) and val and id(val) not in seen:
                    seen.add(id(val))
                    total += len(val)
        return total

    def _consume_chat_stream(
        self,
        stream_obj,
        resolved_model: str,
        request_started: Optional[float] = None,
    ) -> tuple[str, Optional[str], str, Optional[str], int, dict[str, int], dict[str, Optional[int]]]:
        """Assemble an OpenAI SSE chat completion stream into final text, metadata, usage, and stream stats."""
        content_parts: list[str] = []
        finish_reason: Optional[str] = None
        resp_model: str = resolved_model
        resp_id: Optional[str] = None
        resp_created: int = 0
        usage: dict[str, int] = {}
        saw_any_chunk = False
        first_chunk_ms: Optional[int] = None
        ttft_ms: Optional[int] = None
        reasoning_chars = 0

        for chunk in stream_obj:
            now_ms = int((time.perf_counter() - request_started) * 1000) if request_started is not None else None
            if not saw_any_chunk:
                saw_any_chunk = True
                if now_ms is not None:
                    first_chunk_ms = max(0, now_ms)
            c_model = getattr(chunk, "model", None)
            if c_model:
                resp_model = c_model
            c_id = getattr(chunk, "id", None)
            if c_id:
                resp_id = c_id
            c_created = getattr(chunk, "created", None)
            if c_created:
                resp_created = c_created

            if getattr(chunk, "usage", None):
                extracted = self._extract_usage(chunk)
                if extracted:
                    usage = extracted

            choices = getattr(chunk, "choices", None)
            if choices:
                first = choices[0]
                delta = getattr(first, "delta", None)
                piece = getattr(delta, "content", None) if delta is not None else None
                chunk_reasoning_len = self._extract_reasoning_text_length(delta)
                if chunk_reasoning_len > 0:
                    reasoning_chars += chunk_reasoning_len
                if isinstance(piece, str) and piece:
                    content_parts.append(piece)
                if ttft_ms is None and now_ms is not None and ((isinstance(piece, str) and piece) or chunk_reasoning_len > 0):
                    ttft_ms = max(0, now_ms)
                fr = getattr(first, "finish_reason", None)
                if fr:
                    finish_reason = fr

        if not saw_any_chunk:
            raise ValueError(f"Provider returned empty stream for model '{resolved_model}'")

        if ttft_ms is None:
            ttft_ms = first_chunk_ms

        stream_stats = {
            "ttft_ms": ttft_ms,
            "reasoning_chars": reasoning_chars,
        }
        return "".join(content_parts), finish_reason, resp_model, resp_id, resp_created, usage, stream_stats

    def __init__(self, api_key: str, base_url: str = None, **kwargs):
        """Initialize the provider with API key and optional base URL.

        Args:
            api_key: API key for authentication
            base_url: Base URL for the API endpoint
            **kwargs: Additional configuration options including timeout
        """
        self._allowed_alias_cache: dict[str, str] = {}
        super().__init__(api_key, **kwargs)
        self._client = None
        self.base_url = base_url
        self.organization = kwargs.get("organization")
        self.allowed_models = self._parse_allowed_models()

        # Configure timeouts - especially important for custom/local endpoints
        self.timeout_config = self._configure_timeouts(**kwargs)

        # Validate base URL for security
        if self.base_url:
            self._validate_base_url()

        # Warn if using external URL without authentication
        if self.base_url and not self._is_localhost_url() and not api_key:
            logging.warning(
                f"Using external URL '{self.base_url}' without API key. "
                "This may be insecure. Consider setting an API key for authentication."
            )

    def _ensure_model_allowed(
        self,
        capabilities: ModelCapabilities,
        canonical_name: str,
        requested_name: str,
    ) -> None:
        """Respect provider-specific allowlists before default restriction checks."""

        super()._ensure_model_allowed(capabilities, canonical_name, requested_name)

        if self.allowed_models is not None:
            requested = requested_name.lower()
            canonical = canonical_name.lower()

            if requested not in self.allowed_models and canonical not in self.allowed_models:
                allowed = False
                for allowed_entry in list(self.allowed_models):
                    normalized_resolved = self._allowed_alias_cache.get(allowed_entry)
                    if normalized_resolved is None:
                        try:
                            resolved_name = self._resolve_model_name(allowed_entry)
                        except Exception:
                            continue

                        if not resolved_name:
                            continue

                        normalized_resolved = resolved_name.lower()
                        self._allowed_alias_cache[allowed_entry] = normalized_resolved

                    if normalized_resolved == canonical:
                        # Canonical match discovered via alias resolution – mark as allowed and
                        # memoise the canonical entry for future lookups.
                        allowed = True
                        self._allowed_alias_cache[canonical] = canonical
                        self.allowed_models.add(canonical)
                        break

                if not allowed:
                    raise ValueError(
                        f"Model '{requested_name}' is not allowed by restriction policy. Allowed models: {sorted(self.allowed_models)}"
                    )

    def _parse_allowed_models(self) -> Optional[set[str]]:
        """Parse allowed models from environment variable.

        Returns:
            Set of allowed model names (lowercase) or None if not configured
        """
        # Get provider-specific allowed models
        provider_type = self.get_provider_type().value.upper()
        env_var = f"{provider_type}_ALLOWED_MODELS"
        models_str = get_env(env_var, "") or ""

        if models_str:
            # Parse and normalize to lowercase for case-insensitive comparison
            models = {m.strip().lower() for m in models_str.split(",") if m.strip()}
            if models:
                logging.info(f"Configured allowed models for {self.FRIENDLY_NAME}: {sorted(models)}")
                self._allowed_alias_cache = {}
                return models

        # Log info if no allow-list configured for proxy providers
        if self.get_provider_type() not in [ProviderType.GOOGLE, ProviderType.OPENAI]:
            logging.info(
                f"Model allow-list not configured for {self.FRIENDLY_NAME} - all models permitted. "
                f"To restrict access, set {env_var} with comma-separated model names."
            )

        return None

    def _configure_timeouts(self, **kwargs):
        """Configure timeout settings based on provider type and custom settings.

        Custom URLs and local models often need longer timeouts due to:
        - Network latency on local networks
        - Extended thinking models taking longer to respond
        - Local inference being slower than cloud APIs

        Returns:
            httpx.Timeout object with appropriate timeout settings
        """
        import httpx

        # Default timeouts - more generous for custom/local endpoints
        default_connect = 30.0  # 30 seconds for connection (vs OpenAI's 5s)
        default_read = 600.0  # 10 minutes for reading (same as OpenAI default)
        default_write = 600.0  # 10 minutes for writing
        default_pool = 600.0  # 10 minutes for pool

        # For custom/local URLs, use even longer timeouts
        if self.base_url and self._is_localhost_url():
            default_connect = 60.0  # 1 minute for local connections
            default_read = 1800.0  # 30 minutes for local models (extended thinking)
            default_write = 1800.0  # 30 minutes for local models
            default_pool = 1800.0  # 30 minutes for local models
            logging.info(f"Using extended timeouts for local endpoint: {self.base_url}")
        elif self.base_url:
            default_connect = 45.0  # 45 seconds for custom remote endpoints
            default_read = 900.0  # 15 minutes for custom remote endpoints
            default_write = 900.0  # 15 minutes for custom remote endpoints
            default_pool = 900.0  # 15 minutes for custom remote endpoints
            logging.info(f"Using extended timeouts for custom endpoint: {self.base_url}")

        # Allow override via kwargs or environment variables in future, for now...
        connect_timeout = kwargs.get("connect_timeout")
        if connect_timeout is None:
            connect_timeout_raw = get_env("CUSTOM_CONNECT_TIMEOUT")
            connect_timeout = float(connect_timeout_raw) if connect_timeout_raw is not None else float(default_connect)

        read_timeout = kwargs.get("read_timeout")
        if read_timeout is None:
            read_timeout_raw = get_env("CUSTOM_READ_TIMEOUT")
            read_timeout = float(read_timeout_raw) if read_timeout_raw is not None else float(default_read)

        write_timeout = kwargs.get("write_timeout")
        if write_timeout is None:
            write_timeout_raw = get_env("CUSTOM_WRITE_TIMEOUT")
            write_timeout = float(write_timeout_raw) if write_timeout_raw is not None else float(default_write)

        pool_timeout = kwargs.get("pool_timeout")
        if pool_timeout is None:
            pool_timeout_raw = get_env("CUSTOM_POOL_TIMEOUT")
            pool_timeout = float(pool_timeout_raw) if pool_timeout_raw is not None else float(default_pool)

        timeout = httpx.Timeout(connect=connect_timeout, read=read_timeout, write=write_timeout, pool=pool_timeout)

        logging.debug(
            f"Configured timeouts - Connect: {connect_timeout}s, Read: {read_timeout}s, "
            f"Write: {write_timeout}s, Pool: {pool_timeout}s"
        )

        return timeout

    def _is_localhost_url(self) -> bool:
        """Check if the base URL points to localhost or local network.

        Returns:
            True if URL is localhost or local network, False otherwise
        """
        if not self.base_url:
            return False

        try:
            parsed = urlparse(self.base_url)
            hostname = parsed.hostname

            # Check for common localhost patterns
            if hostname in ["localhost", "127.0.0.1", "::1"]:
                return True

            # Check for private network ranges (local network)
            if hostname:
                try:
                    ip = ipaddress.ip_address(hostname)
                    return ip.is_private or ip.is_loopback
                except ValueError:
                    # Not an IP address, might be a hostname
                    pass

            return False
        except Exception:
            return False

    def _validate_base_url(self) -> None:
        """Validate base URL for security (SSRF protection).

        Raises:
            ValueError: If URL is invalid or potentially unsafe
        """
        if not self.base_url:
            return

        try:
            parsed = urlparse(self.base_url)

            # Check URL scheme - only allow http/https
            if parsed.scheme not in ("http", "https"):
                raise ValueError(f"Invalid URL scheme: {parsed.scheme}. Only http/https allowed.")

            # Check hostname exists
            if not parsed.hostname:
                raise ValueError("URL must include a hostname")

            # Check port is valid (if specified)
            port = parsed.port
            if port is not None and (port < 1 or port > 65535):
                raise ValueError(f"Invalid port number: {port}. Must be between 1 and 65535.")
        except Exception as e:
            if isinstance(e, ValueError):
                raise
            raise ValueError(f"Invalid base URL '{self.base_url}': {str(e)}")

    @property
    def client(self):
        """Lazy initialization of OpenAI client with security checks and timeout configuration."""
        if self._client is None:
            import httpx

            proxy_env_vars = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]

            with suppress_env_vars(*proxy_env_vars):
                try:
                    # Create a custom httpx client that explicitly avoids proxy parameters
                    timeout_config = (
                        self.timeout_config
                        if hasattr(self, "timeout_config") and self.timeout_config
                        else httpx.Timeout(30.0)
                    )

                    # Create httpx client with minimal config to avoid proxy conflicts
                    # Note: proxies parameter was removed in httpx 0.28.0
                    # Check for test transport injection
                    if hasattr(self, "_test_transport"):
                        # Use custom transport for testing (HTTP recording/replay)
                        http_client = httpx.Client(
                            transport=self._test_transport,
                            timeout=timeout_config,
                            follow_redirects=True,
                        )
                    else:
                        # Normal production client
                        http_client = httpx.Client(
                            timeout=timeout_config,
                            follow_redirects=True,
                        )

                    # Keep client initialization minimal to avoid proxy parameter conflicts
                    client_kwargs = {
                        "api_key": self.api_key,
                        "http_client": http_client,
                    }

                    if self.base_url:
                        client_kwargs["base_url"] = self.base_url

                    if self.organization:
                        client_kwargs["organization"] = self.organization

                    # Add default headers if any
                    if self.DEFAULT_HEADERS:
                        client_kwargs["default_headers"] = self.DEFAULT_HEADERS.copy()

                    logging.debug(
                        "OpenAI client initialized with custom httpx client and timeout: %s",
                        timeout_config,
                    )

                    # Create OpenAI client with custom httpx client
                    self._client = OpenAI(**client_kwargs)

                except Exception as e:
                    # If all else fails, try absolute minimal client without custom httpx
                    logging.warning(
                        "Failed to create client with custom httpx, falling back to minimal config: %s",
                        e,
                    )
                    try:
                        minimal_kwargs = {"api_key": self.api_key}
                        if self.base_url:
                            minimal_kwargs["base_url"] = self.base_url
                        self._client = OpenAI(**minimal_kwargs)
                    except Exception as fallback_error:
                        logging.error("Even minimal OpenAI client creation failed: %s", fallback_error)
                        raise

        return self._client

    def _sanitize_for_logging(self, params: dict) -> dict:
        """Sanitize sensitive data from parameters before logging.

        Args:
            params: Dictionary of API parameters

        Returns:
            dict: Sanitized copy of parameters safe for logging
        """
        sanitized = copy.deepcopy(params)

        # Sanitize messages content
        if "input" in sanitized:
            for msg in sanitized.get("input", []):
                if isinstance(msg, dict) and "content" in msg:
                    for content_item in msg.get("content", []):
                        if isinstance(content_item, dict) and "text" in content_item:
                            # Truncate long text and add ellipsis
                            text = content_item["text"]
                            if len(text) > 100:
                                content_item["text"] = text[:100] + "... [truncated]"

        # Remove any API keys that might be in headers/auth
        sanitized.pop("api_key", None)
        sanitized.pop("authorization", None)

        return sanitized

    def _safe_extract_output_text(self, response) -> str:
        """Safely extract output_text from o3-pro response with validation.

        Args:
            response: Response object from OpenAI SDK

        Returns:
            str: The output text content

        Raises:
            ValueError: If output_text is missing, None, or not a string
        """
        logging.debug(f"Response object type: {type(response)}")
        logging.debug(f"Response attributes: {dir(response)}")

        if not hasattr(response, "output_text"):
            raise ValueError(f"o3-pro response missing output_text field. Response type: {type(response).__name__}")

        content = response.output_text
        logging.debug(f"Extracted output_text: '{content}' (type: {type(content)})")

        if content is None:
            raise ValueError("o3-pro returned None for output_text")

        if not isinstance(content, str):
            raise ValueError(f"o3-pro output_text is not a string. Got type: {type(content).__name__}")

        return content

    def _generate_with_responses_endpoint(
        self,
        model_name: str,
        messages: list,
        temperature: float,
        max_output_tokens: Optional[int] = None,
        capabilities: Optional[ModelCapabilities] = None,
        **kwargs,
    ) -> ModelResponse:
        """Generate content using the /v1/responses endpoint for reasoning models."""
        # Convert messages to the correct format for responses endpoint
        input_messages = []

        for message in messages:
            role = message.get("role", "")
            content = message.get("content", "")

            if role == "system":
                # For o3-pro, system messages should be handled carefully to avoid policy violations
                # Instead of prefixing with "System:", we'll include the system content naturally
                input_messages.append({"role": "user", "content": [{"type": "input_text", "text": content}]})
            elif role == "user":
                input_messages.append({"role": "user", "content": [{"type": "input_text", "text": content}]})
            elif role == "assistant":
                input_messages.append({"role": "assistant", "content": [{"type": "output_text", "text": content}]})

        # Prepare completion parameters for responses endpoint
        # Resolve effort from explicit thinking_mode > model default > env default > tool default > "medium"
        payload_effort, telemetry_effort = self._resolve_reasoning_effort(
            resolved_model=model_name,
            capabilities=capabilities,
            thinking_mode=kwargs.get("thinking_mode"),
            thinking_mode_explicit=bool(kwargs.get("thinking_mode_explicit", False)),
            for_responses_api=True,
        )

        completion_params = {
            "model": model_name,
            "input": input_messages,
        }
        if payload_effort:
            completion_params["reasoning"] = {"effort": payload_effort}

        # Prefer store=False by default for privacy on endpoints that support it
        if self.get_provider_type() != ProviderType.OPENROUTER:
            completion_params["store"] = False
        else:
            logging.debug(f"Omitting 'store' parameter for OpenRouter provider (model: {model_name})")

        # Responses API uses max_output_tokens (not max_completion_tokens)
        if max_output_tokens:
            completion_params["max_output_tokens"] = max_output_tokens

        # For responses endpoint, we only add parameters that are explicitly supported
        # Remove unsupported chat completion parameters that may cause API errors

        # Retry logic with progressive delays
        max_retries = 4
        retry_delays = [1, 3, 5, 8]
        attempt_counter = {"value": 0}

        def _attempt() -> ModelResponse:
            nonlocal payload_effort, telemetry_effort
            attempt_counter["value"] += 1
            logging.debug(
                "Responses API request for model=%s effort=%s keys=%s",
                model_name,
                telemetry_effort,
                sorted(completion_params.keys()),
            )

            try:
                response = self.client.responses.create(**completion_params)
            except Exception as exc:
                if payload_effort and self._is_reasoning_effort_400(exc):
                    downgraded = self._fallback_effort_on_400(payload_effort)
                    if downgraded and downgraded != payload_effort:
                        logging.warning(
                            "Responses API rejected reasoning.effort='%s' for %s; retrying with '%s'",
                            payload_effort,
                            model_name,
                            downgraded,
                        )
                        payload_effort = downgraded
                        telemetry_effort = downgraded
                        completion_params["reasoning"] = {"effort": downgraded}
                        response = self.client.responses.create(**completion_params)
                    else:
                        raise
                else:
                    raise

            content = self._safe_extract_output_text(response)

            usage = None
            if hasattr(response, "usage"):
                usage = self._extract_usage(response)
            elif hasattr(response, "input_tokens") and hasattr(response, "output_tokens"):
                input_tokens = getattr(response, "input_tokens", 0) or 0
                output_tokens = getattr(response, "output_tokens", 0) or 0
                usage = {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "total_tokens": input_tokens + output_tokens,
                }

            return ModelResponse(
                content=content,
                usage=usage,
                model_name=model_name,
                friendly_name=self.FRIENDLY_NAME,
                provider=self.get_provider_type(),
                metadata={
                    "model": getattr(response, "model", model_name),
                    "id": getattr(response, "id", ""),
                    "created": getattr(response, "created_at", 0),
                    "endpoint": "responses",
                    "reasoning_effort": telemetry_effort,
                    "thinking_mode": kwargs.get("thinking_mode"),
                    "retry_count": max(0, attempt_counter["value"] - 1),
                    "internal_stream": False,
                },
            )

        try:
            return self._run_with_retries(
                operation=_attempt,
                max_attempts=max_retries,
                delays=retry_delays,
                log_prefix="responses endpoint",
            )
        except Exception as exc:
            attempts = max(attempt_counter["value"], 1)
            error_msg = f"responses endpoint error after {attempts} attempt{'s' if attempts > 1 else ''}: {exc}"
            logging.error(error_msg)
            err = RuntimeError(error_msg)
            err._pal_retry_count = max(0, attempts - 1)
            err._pal_internal_stream = False
            raise err from exc

    def generate_content(
        self,
        prompt: str,
        model_name: str,
        system_prompt: Optional[str] = None,
        temperature: float = 0.3,
        max_output_tokens: Optional[int] = None,
        images: Optional[list[str]] = None,
        **kwargs,
    ) -> ModelResponse:
        """Generate content using the OpenAI-compatible API.

        Args:
            prompt: User prompt to send to the model
            model_name: Canonical model name or its alias
            system_prompt: Optional system prompt for model behavior
            temperature: Sampling temperature
            max_output_tokens: Maximum tokens to generate
            images: Optional list of image paths or data URLs to include with the prompt (for vision models)
            **kwargs: Additional provider-specific parameters

        Returns:
            ModelResponse with generated content and metadata
        """
        # Validate model name against allow-list
        if not self.validate_model_name(model_name):
            raise ValueError(f"Model '{model_name}' not in allowed models list. Allowed models: {self.allowed_models}")

        capabilities: Optional[ModelCapabilities]
        try:
            capabilities = self.get_capabilities(model_name)
        except Exception as exc:
            logging.debug(f"Falling back to generic capabilities for {model_name}: {exc}")
            capabilities = None

        # Get effective temperature for this model from capabilities when available
        if capabilities:
            effective_temperature = capabilities.get_effective_temperature(temperature)
            if effective_temperature is not None and effective_temperature != temperature:
                logging.debug(
                    f"Adjusting temperature from {temperature} to {effective_temperature} for model {model_name}"
                )
        else:
            effective_temperature = temperature

        # Only validate if temperature is not None (meaning the model supports it)
        if effective_temperature is not None:
            # Validate parameters with the effective temperature
            self.validate_parameters(model_name, effective_temperature)

        # Resolve to canonical model name
        resolved_model = self._resolve_model_name(model_name)

        # Prepare messages
        messages = []
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})

        # Prepare user message with text and potentially images
        user_content = []
        user_content.append({"type": "text", "text": prompt})

        # Add images if provided and model supports vision
        if images and capabilities and capabilities.supports_images:
            for image_path in images:
                try:
                    image_content = self._process_image(image_path)
                    if image_content:
                        user_content.append(image_content)
                except Exception as e:
                    logging.warning(f"Failed to process image {image_path}: {e}")
                    # Continue with other images and text
                    continue
        elif images and (not capabilities or not capabilities.supports_images):
            logging.warning(f"Model {resolved_model} does not support images, ignoring {len(images)} image(s)")

        # Add user message
        if len(user_content) == 1:
            # Only text content, use simple string format for compatibility
            messages.append({"role": "user", "content": prompt})
        else:
            # Text + images, use content array format
            messages.append({"role": "user", "content": user_content})

        # Prepare completion parameters
        # Always disable streaming for OpenRouter
        # MCP doesn't use streaming, and this avoids issues with O3 model access
        completion_params = {
            "model": resolved_model,
            "messages": messages,
            "stream": False,
        }

        # Use the effective temperature we calculated earlier
        supports_sampling = effective_temperature is not None

        if supports_sampling:
            completion_params["temperature"] = effective_temperature

        # Add max tokens if specified and model supports it
        # O3/O4 models that don't support temperature also don't support max_tokens
        if max_output_tokens and supports_sampling:
            completion_params["max_tokens"] = max_output_tokens

        # Add any additional OpenAI-specific parameters (streaming is unsupported for ModelResponse)
        if kwargs.get("stream"):
            raise ValueError("Streaming responses (stream=True) are not supported by PAL generate_content")
        for key, value in kwargs.items():
            if key in ["top_p", "frequency_penalty", "presence_penalty", "seed", "stop"]:
                # Reasoning models (those that don't support temperature) also don't support these parameters
                if not supports_sampling and key in ["top_p", "frequency_penalty", "presence_penalty"]:
                    continue  # Skip unsupported parameters for reasoning models
                completion_params[key] = value

        # Check if this model needs the Responses API endpoint
        # Prefer capability metadata; fall back to static map when capabilities unavailable
        use_responses_api = False
        if capabilities is not None:
            use_responses_api = getattr(capabilities, "use_openai_response_api", False)
        else:
            static_capabilities = self.get_all_model_capabilities().get(resolved_model)
            if static_capabilities is not None:
                use_responses_api = getattr(static_capabilities, "use_openai_response_api", False)

        if use_responses_api:
            # These models require the /v1/responses endpoint for stateful context
            # If it fails, we should not fall back to chat/completions
            return self._generate_with_responses_endpoint(
                model_name=resolved_model,
                messages=messages,
                temperature=temperature,
                max_output_tokens=max_output_tokens,
                capabilities=capabilities,
                **kwargs,
            )

        # Resolve GPT / OpenAI-compatible reasoning_effort for Chat Completions
        payload_effort, telemetry_effort = self._resolve_reasoning_effort(
            resolved_model=resolved_model,
            capabilities=capabilities,
            thinking_mode=kwargs.get("thinking_mode"),
            thinking_mode_explicit=bool(kwargs.get("thinking_mode_explicit", False)),
            for_responses_api=False,
        )
        if payload_effort:
            completion_params["reasoning_effort"] = payload_effort

        # Internal SSE stream aggregation prevents Cloudflare / proxy 524 idle timeouts on high/xhigh reasoning
        env_stream = str(get_env("PAL_OPENAI_INTERNAL_STREAMING", "true") or "true").strip().lower()
        model_supports_stream = bool(getattr(capabilities, "supports_streaming", True)) if capabilities else True
        use_internal_stream = env_stream not in {"0", "false", "no", "off"} and model_supports_stream
        include_stream_usage = True

        # Retry logic with progressive delays
        max_retries = 4  # Total of 4 attempts
        retry_delays = [1, 3, 5, 8]  # Progressive delays: 1s, 3s, 5s, 8s
        attempt_counter = {"value": 0}

        def _attempt() -> ModelResponse:
            nonlocal payload_effort, telemetry_effort, use_internal_stream, include_stream_usage
            attempt_counter["value"] += 1

            def _build_params() -> dict:
                p = dict(completion_params)
                if payload_effort:
                    p["reasoning_effort"] = payload_effort
                else:
                    p.pop("reasoning_effort", None)
                if use_internal_stream:
                    p["stream"] = True
                    if include_stream_usage:
                        p["stream_options"] = {"include_usage": True}
                    else:
                        p.pop("stream_options", None)
                else:
                    p["stream"] = False
                    p.pop("stream_options", None)
                return p

            def _invoke_with_400_adaptation():
                nonlocal payload_effort, telemetry_effort, use_internal_stream, include_stream_usage
                for _ in range(4):
                    req_params = _build_params()
                    try:
                        return self.client.chat.completions.create(**req_params)
                    except Exception as exc:
                        if use_internal_stream and include_stream_usage and self._is_stream_options_400(exc):
                            logging.warning(
                                "Endpoint rejected stream_options for %s; retrying SSE stream without stream_options",
                                resolved_model,
                            )
                            include_stream_usage = False
                            continue
                        if use_internal_stream and self._is_stream_400(exc):
                            logging.warning(
                                "Endpoint rejected stream=True for %s; falling back to non-streaming",
                                resolved_model,
                            )
                            use_internal_stream = False
                            include_stream_usage = False
                            continue
                        if payload_effort and self._is_reasoning_effort_400(exc):
                            downgraded = self._fallback_effort_on_400(payload_effort)
                            if downgraded and downgraded != payload_effort:
                                logging.warning(
                                    "Endpoint rejected reasoning_effort='%s' for %s; retrying with '%s'",
                                    payload_effort,
                                    resolved_model,
                                    downgraded,
                                )
                                payload_effort = downgraded
                                telemetry_effort = downgraded
                                continue
                            logging.warning(
                                "Endpoint rejected reasoning_effort='%s' for %s; retrying without reasoning_effort",
                                payload_effort,
                                resolved_model,
                            )
                            payload_effort = None
                            telemetry_effort = None
                            continue
                        raise
                return self.client.chat.completions.create(**_build_params())

            attempt_started = time.perf_counter()
            response = _invoke_with_400_adaptation()
            retry_count = max(0, attempt_counter["value"] - 1)

            # Assemble SSE stream when streaming; tolerate gateways that ignore stream=True and return ChatCompletion
            if use_internal_stream and hasattr(response, "__iter__") and not hasattr(response, "choices"):
                content, finish_reason, resp_model, resp_id, resp_created, usage, stream_stats = (
                    self._consume_chat_stream(response, resolved_model, request_started=attempt_started)
                )
                return ModelResponse(
                    content=content,
                    usage=usage,
                    model_name=resolved_model,
                    friendly_name=self.FRIENDLY_NAME,
                    provider=self.get_provider_type(),
                    metadata={
                        "finish_reason": finish_reason,
                        "model": resp_model,
                        "id": resp_id,
                        "created": resp_created,
                        "reasoning_effort": telemetry_effort,
                        "thinking_mode": kwargs.get("thinking_mode"),
                        "internal_stream": True,
                        "ttft_ms": stream_stats["ttft_ms"],
                        "reasoning_chars": stream_stats["reasoning_chars"],
                        "retry_count": retry_count,
                    },
                )

            choices = getattr(response, "choices", None)
            if not choices:
                raise ValueError(f"Provider returned empty choices for model '{resolved_model}'")
            first_choice = choices[0]
            message = getattr(first_choice, "message", None)
            content = getattr(message, "content", None) if message is not None else None
            reasoning_chars = self._extract_reasoning_text_length(message)
            usage = self._extract_usage(response)

            return ModelResponse(
                content=content or "",
                usage=usage,
                model_name=resolved_model,
                friendly_name=self.FRIENDLY_NAME,
                provider=self.get_provider_type(),
                metadata={
                    "finish_reason": getattr(first_choice, "finish_reason", None),
                    "model": getattr(response, "model", resolved_model),
                    "id": getattr(response, "id", None),
                    "created": getattr(response, "created", 0),
                    "reasoning_effort": telemetry_effort,
                    "thinking_mode": kwargs.get("thinking_mode"),
                    "internal_stream": False,
                    "ttft_ms": None,
                    "reasoning_chars": reasoning_chars,
                    "retry_count": retry_count,
                },
            )

        try:
            return self._run_with_retries(
                operation=_attempt,
                max_attempts=max_retries,
                delays=retry_delays,
                log_prefix=f"{self.FRIENDLY_NAME} API ({resolved_model})",
            )
        except Exception as exc:
            attempts = max(attempt_counter["value"], 1)
            error_msg = (
                f"{self.FRIENDLY_NAME} API error for model {resolved_model} after {attempts} attempt"
                f"{'s' if attempts > 1 else ''}: {exc}"
            )
            logging.error(error_msg)
            err = RuntimeError(error_msg)
            err._pal_retry_count = max(0, attempts - 1)
            err._pal_internal_stream = bool(use_internal_stream)
            raise err from exc

    def validate_parameters(self, model_name: str, temperature: float, **kwargs) -> None:
        """Validate model parameters.

        For proxy providers, this may use generic capabilities.

        Args:
            model_name: Canonical model name or its alias
            temperature: Temperature to validate
            **kwargs: Additional parameters to validate
        """
        try:
            capabilities = self.get_capabilities(model_name)

            # Check if we're using generic capabilities
            if hasattr(capabilities, "_is_generic"):
                logging.debug(
                    f"Using generic parameter validation for {model_name}. Actual model constraints may differ."
                )

            # Validate temperature using parent class method
            super().validate_parameters(model_name, temperature, **kwargs)

        except Exception as e:
            # For proxy providers, we might not have accurate capabilities
            # Log warning but don't fail
            logging.warning(f"Parameter validation limited for {model_name}: {e}")

    def _extract_usage(self, response) -> dict[str, int]:
        """Extract token usage safely from OpenAI Chat Completions or Responses API objects."""
        usage: dict[str, int] = {}

        def _safe_int(val):
            if val is None or isinstance(val, bool):
                return None
            try:
                num = int(val)
                return num if num >= 0 else None
            except (TypeError, ValueError):
                return None

        if hasattr(response, "usage") and response.usage:
            u = response.usage
            in_tok = _safe_int(getattr(u, "prompt_tokens", None))
            if in_tok is None:
                in_tok = _safe_int(getattr(u, "input_tokens", None))
            out_tok = _safe_int(getattr(u, "completion_tokens", None))
            if out_tok is None:
                out_tok = _safe_int(getattr(u, "output_tokens", None))
            tot_tok = _safe_int(getattr(u, "total_tokens", None))

            if in_tok is not None:
                usage["input_tokens"] = in_tok
            if out_tok is not None:
                usage["output_tokens"] = out_tok
            if tot_tok is not None:
                usage["total_tokens"] = tot_tok
            elif in_tok is not None or out_tok is not None:
                usage["total_tokens"] = (in_tok or 0) + (out_tok or 0)

            prompt_details = getattr(u, "prompt_tokens_details", None) or getattr(u, "input_tokens_details", None)
            if prompt_details is not None:
                cached = _safe_int(getattr(prompt_details, "cached_tokens", None))
                if cached is not None and cached > 0:
                    usage["cached_tokens"] = cached
            comp_details = getattr(u, "completion_tokens_details", None) or getattr(u, "output_tokens_details", None)
            if comp_details is not None:
                reasoning = _safe_int(getattr(comp_details, "reasoning_tokens", None))
                if reasoning is not None and reasoning > 0:
                    usage["reasoning_tokens"] = reasoning

        return usage

    def count_tokens(self, text: str, model_name: str) -> int:
        """Count tokens using OpenAI-compatible tokenizer tables when available."""

        resolved_model = self._resolve_model_name(model_name)

        try:
            import tiktoken

            try:
                encoding = tiktoken.encoding_for_model(resolved_model)
            except KeyError:
                encoding = tiktoken.get_encoding("cl100k_base")

            return len(encoding.encode(text))

        except (ImportError, Exception) as exc:
            logging.debug("tiktoken unavailable for %s: %s", resolved_model, exc)

        return super().count_tokens(text, model_name)

    def _is_error_retryable(self, error: Exception) -> bool:
        """Determine if an error should be retried based on structured error codes.

        Uses OpenAI API error structure instead of text pattern matching for reliability.

        Args:
            error: Exception from OpenAI API call

        Returns:
            True if error should be retried, False otherwise
        """
        error_str = str(error).lower()

        # Check for 429 errors first - these need special handling
        if "429" in error_str:
            # Try to extract structured error information
            error_type = None
            error_code = None

            # Parse structured error from OpenAI API response
            # Format: "Error code: 429 - {'error': {'type': 'tokens', 'code': 'rate_limit_exceeded', ...}}"
            try:
                import ast
                import json
                import re

                # Extract JSON part from error string using regex
                # Look for pattern: {...} (from first { to last })
                json_match = re.search(r"\{.*\}", str(error))
                if json_match:
                    json_like_str = json_match.group(0)

                    # First try: parse as Python literal (handles single quotes safely)
                    try:
                        error_data = ast.literal_eval(json_like_str)
                    except (ValueError, SyntaxError):
                        # Fallback: try JSON parsing with simple quote replacement
                        # (for cases where it's already valid JSON or simple replacements work)
                        json_str = json_like_str.replace("'", '"')
                        error_data = json.loads(json_str)

                    if "error" in error_data:
                        error_info = error_data["error"]
                        error_type = error_info.get("type")
                        error_code = error_info.get("code")

            except (json.JSONDecodeError, ValueError, SyntaxError, AttributeError):
                # Fall back to checking hasattr for OpenAI SDK exception objects
                if hasattr(error, "response") and hasattr(error.response, "json"):
                    try:
                        response_data = error.response.json()
                        if "error" in response_data:
                            error_info = response_data["error"]
                            error_type = error_info.get("type")
                            error_code = error_info.get("code")
                    except Exception:
                        pass

            # Determine if 429 is retryable based on structured error codes
            if error_type == "tokens":
                # Token-related 429s are typically non-retryable (request too large)
                logging.debug(f"Non-retryable 429: token-related error (type={error_type}, code={error_code})")
                return False
            elif error_code in ["invalid_request_error", "context_length_exceeded"]:
                # These are permanent failures
                logging.debug(f"Non-retryable 429: permanent failure (type={error_type}, code={error_code})")
                return False
            else:
                # Other 429s (like requests per minute) are retryable
                logging.debug(f"Retryable 429: rate limiting (type={error_type}, code={error_code})")
                return True

        # For non-429 errors, check if they're retryable
        retryable_indicators = [
            "timeout",
            "connection",
            "network",
            "temporary",
            "temporarily",
            "unavailable",
            "overloaded",
            "retry",
            "408",  # Request timeout
            "500",  # Internal server error
            "502",  # Bad gateway
            "503",  # Service unavailable
            "504",  # Gateway timeout
            "524",  # Cloudflare origin timeout
            "ssl",  # SSL errors
            "handshake",  # Handshake failures
        ]

        return any(indicator in error_str for indicator in retryable_indicators)

    def _process_image(self, image_path: str) -> Optional[dict]:
        """Process an image for OpenAI-compatible API."""
        try:
            if image_path.startswith("data:"):
                # Validate the data URL
                validate_image(image_path)
                # Handle data URL: data:image/png;base64,iVBORw0...
                return {"type": "image_url", "image_url": {"url": image_path}}
            else:
                # Use base class validation
                image_bytes, mime_type = validate_image(image_path)

                # Read and encode the image
                import base64

                image_data = base64.b64encode(image_bytes).decode()
                logging.debug(f"Processing image '{image_path}' as MIME type '{mime_type}'")

                # Create data URL for OpenAI API
                data_url = f"data:{mime_type};base64,{image_data}"

                return {"type": "image_url", "image_url": {"url": data_url}}

        except ValueError as e:
            logging.warning(str(e))
            return None
        except Exception as e:
            logging.error(f"Error processing image {image_path}: {e}")
            return None
