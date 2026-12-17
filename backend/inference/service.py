"""
Inference orchestration service.
Bridges authenticated customer requests to the existing NVIDIA Nemotron provider
and persists execution telemetry to Supabase (`inference_requests`).
"""

import logging
import math
import os
import re
import threading
import time
import uuid
from typing import Any, Callable, Dict, FrozenSet, Optional, Tuple

import httpx
from fastapi import HTTPException, status
from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AuthenticationError,
    RateLimitError,
)

from inference.schemas import InferenceRequest, InferenceResponse, UsageInfo
from inference.supabase_notifications import (
    emit_llm_high_latency_notification,
    emit_llm_inference_completed_notification,
    emit_llm_inference_failed_notification,
    emit_llm_inference_timeout_notification,
    emit_llm_model_unavailable_notification,
    emit_llm_provider_unavailable_notification,
    emit_llm_rate_limit_notification,
)
from inference.supabase_telemetry import (
    SupabaseTelemetryConflictError,
    SupabaseTelemetryRepository,
    calculate_inference_cost,
    get_telemetry_repository,
    sanitize_diagnostic_text,
)
from inference.wallet_billing import (
    _http_json,
    _wallet_billing_enabled,
    accrue_and_settle_llm_cost,
    estimate_max_llm_cost,
    is_paid_model,
    release_reservation_for_llm,
    reserve_for_llm_request,
    settle_for_llm_request,
    validate_client_request_id,
)
from providers.llm_router import price_usage, resolve_gateway_model
from providers.nvidia.nvidia_provider import NVIDIAProvider, configured_models

logger = logging.getLogger("inferxe.service")

DEFAULT_MODEL = "nvidia/nemotron-3.5-bolt-e4b"
DEFAULT_OLLAMA_MODEL = "qwen2.5:1.5b"
_INTEGER_TOKEN_RE = re.compile(r"^[0-9]+$")


def nvidia_key_configured() -> bool:
    key = (os.getenv("NVIDIA_API_KEY") or "").strip()
    return bool(key) and "your-key-here" not in key


def inference_ollama_enabled() -> bool:
    """Local Ollama inference mode when opted in and no NVIDIA API key is configured."""
    flag = (os.getenv("INFERENCE_OLLAMA_ENABLED") or "").strip().lower() in ("1", "true", "yes", "on")
    return flag and not nvidia_key_configured()


def inference_configured_models() -> Tuple[str, FrozenSet[str]]:
    """Return (default_model, allowed_models) for the active inference backend."""
    if inference_ollama_enabled():
        default = (os.getenv("INFERENCE_OLLAMA_MODEL") or DEFAULT_OLLAMA_MODEL).strip()
        extra = {m.strip() for m in (os.getenv("INFERENCE_OLLAMA_ALLOWED_MODELS") or "").split(",") if m.strip()}
        return default, frozenset({default} | extra)
    return configured_models()


def demo_inference_enabled() -> bool:
    """Simulated inference is used only when INFERENCE_DEMO_MODE is on AND no real or Ollama provider is active."""
    flag = (os.getenv("INFERENCE_DEMO_MODE") or "").strip().lower() in ("1", "true", "yes", "on")
    return flag and not nvidia_key_configured() and not inference_ollama_enabled()


class OllamaInferenceProvider:
    """Local Ollama provider implementing the same .generate() contract as NVIDIAProvider."""

    def __init__(self):
        self.model = (os.getenv("INFERENCE_OLLAMA_MODEL") or DEFAULT_OLLAMA_MODEL).strip()
        self.base_url = (os.getenv("OLLAMA_BASE_URL") or "http://127.0.0.1:11434").strip().rstrip("/")
        try:
            timeout_s = max(5.0, float(os.getenv("INFERENCE_OLLAMA_TIMEOUT_SECONDS") or "60"))
        except ValueError:
            timeout_s = 60.0
        self.client = httpx.Client(timeout=httpx.Timeout(timeout_s, connect=5.0))

    def generate(
        self,
        prompt: str,
        max_tokens: int = 300,
        temperature: float = 0.2,
        model: Optional[str] = None,
    ) -> dict:
        target_model = (model or self.model).strip()
        resp = self.client.post(
            f"{self.base_url}/api/chat",
            json={
                "model": target_model,
                "messages": [{"role": "user", "content": prompt}],
                "stream": False,
                "keep_alive": "15m",
                "options": {
                    "num_predict": max_tokens,
                    "temperature": temperature,
                },
            },
        )
        resp.raise_for_status()
        data = resp.json()
        msg = data.get("message") or {}
        content = str(msg.get("content") or "").strip()
        if not content:
            raise ValueError("Ollama returned an empty response")
        return {
            "provider": "ollama",
            "model": str(data.get("model") or target_model).strip(),
            "content": content,
            "usage": {
                "prompt_tokens": max(0, int(data.get("prompt_eval_count") or 0)),
                "completion_tokens": max(0, int(data.get("eval_count") or 0)),
            },
        }


class DemoProvider:
    """Stand-in for NVIDIAProvider that returns a canned reply; no model is called."""

    def __init__(self):
        self.model = configured_models()[0]

    def generate(self, prompt: str, max_tokens: int = 300, temperature: float = 0.2, model: Optional[str] = None) -> dict:
        reply = (
            "[Demo mode] This is a simulated response. No model was called because the server has no "
            f"NVIDIA_API_KEY. Your prompt was {len(prompt)} characters long."
        )
        words = reply.split()
        reply = " ".join(words[: max(1, max_tokens)])
        # shortcut: ~4 chars per token estimate, replace when a real provider is configured
        return {
            "provider": "demo",
            "model": model or self.model,
            "content": reply,
            "usage": {"prompt_tokens": max(1, len(prompt) // 4), "completion_tokens": len(reply.split())},
        }


class _MalformedProviderResponseError(Exception):
    """Raised when an upstream inference provider returns a malformed response payload."""


class InferenceService:
    """Service orchestrating prompt inference through NVIDIA and logging usage to Supabase."""

    def __init__(
        self,
        provider: Optional[Any] = None,
        telemetry_repo: Optional[SupabaseTelemetryRepository] = None,
    ):
        # Lazy initialization or injected dependencies for testing
        self._provider = provider
        self._telemetry_repo = telemetry_repo
        self._init_lock = threading.Lock()

    @property
    def provider(self) -> Any:
        if self._provider is None:
            with self._init_lock:
                if self._provider is None:
                    if nvidia_key_configured():
                        self._provider = NVIDIAProvider()
                    elif inference_ollama_enabled():
                        self._provider = OllamaInferenceProvider()
                    elif demo_inference_enabled():
                        self._provider = DemoProvider()
                    else:
                        self._provider = NVIDIAProvider()
        return self._provider

    @property
    def telemetry_repository(self) -> SupabaseTelemetryRepository:
        if self._telemetry_repo is None:
            with self._init_lock:
                if self._telemetry_repo is None:
                    self._telemetry_repo = get_telemetry_repository()
        return self._telemetry_repo

    @staticmethod
    def _validate_request_before_inference(
        request: InferenceRequest,
    ) -> Tuple[str, int, float]:
        """Validate request fields prior to attempting provider inference."""
        if request is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Inference request payload is required.",
            )

        raw_prompt = getattr(request, "prompt", None)
        if not isinstance(raw_prompt, str) or not raw_prompt.strip():
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Prompt cannot be empty or solely whitespace.",
            )

        raw_model = getattr(request, "model", None)
        if raw_model is not None and not isinstance(raw_model, str):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Model identifier must be a string.",
            )

        raw_max_tokens = getattr(request, "max_tokens", None)
        if raw_max_tokens is None:
            max_tokens = 300
        else:
            if (
                isinstance(raw_max_tokens, bool)
                or not isinstance(raw_max_tokens, int)
                or raw_max_tokens < 1
                or raw_max_tokens > 4096
            ):
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="max_tokens must be an integer between 1 and 4096.",
                )
            max_tokens = raw_max_tokens

        raw_temperature = getattr(request, "temperature", None)
        if raw_temperature is None:
            temperature = 0.2
        else:
            if (
                isinstance(raw_temperature, bool)
                or not isinstance(raw_temperature, (int, float))
                or not math.isfinite(float(raw_temperature))
            ):
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="temperature must be a finite number between 0.0 and 2.0.",
                )
            temperature = float(raw_temperature)
            if temperature < 0.0 or temperature > 2.0:
                raise HTTPException(
                    status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                    detail="temperature must be a finite number between 0.0 and 2.0.",
                )

        return raw_prompt.strip(), max_tokens, temperature

    def _resolve_model_name(
        self,
        request: Optional[InferenceRequest],
        provider: Optional[Any] = None,
    ) -> str:
        """Resolve telemetry/error model name preferring actual provider model over requested model."""
        raw_provider_model = (
            getattr(provider, "model", None) if provider is not None else None
        )
        provider_model = (
            raw_provider_model.strip()
            if isinstance(raw_provider_model, str) and raw_provider_model.strip()
            else None
        )
        raw_request_model = (
            getattr(request, "model", None) if request is not None else None
        )
        request_model = (
            raw_request_model.strip()
            if isinstance(raw_request_model, str) and raw_request_model.strip()
            else None
        )
        return provider_model or request_model or DEFAULT_MODEL

    @staticmethod
    def _normalize_token_count(value: Any, *, field_name: str) -> int:
        """Strictly normalize non-negative integer token counts while rejecting booleans and invalid types."""
        if isinstance(value, bool):
            raise _MalformedProviderResponseError(
                f"Provider usage field '{field_name}' must be an integer, got bool."
            )
        if isinstance(value, int):
            if value < 0:
                raise _MalformedProviderResponseError(
                    f"Provider usage field '{field_name}' cannot be negative."
                )
            return value
        if isinstance(value, str):
            stripped = value.strip()
            if not stripped or not _INTEGER_TOKEN_RE.fullmatch(stripped):
                raise _MalformedProviderResponseError(
                    f"Provider usage field '{field_name}' contains non-numeric value."
                )
            return int(stripped)
        raise _MalformedProviderResponseError(
            f"Provider usage field '{field_name}' has invalid type '{type(value).__name__}'."
        )

    @classmethod
    def _parse_provider_result(
        cls,
        result: Any,
        *,
        resolved_model: str,
    ) -> Tuple[str, str, str, int, int, int]:
        """Validate and extract normalized fields from the upstream provider response payload."""
        if not isinstance(result, dict):
            raise _MalformedProviderResponseError(
                f"Provider returned non-dictionary response '{type(result).__name__}'."
            )

        try:
            usage_data = result.get("usage")
            if not isinstance(usage_data, dict):
                raise _MalformedProviderResponseError(
                    f"Provider returned non-dictionary usage payload '{type(usage_data).__name__}'."
                )

            if "prompt_tokens" not in usage_data or usage_data.get("prompt_tokens") is None:
                raise _MalformedProviderResponseError("Provider usage is missing 'prompt_tokens'.")
            if "completion_tokens" not in usage_data or usage_data.get("completion_tokens") is None:
                raise _MalformedProviderResponseError("Provider usage is missing 'completion_tokens'.")

            prompt_tokens = cls._normalize_token_count(
                usage_data.get("prompt_tokens"),
                field_name="prompt_tokens",
            )
            completion_tokens = cls._normalize_token_count(
                usage_data.get("completion_tokens"),
                field_name="completion_tokens",
            )

            raw_total_tokens = usage_data.get("total_tokens")
            if raw_total_tokens is not None:
                total_tokens = cls._normalize_token_count(
                    raw_total_tokens,
                    field_name="total_tokens",
                )
            else:
                total_tokens = prompt_tokens + completion_tokens

            raw_provider = result.get("provider")
            if raw_provider is None:
                provider_name = "nvidia"
            elif isinstance(raw_provider, str) and raw_provider.strip():
                provider_name = raw_provider.strip()
            else:
                raise _MalformedProviderResponseError("Provider response contains invalid 'provider'.")

            raw_model = result.get("model")
            if raw_model is None:
                model_name = resolved_model
            elif isinstance(raw_model, str):
                model_name = raw_model.strip() or resolved_model
            else:
                raise _MalformedProviderResponseError("Provider response contains invalid 'model'.")

            raw_content = result.get("content")
            if raw_content is None:
                response_text = ""
            elif isinstance(raw_content, str):
                response_text = raw_content
            else:
                raise _MalformedProviderResponseError(
                    f"Provider response 'content' must be a string, got '{type(raw_content).__name__}'."
                )

            return (
                provider_name,
                model_name,
                response_text,
                prompt_tokens,
                completion_tokens,
                total_tokens,
            )
        except _MalformedProviderResponseError:
            raise
        except (TypeError, ValueError, KeyError, AttributeError) as parse_err:
            raise _MalformedProviderResponseError(
                f"Malformed provider response payload ({type(parse_err).__name__})."
            ) from parse_err

    def execute_inference(
        self,
        request: InferenceRequest,
        api_key: Any,
        telemetry_repo: Optional[SupabaseTelemetryRepository] = None,
        *,
        is_playground: bool = False,
        bill: Optional[Any] = None,
        client_request_id: Optional[str] = None,
        wallet_transport: Optional[Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]]] = None,
    ) -> InferenceResponse:
        """
        Execute model inference, orchestrate pre-flight wallet reservation and settlement
        for paid models, measure latency, and persist telemetry in Supabase.
        """
        resolved_client_request_id = validate_client_request_id(
            body_id=getattr(request, "client_request_id", None),
            header_id=client_request_id,
        )
        validated_prompt, max_tokens, temperature = self._validate_request_before_inference(
            request
        )

        user_id = str(getattr(api_key, "user_id", "") or "").strip()
        start_time = time.perf_counter()
        request_id = uuid.uuid4()
        request_id_str = str(request_id)
        request_group_id = uuid.uuid4()
        telemetry_recorded = False
        pending_created = False
        inference_attempted = False
        fallback_model = self._resolve_model_name(request, provider=self._provider)

        requested_model = (getattr(request, "model", None) or "").strip()
        default_model, allowed_models = inference_configured_models()
        active_provider_name = (
            "ollama"
            if inference_ollama_enabled()
            else ("demo" if demo_inference_enabled() else "nvidia")
        )
        gateway = resolve_gateway_model(requested_model) if requested_model else None
        if gateway is not None:
            gateway_adapter, gateway_upstream_model = gateway
            active_provider_name = gateway_adapter.provider_id
            if not gateway_adapter.is_available():
                emit_llm_provider_unavailable_notification(
                    user_id=user_id,
                    provider=active_provider_name,
                    model=requested_model,
                    reason="provider_unconfigured",
                )
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail=f"Provider '{active_provider_name}' is not enabled on this server.",
                )
        elif requested_model and requested_model not in allowed_models:
            emit_llm_model_unavailable_notification(
                user_id=user_id,
                model=requested_model,
                reason="unsupported_model",
            )
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Unsupported model '{requested_model[:100]}'. Supported models: {', '.join(sorted(allowed_models))}"
                " (other providers: GET /api/v1/inference/models).",
            )
        model_override = requested_model if requested_model and requested_model != default_model else None

        try:
            provider = None if gateway is not None else self.provider
        except ValueError as e:
            logger.error("Inference provider is not configured: %s", sanitize_diagnostic_text(e))
            emit_llm_provider_unavailable_notification(
                user_id=user_id,
                provider=active_provider_name,
                model=requested_model or default_model,
                reason="provider_unconfigured",
            )
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Inference provider is not configured on this server.",
            )

        repo = telemetry_repo or self.telemetry_repository
        target_model = model_override or self._resolve_model_name(request, provider=provider)
        fallback_model = target_model

        if bill is not None:
            # Wallet billing: hold the most this request can cost before the provider is called (BillingError -> 402).
            from inference import wallet_billing  # lazy: keeps the service importable without the billing module

            bill.reserve(wallet_billing.max_cost(
                price_usage, [requested_model or default_model],
                wallet_billing.max_prompt_tokens([{"content": validated_prompt}]), max_tokens,
            ))

        if resolved_client_request_id and user_id:
            try:
                existing_row = repo.get_by_client_request(
                    user_id=user_id,
                    client_request_id=resolved_client_request_id,
                    attempt_no=1,
                )
            except Exception as lookup_exc:
                logger.warning("Client request lookup skipped (%s).", type(lookup_exc).__name__)
                existing_row = None
            if existing_row is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Duplicate client_request_id: request already exists.",
                )

        billing_transport = wallet_transport or _http_json
        reservation_id: Optional[uuid.UUID] = None
        reservation_created_by_us = False
        keep_or_settled = False
        release_reason = "inference_aborted"

        if bill is None and _wallet_billing_enabled() and user_id and is_paid_model(target_model):
            est = estimate_max_llm_cost(
                model_id=target_model,
                prompt_or_messages=validated_prompt,
                max_tokens=max_tokens,
            )
            if est["is_paid"]:
                reservation = reserve_for_llm_request(
                    user_id=user_id,
                    request_group_id=str(request_group_id),
                    model_id=target_model,
                    amount_inr=est["reserve_amount_inr"],
                    client_request_id=resolved_client_request_id,
                    metadata={"route_type": "inference", "attempt_no": 1},
                    transport=billing_transport,
                )
                reservation_id = uuid.UUID(reservation["reservation_id"])
                reservation_created_by_us = bool(reservation.get("created", True))
                pending_created = self._create_pending_telemetry(
                    request_id=request_id,
                    telemetry_repo=repo,
                    api_key=api_key,
                    provider_name=active_provider_name,
                    model=target_model,
                    requested_model=requested_model or target_model,
                    request_group_id=request_group_id,
                    attempt_no=1,
                    route="direct",
                    client_request_id=resolved_client_request_id,
                    reservation_id=reservation_id,
                )
                if pending_created == "conflict":
                    if reservation_created_by_us:
                        release_reservation_for_llm(
                            user_id=user_id,
                            reservation_id=str(reservation_id),
                            reason="duplicate_client_request",
                            transport=billing_transport,
                        )
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Duplicate client_request_id: request already exists.",
                    )

        managed_billing = (reservation_id is not None) or (bill is not None)

        def _record_failure_telemetry(err_msg: str) -> None:
            nonlocal telemetry_recorded
            if telemetry_recorded:
                return
            telemetry_recorded = True
            elapsed = max(0, int((time.perf_counter() - start_time) * 1000))
            if pending_created is True and user_id:
                self._update_pending_telemetry(
                    telemetry_repo=repo,
                    request_id=request_id,
                    user_id=user_id,
                    model=fallback_model,
                    provider_name=active_provider_name,
                    status="failed",
                    prompt_tokens=0,
                    completion_tokens=0,
                    latency_ms=elapsed,
                    error_message=err_msg,
                )
            else:
                self._record_telemetry(
                    request_id=request_id,
                    telemetry_repo=repo,
                    api_key=api_key,
                    provider_name=active_provider_name,
                    model=fallback_model,
                    status="failed",
                    prompt_tokens=0,
                    completion_tokens=0,
                    latency_ms=elapsed,
                    error_message=err_msg,
                    requested_model=requested_model or target_model,
                    request_group_id=request_group_id,
                    attempt_no=1,
                    route="direct",
                    client_request_id=resolved_client_request_id,
                    reservation_id=reservation_id,
                    managed_billing=managed_billing,
                )

        try:
            inference_attempted = True
            if gateway is not None:
                result = gateway_adapter.chat_complete(
                    messages=[{"role": "user", "content": validated_prompt}],
                    max_tokens=max_tokens,
                    temperature=temperature,
                    model=gateway_upstream_model,
                )
                if isinstance(result, dict):
                    result["model"] = requested_model
            else:
                result = provider.generate(
                    prompt=validated_prompt,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    **({"model": model_override} if model_override else {}),
                )

            (
                provider_name,
                model_name,
                response_text,
                prompt_tokens,
                completion_tokens,
                total_tokens,
            ) = self._parse_provider_result(
                result,
                resolved_model=fallback_model,
            )
            # Provider output received: never release the reservation in the try-finally cleanup below.
            keep_or_settled = True
        except _MalformedProviderResponseError as e:
            logger.error(
                "NVIDIA provider returned malformed response (%s): %s",
                type(e).__name__,
                sanitize_diagnostic_text(e),
            )
            release_reason = "provider_malformed_response"
            if inference_attempted:
                _record_failure_telemetry("Upstream provider returned a malformed response.")
            emit_llm_inference_failed_notification(
                user_id=user_id,
                request_id=request_id_str,
                model=fallback_model,
                provider=active_provider_name,
                error_reason="malformed_provider_response",
            )
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Upstream inference provider returned a malformed response.",
            )
        except RateLimitError as e:
            logger.warning(
                "NVIDIA upstream rate limit reached (%s): %s",
                type(e).__name__,
                sanitize_diagnostic_text(e),
            )
            release_reason = "provider_rate_limited"
            _record_failure_telemetry("Upstream rate limit exceeded.")
            emit_llm_rate_limit_notification(
                user_id=user_id,
                model=fallback_model,
                source="upstream_provider",
                provider=active_provider_name,
            )
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Upstream model rate limit reached. Please try again shortly.",
            )
        except (APITimeoutError, httpx.TimeoutException, TimeoutError) as e:
            timeout_ms = max(0, int((time.perf_counter() - start_time) * 1000))
            logger.error(
                "Upstream inference timeout (%s): %s",
                type(e).__name__,
                sanitize_diagnostic_text(e),
            )
            release_reason = "provider_timeout"
            _record_failure_telemetry("Upstream request timed out.")
            emit_llm_inference_timeout_notification(
                user_id=user_id,
                request_id=request_id_str,
                model=fallback_model,
                provider=active_provider_name,
                latency_ms=timeout_ms,
            )
            raise HTTPException(
                status_code=status.HTTP_504_GATEWAY_TIMEOUT,
                detail="Upstream model inference request timed out.",
            )
        except AuthenticationError:
            logger.critical("NVIDIA provider upstream authentication failed. Verify server NVIDIA_API_KEY.")
            release_reason = "provider_auth_failed"
            _record_failure_telemetry("Upstream provider authentication failed.")
            emit_llm_provider_unavailable_notification(
                user_id=user_id,
                provider=active_provider_name,
                model=fallback_model,
                reason="provider_auth_failed",
            )
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Inference service provider authentication error.",
            )
        except (APIConnectionError, APIStatusError, httpx.RequestError, httpx.HTTPStatusError, ConnectionError, OSError) as e:
            logger.error(
                "Upstream provider communication error (%s): %s",
                type(e).__name__,
                sanitize_diagnostic_text(e),
            )
            release_reason = "provider_connection_error"
            _record_failure_telemetry("Upstream provider connection error.")
            emit_llm_provider_unavailable_notification(
                user_id=user_id,
                provider=active_provider_name,
                model=fallback_model,
                reason=type(e).__name__,
            )
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="Upstream inference provider is temporarily unavailable.",
            )
        except ValueError as e:
            safe_detail = sanitize_diagnostic_text(e) or "Invalid inference parameters."
            release_reason = "provider_value_error"
            if inference_attempted:
                logger.warning(
                    "NVIDIA provider raised ValueError during inference (%s): %s",
                    type(e).__name__,
                    safe_detail,
                )
                _record_failure_telemetry("Upstream provider rejected the inference request.")
                emit_llm_inference_failed_notification(
                    user_id=user_id,
                    request_id=request_id_str,
                    model=fallback_model,
                    provider=active_provider_name,
                    error_reason="upstream_rejected",
                )
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=safe_detail,
            )
        except HTTPException:
            raise
        except Exception as e:
            logger.error(
                "Unexpected error during inference processing (%s): %s",
                type(e).__name__,
                sanitize_diagnostic_text(e),
            )
            release_reason = "internal_execution_error"
            _record_failure_telemetry("Internal inference execution failure.")
            emit_llm_inference_failed_notification(
                user_id=user_id,
                request_id=request_id_str,
                model=fallback_model,
                provider=active_provider_name,
                error_reason="internal_error",
            )
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail="An internal error occurred during model inference.",
            )
        except BaseException:
            release_reason = "request_cancelled"
            _record_failure_telemetry("Inference request cancelled before completion.")
            raise
        finally:
            if reservation_id is not None and not keep_or_settled:
                release_reservation_for_llm(
                    user_id=user_id,
                    reservation_id=str(reservation_id),
                    reason=release_reason,
                    transport=billing_transport,
                )

        # Provider call succeeded: never release the reservation blindly from here onward.
        keep_or_settled = True
        latency_ms = max(0, int((time.perf_counter() - start_time) * 1000))
        billing = price_usage(model_name, prompt_tokens, completion_tokens)
        cost = calculate_inference_cost(
            model_name=model_name,
            input_tokens=prompt_tokens,
            output_tokens=completion_tokens,
            explicit_cost=billing["customer_cost"],
        )

        wallet_tx_id: Optional[str] = None
        if reservation_id is not None:
            try:
                settlement = settle_for_llm_request(
                    user_id=user_id,
                    reservation_id=str(reservation_id),
                    request_key=f"settle:{request_group_id}",
                    actual_cost_inr=float(cost),
                    description=f"LLM inference ({model_name}: {prompt_tokens}+{completion_tokens} tokens)",
                    transport=billing_transport,
                )
                wallet_tx_id = settlement.get("transaction_id")
            except HTTPException:
                # Fail closed: preserve reservation hold and persist usage telemetry without wallet_tx link.
                if not telemetry_recorded:
                    telemetry_recorded = True
                    if pending_created is True and user_id:
                        self._update_pending_telemetry(
                            telemetry_repo=repo,
                            request_id=request_id,
                            user_id=user_id,
                            model=model_name,
                            provider_name=provider_name,
                            status="success",
                            prompt_tokens=prompt_tokens,
                            completion_tokens=completion_tokens,
                            latency_ms=latency_ms,
                            error_message="Billing settlement failed; reservation retained.",
                            cost=cost,
                            input_cost=billing.get("input_cost"),
                            output_cost=billing.get("output_cost"),
                            currency=billing.get("currency", "INR"),
                            usd_inr_rate=billing.get("usd_inr_rate"),
                        )
                    else:
                        self._record_telemetry(
                            request_id=request_id,
                            telemetry_repo=repo,
                            api_key=api_key,
                            provider_name=provider_name,
                            model=model_name,
                            status="success",
                            prompt_tokens=prompt_tokens,
                            completion_tokens=completion_tokens,
                            latency_ms=latency_ms,
                            error_message="Billing settlement failed; reservation retained.",
                            requested_model=requested_model or model_name,
                            request_group_id=request_group_id,
                            attempt_no=1,
                            route="direct",
                            client_request_id=resolved_client_request_id,
                            reservation_id=reservation_id,
                            managed_billing=True,
                        )
                raise

        links: Dict[str, Any] = {}
        if bill is not None:
            links = {
                "client_request_id": bill.client_request_id,
                "reservation_id": bill.reservation_id,
                "wallet_transaction_id": bill.finish(
                    price_usage(model_name, prompt_tokens, completion_tokens)["customer_cost"],
                    description=f"LLM inference {model_name}"[:200],
                ),
            }

        if not telemetry_recorded:
            telemetry_recorded = True
            if bill is not None:
                self._record_telemetry(
                    request_id=request_id,
                    telemetry_repo=repo,
                    api_key=api_key,
                    provider_name=provider_name,
                    model=model_name,
                    status="success",
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    latency_ms=latency_ms,
                    error_message=None,
                    managed_billing=True,
                    **links,
                )
            elif pending_created is True and user_id:
                self._update_pending_telemetry(
                    telemetry_repo=repo,
                    request_id=request_id,
                    user_id=user_id,
                    model=model_name,
                    provider_name=provider_name,
                    status="success",
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    latency_ms=latency_ms,
                    error_message=None,
                    cost=cost,
                    input_cost=billing.get("input_cost"),
                    output_cost=billing.get("output_cost"),
                    currency=billing.get("currency", "INR"),
                    usd_inr_rate=billing.get("usd_inr_rate"),
                    wallet_transaction_id=wallet_tx_id,
                )
            else:
                self._record_telemetry(
                    request_id=request_id,
                    telemetry_repo=repo,
                    api_key=api_key,
                    provider_name=provider_name,
                    model=model_name,
                    status="success",
                    prompt_tokens=prompt_tokens,
                    completion_tokens=completion_tokens,
                    latency_ms=latency_ms,
                    error_message=None,
                    requested_model=requested_model or model_name,
                    request_group_id=request_group_id,
                    attempt_no=1,
                    route="direct",
                    client_request_id=resolved_client_request_id,
                    reservation_id=reservation_id,
                    wallet_transaction_id=wallet_tx_id,
                    managed_billing=managed_billing,
                )

        emit_llm_high_latency_notification(
            user_id=user_id,
            model=model_name,
            provider=provider_name,
            latency_ms=latency_ms,
        )
        if is_playground:
            emit_llm_inference_completed_notification(
                user_id=user_id,
                request_id=request_id_str,
                model=model_name,
                provider=provider_name,
                latency_ms=latency_ms,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                source="playground",
            )

        return InferenceResponse(
            success=True,
            provider=provider_name,
            model=model_name,
            response=response_text,
            usage=UsageInfo(
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                total_tokens=total_tokens,
            ),
            latency_ms=latency_ms,
            cost=billing["customer_cost"],
            reservation_id=str(reservation_id) if reservation_id is not None else None,
            wallet_transaction_id=str(wallet_tx_id) if wallet_tx_id is not None else None,
        )

    def _create_pending_telemetry(
        self,
        *,
        request_id: uuid.UUID,
        telemetry_repo: SupabaseTelemetryRepository,
        api_key: Optional[Any],
        provider_name: str,
        model: str,
        requested_model: Optional[str],
        request_group_id: uuid.UUID,
        attempt_no: int,
        route: Optional[str],
        client_request_id: Optional[str],
        reservation_id: uuid.UUID,
    ) -> Any:
        """Create initial `pending` telemetry row linked to `reservation_id`. Returns True, False, or 'conflict'."""
        user_id = getattr(api_key, "user_id", None) if api_key is not None else None
        if not user_id:
            return False
        try:
            telemetry_repo.record_inference_request(
                request_id=request_id,
                user_id=user_id,
                organization_id=getattr(api_key, "organization_id", None),
                api_key_id=getattr(api_key, "id", None),
                deployment_id=getattr(api_key, "deployment_id", None),
                model_name=model,
                provider_name=provider_name,
                input_tokens=0,
                output_tokens=0,
                latency_ms=None,
                status="pending",
                cost=0.0,
                requested_model=requested_model,
                request_group_id=request_group_id,
                attempt_no=attempt_no,
                route=route,
                currency="INR",
                client_request_id=client_request_id,
                reservation_id=reservation_id,
            )
            return True
        except SupabaseTelemetryConflictError:
            return "conflict"
        except Exception as exc:
            logger.error(
                "Failed to record pending telemetry in Supabase (%s): %s",
                type(exc).__name__,
                sanitize_diagnostic_text(exc),
            )
            return False

    def _update_pending_telemetry(
        self,
        *,
        telemetry_repo: SupabaseTelemetryRepository,
        request_id: uuid.UUID,
        user_id: str,
        model: str,
        provider_name: str,
        status: str,
        prompt_tokens: int,
        completion_tokens: int,
        latency_ms: int,
        error_message: Optional[str],
        cost: Optional[float] = None,
        input_cost: Optional[float] = None,
        output_cost: Optional[float] = None,
        currency: Optional[str] = "INR",
        usd_inr_rate: Optional[float] = None,
        wallet_transaction_id: Optional[Any] = None,
    ) -> None:
        """Finalize an existing `pending` telemetry row via PATCH without failing the caller."""
        try:
            telemetry_repo.update_inference_request(
                request_id=request_id,
                user_id=user_id,
                status=status,
                model_name=model,
                provider_name=provider_name,
                input_tokens=prompt_tokens,
                output_tokens=completion_tokens,
                latency_ms=latency_ms,
                error_message=error_message,
                cost=cost if cost is not None else 0.0,
                input_cost=input_cost,
                output_cost=output_cost,
                currency=currency,
                usd_inr_rate=usd_inr_rate,
                wallet_transaction_id=wallet_transaction_id,
            )
        except Exception as exc:
            logger.error(
                "Failed to finalize pending telemetry in Supabase (%s): %s",
                type(exc).__name__,
                sanitize_diagnostic_text(exc),
            )

    def _record_telemetry(
        self,
        *,
        request_id: Optional[uuid.UUID] = None,
        telemetry_repo: Optional[SupabaseTelemetryRepository] = None,
        api_key: Optional[Any],
        model: str,
        status: str,
        prompt_tokens: int,
        completion_tokens: int,
        latency_ms: int,
        provider_name: str = "nvidia",
        error_message: Optional[str] = None,
        requested_model: Optional[str] = None,
        request_group_id: Optional[Any] = None,
        attempt_no: Optional[int] = None,
        route: Optional[str] = None,
        client_request_id: Optional[str] = None,
        reservation_id: Optional[Any] = None,
        wallet_transaction_id: Optional[Any] = None,
        managed_billing: bool = False,
    ) -> None:
        """Persist inference request log safely in Supabase without leaking secrets or failing inference."""
        try:
            repo = telemetry_repo or self.telemetry_repository
            user_id = getattr(api_key, "user_id", None) if api_key is not None else None
            api_key_id = getattr(api_key, "id", None) if api_key is not None else None
            organization_id = getattr(api_key, "organization_id", None) if api_key is not None else None
            deployment_id = getattr(api_key, "deployment_id", None) if api_key is not None else None

            billing = price_usage(model, prompt_tokens, completion_tokens)
            # `cost` is the customer price (provider cost + Inferxe commission), INR; provider cost is logged.
            cost = calculate_inference_cost(
                model_name=model,
                input_tokens=prompt_tokens,
                output_tokens=completion_tokens,
                explicit_cost=billing["customer_cost"],
            )
            if billing["priced"]:
                logger.info(
                    "billing provider=%s model=%s tokens=%d+%d provider_cost_inr=%.8f commission_inr=%.8f customer_cost_inr=%.8f",
                    provider_name, model, prompt_tokens, completion_tokens,
                    billing["provider_cost"], billing["commission"], billing["customer_cost"],
                )

            effective_request_id = request_id or uuid.uuid4()
            repo.record_inference_request(
                request_id=effective_request_id,
                user_id=user_id,
                organization_id=organization_id,
                api_key_id=api_key_id,
                deployment_id=deployment_id,
                model_name=model,
                provider_name=provider_name,
                input_tokens=prompt_tokens,
                output_tokens=completion_tokens,
                latency_ms=latency_ms,
                status=status,
                error_message=error_message,
                cost=cost,
                requested_model=requested_model,
                request_group_id=request_group_id,
                attempt_no=attempt_no,
                route=route,
                input_cost=billing["input_cost"] if cost == billing["customer_cost"] else None,
                output_cost=billing["output_cost"] if cost == billing["customer_cost"] else None,
                currency=billing["currency"],
                usd_inr_rate=billing["usd_inr_rate"],
                # Wallet billing links (migration 030), sent only when billing set them.
                **{k: v for k, v in (("client_request_id", client_request_id), ("reservation_id", reservation_id),
                                      ("wallet_transaction_id", wallet_transaction_id)) if v is not None},
            )
            if status == "success" and user_id and cost and cost > 0 and not managed_billing:
                accrue_and_settle_llm_cost(
                    user_id=user_id,
                    request_id=str(effective_request_id),
                    model=model,
                    provider=provider_name,
                    cost_inr=float(cost),
                    input_tokens=prompt_tokens,
                    output_tokens=completion_tokens,
                )
        except Exception as e:
            logger.error(
                "Failed to record inference telemetry in Supabase (%s): %s",
                type(e).__name__,
                sanitize_diagnostic_text(e),
            )

