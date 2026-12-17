"""
OpenAI-compatible chat gateway: POST /api/v1/chat/completions and GET /api/v1/models (routes.py).

One request names a model four ways:
  "groq/openai/gpt-oss-20b"   that provider only (pinned)
  "openai/gpt-oss-20b"        any enabled provider serving the model, ordered by `route`, the rest as fallbacks
  "code"                      any enabled endpoint built for that capability (llm_router.TAGS), ordered by `route`
  "auto"                      any enabled model, ordered by `route`
A model name always wins over a tag. Free endpoints answer only when named, never through a tag or "auto".
NVIDIA's configured models (NVIDIA_MODEL / NVIDIA_ALLOWED_MODELS) are answered by NVIDIA alone.

Every attempt is recorded in inference_requests (a failed attempt as a failed row), so the provider stats below and the
customer's usage see fallbacks. Each request goes to at most MAX_ATTEMPTS endpoints.
"""

import json
import logging
import math
import statistics
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

import httpx
from fastapi import HTTPException
from openai import APIError, RateLimitError, APITimeoutError

from inference.service import nvidia_key_configured
from inference.supabase_telemetry import (
    SupabaseTelemetryConflictError,
    SupabaseTelemetryRepository,
    calculate_inference_cost,
    sanitize_diagnostic_text,
)
from inference.wallet_billing import (
    _http_json,
    _wallet_billing_enabled,
    estimate_max_llm_cost,
    release_reservation_for_llm,
    reserve_for_llm_request,
    settle_for_llm_request,
    validate_client_request_id,
)
from providers.llm_router import (
    AUTO_MODEL,
    GATEWAY_PROVIDERS,
    OpenAICompatibleChatAdapter,
    canonical_model,
    customer_price_per_1m,
    gateway_catalog,
    model_tags,
    price_usage,
    resolve_gateway_model,
    route_candidates,
)
from providers.nvidia.nvidia_provider import configured_models

logger = logging.getLogger("inferxe.chat_gateway")

MAX_ATTEMPTS = 3
STATS_WINDOW = timedelta(hours=24)
STATS_TTL_SECONDS = 60.0

_NVIDIA = OpenAICompatibleChatAdapter("nvidia", "NVIDIA_API_KEY", "NVIDIA_BASE_URL", "https://integrate.api.nvidia.com/v1")

# Errors that mean "this endpoint could not answer": try the next one. A malformed request is caught by the schema
# before any provider is called, so a provider 4xx here is about that provider (key, quota, model, limits).
_ENDPOINT_ERRORS = (APIError, httpx.HTTPError, TimeoutError, ConnectionError, OSError, ValueError)

# record(provider, model, status, prompt_tokens, completion_tokens, latency_ms, error_message, usage_verified)
# usage_verified is False when the token counts are an estimate (the provider reported no usage): never billed.
# status "interrupted": the reply broke after text was sent (the recorder stores it as "failed" without billing).
Recorder = Callable[[str, str, str, int, int, int, Optional[str], bool], None]
# reserve(gateway ids that may answer, in order): called once, before any provider call (wallet billing).
Reserver = Callable[[List[str]], None]


class ChatGatewayError(Exception):
    def __init__(
        self,
        status_code: int,
        message: str,
        attempts: Optional[List[Dict[str, Any]]] = None,
        *,
        reason: Optional[str] = None,
        provider: Optional[str] = None,
    ):
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.attempts = attempts or []
        self.reason = reason
        self.provider = provider


def _endpoints(model: str, route: str, requires_vision: bool = False) -> List[Tuple[str, OpenAICompatibleChatAdapter, str]]:
    """(gateway id, adapter, upstream model) to try, best first."""
    tags = model_tags()
    if model in configured_models()[1]:
        if not nvidia_key_configured():
            raise ChatGatewayError(503, "NVIDIA is not enabled on this server.", reason="provider_unconfigured", provider="nvidia")
        if requires_vision and "vision" not in tags.get(model, ()):
            raise ChatGatewayError(422, "Image attachments require a vision-capable model. Choose Auto or a model tagged for vision.")
        return [(model, _NVIDIA, model)]
    ids = route_candidates(model, route, latency_ms={k: v["p50_latency_ms"] for k, v in _cached_stats().items() if v["p50_latency_ms"] is not None})
    if requires_vision:
        ids = [model_id for model_id in ids if "vision" in tags.get(model_id, ())]
        if not ids:
            raise ChatGatewayError(422, "Image attachments require a vision-capable model. Choose Auto or a model tagged for vision.")
    if not ids:
        known = model == AUTO_MODEL or any(
            canonical_model(m["id"]) == model or m["id"] == model or model in m["tags"] for m in gateway_catalog())
        if known:
            raise ChatGatewayError(503, f"No provider serving '{model[:100]}' is enabled on this server.", reason="model_unconfigured")
        raise ChatGatewayError(404, f"Unknown model '{model[:100]}'. List models with GET /api/v1/models.", reason="model_unknown")
    result = []
    for model_id in ids[:MAX_ATTEMPTS]:
        adapter, upstream = resolve_gateway_model(model_id)
        if adapter.is_available():
            result.append((model_id, adapter, upstream))
    if not result:
        missing_provider = ids[0].partition('/')[0]
        raise ChatGatewayError(503, f"Provider '{missing_provider}' is not enabled on this server.", reason="provider_unconfigured", provider=missing_provider)
    return result


def _final_error(attempts: List[Dict[str, Any]], last: Optional[BaseException]) -> ChatGatewayError:
    last_provider = attempts[-1].get("provider") if attempts else None
    if isinstance(last, RateLimitError):
        return ChatGatewayError(429, "Upstream rate limit reached on every provider tried. Retry shortly.", attempts, reason="rate_limit", provider=last_provider)
    if isinstance(last, (APITimeoutError, httpx.TimeoutException, TimeoutError)):
        return ChatGatewayError(504, "Upstream model request timed out.", attempts, reason="timeout", provider=last_provider)
    return ChatGatewayError(502, "Every provider tried failed to answer. Retry shortly.", attempts, reason="upstream_failed", provider=last_provider)


def _ms(start: float) -> int:
    return max(0, int((time.perf_counter() - start) * 1000))


def _billing(model_id: str, usage: Dict[str, int]) -> Dict[str, Any]:
    priced = price_usage(model_id, usage["prompt_tokens"], usage["completion_tokens"])
    return {
        "cost": priced["customer_cost"],
        "input_cost": priced["input_cost"],
        "output_cost": priced["output_cost"],
        "currency": priced["currency"],
        "usd_inr_rate": priced["usd_inr_rate"],
    }


def _close_upstream(events: Any) -> None:
    close_fn = getattr(events, "close", None)
    if callable(close_fn):
        try:
            close_fn()
        except Exception:
            pass


def _resolve_stream_usage(
    usage: Optional[Dict[str, Any]],
    messages: List[Dict[str, Any]],
    out_chars: int,
    model_id: str,
) -> Tuple[Dict[str, int], bool]:
    """
    Prefer provider-reported token usage when present and sane; otherwise compute
    an estimate from characters/tokens and return (usage_dict, is_estimated).
    """
    if isinstance(usage, dict):
        p_tok = usage.get("prompt_tokens")
        c_tok = usage.get("completion_tokens")
        if (
            isinstance(p_tok, int)
            and not isinstance(p_tok, bool)
            and isinstance(c_tok, int)
            and not isinstance(c_tok, bool)
            and p_tok >= 0
            and c_tok >= 0
            and not (out_chars > 0 and c_tok == 0)
        ):
            t_tok = usage.get("total_tokens")
            if not isinstance(t_tok, int) or isinstance(t_tok, bool) or t_tok < (p_tok + c_tok):
                t_tok = p_tok + c_tok
            return {"prompt_tokens": p_tok, "completion_tokens": c_tok, "total_tokens": t_tok}, False
    return _estimated_usage(messages, out_chars, model_id), True


class _GatewayBillingSession:
    """Shared reservation, settlement, release, and telemetry-attempt tracker for complete() and stream()."""

    def __init__(
        self,
        *,
        requested_model: str,
        route: str,
        endpoints: List[Tuple[str, OpenAICompatibleChatAdapter, str]],
        effective_uid: Optional[str],
        resolved_cli: Optional[str],
        request_group_id: uuid.UUID,
        reservation_id: Optional[str],
        reservation_created_by_us: bool,
        billing_transport: Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]],
        telemetry_repo: Optional[SupabaseTelemetryRepository],
        api_key: Optional[Any],
        legacy_record: Optional[Recorder],
    ) -> None:
        self.requested_model = requested_model
        self.route = route
        self.endpoints = endpoints
        self.effective_uid = effective_uid
        self.resolved_cli = resolved_cli
        self.request_group_id = request_group_id
        self.reservation_id = reservation_id
        self.reservation_created_by_us = reservation_created_by_us
        self.billing_transport = billing_transport
        self.telemetry_repo = telemetry_repo
        self.api_key = api_key
        self.legacy_record = legacy_record
        self.settled_or_held = False
        self.released = False

    def create_pending_attempt(
        self,
        *,
        attempt_no: int,
        model_id: str,
        provider_name: str,
    ) -> Optional[uuid.UUID]:
        """Insert a `pending` telemetry row linked to `reservation_id` before opening upstream."""
        if self.telemetry_repo is None or not self.effective_uid or self.reservation_id is None:
            return None
        req_id = uuid.uuid4()
        try:
            self.telemetry_repo.record_inference_request(
                request_id=req_id,
                user_id=self.effective_uid,
                organization_id=getattr(self.api_key, "organization_id", None) if self.api_key is not None else None,
                api_key_id=getattr(self.api_key, "id", None) if self.api_key is not None else None,
                deployment_id=getattr(self.api_key, "deployment_id", None) if self.api_key is not None else None,
                model_name=model_id,
                provider_name=provider_name,
                input_tokens=0,
                output_tokens=0,
                latency_ms=None,
                status="pending",
                cost=0.0,
                requested_model=self.requested_model,
                request_group_id=self.request_group_id,
                attempt_no=attempt_no,
                route=self.route,
                currency="INR",
                client_request_id=self.resolved_cli,
                reservation_id=self.reservation_id,
            )
            return req_id
        except SupabaseTelemetryConflictError:
            if attempt_no == 1 and self.reservation_created_by_us:
                self.release(reason="duplicate_client_request")
            raise ChatGatewayError(409, "Duplicate client_request_id: request already exists.")
        except Exception as exc:
            logger.error(
                "Failed to record pending chat telemetry (%s): %s",
                type(exc).__name__,
                sanitize_diagnostic_text(exc),
            )
            return None

    def persist_attempt(
        self,
        *,
        provider_name: str,
        model_id: str,
        status_: str,
        prompt_tokens: int,
        completion_tokens: int,
        latency_ms: int,
        error_message: Optional[str],
        attempt_no: int,
        attempt_req_id: Optional[uuid.UUID] = None,
        wallet_tx_id: Optional[str] = None,
        billing_override: Optional[Dict[str, Any]] = None,
        usage_verified: bool = True,
    ) -> None:
        """Finalize an existing pending row via PATCH, insert telemetry directly, or fall back to legacy recorder."""
        if self.telemetry_repo is not None and self.effective_uid:
            b = billing_override or _billing(model_id, {"prompt_tokens": prompt_tokens, "completion_tokens": completion_tokens})
            cost = calculate_inference_cost(
                model_name=model_id,
                input_tokens=prompt_tokens,
                output_tokens=completion_tokens,
                explicit_cost=b["cost"],
            )
            try:
                if attempt_req_id is not None:
                    self.telemetry_repo.update_inference_request(
                        request_id=attempt_req_id,
                        user_id=self.effective_uid,
                        status=status_,
                        model_name=model_id,
                        provider_name=provider_name,
                        input_tokens=prompt_tokens,
                        output_tokens=completion_tokens,
                        latency_ms=latency_ms,
                        error_message=error_message,
                        cost=cost,
                        input_cost=b.get("input_cost"),
                        output_cost=b.get("output_cost"),
                        currency=b.get("currency", "INR"),
                        usd_inr_rate=b.get("usd_inr_rate"),
                        wallet_transaction_id=wallet_tx_id,
                    )
                else:
                    self.telemetry_repo.record_inference_request(
                        request_id=uuid.uuid4(),
                        user_id=self.effective_uid,
                        organization_id=getattr(self.api_key, "organization_id", None) if self.api_key is not None else None,
                        api_key_id=getattr(self.api_key, "id", None) if self.api_key is not None else None,
                        deployment_id=getattr(self.api_key, "deployment_id", None) if self.api_key is not None else None,
                        model_name=model_id,
                        provider_name=provider_name,
                        input_tokens=prompt_tokens,
                        output_tokens=completion_tokens,
                        latency_ms=latency_ms,
                        status=status_,
                        error_message=error_message,
                        cost=cost,
                        requested_model=self.requested_model,
                        request_group_id=self.request_group_id,
                        attempt_no=attempt_no,
                        route=self.route,
                        input_cost=b.get("input_cost"),
                        output_cost=b.get("output_cost"),
                        currency=b.get("currency", "INR"),
                        usd_inr_rate=b.get("usd_inr_rate"),
                        client_request_id=self.resolved_cli,
                        reservation_id=self.reservation_id,
                        wallet_transaction_id=wallet_tx_id,
                    )
            except Exception as tel_exc:
                logger.error(
                    "Failed to record chat gateway telemetry (%s): %s",
                    type(tel_exc).__name__,
                    sanitize_diagnostic_text(tel_exc),
                )
        elif self.legacy_record is not None:
            self.legacy_record(
                provider_name,
                model_id,
                status_,
                prompt_tokens,
                completion_tokens,
                latency_ms,
                error_message,
                usage_verified,
            )

    def settle_usage(
        self,
        *,
        actual_cost_inr: float,
        description: str,
    ) -> Optional[str]:
        """Settle actual usage cost once against the shared reservation (fails closed on HTTPException)."""
        if self.reservation_id is None:
            return None
        self.settled_or_held = True
        settlement = settle_for_llm_request(
            user_id=self.effective_uid,
            reservation_id=self.reservation_id,
            request_key=f"settle:{self.request_group_id}",
            actual_cost_inr=float(actual_cost_inr),
            description=description,
            transport=self.billing_transport,
        )
        return settlement.get("transaction_id")

    def release(self, *, reason: str) -> None:
        """Idempotently release the active reservation if it has not entered settlement."""
        if self.reservation_id is None or self.settled_or_held or self.released:
            return
        self.released = True
        release_reservation_for_llm(
            user_id=self.effective_uid,
            reservation_id=self.reservation_id,
            reason=reason,
            transport=self.billing_transport,
        )


def _prepare_gateway_billing(
    *,
    model: str,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    route: str,
    route_type: str,
    user_id: Optional[str],
    client_request_id: Optional[str],
    telemetry_repo: Optional[SupabaseTelemetryRepository],
    api_key: Optional[Any],
    legacy_record: Optional[Recorder],
    wallet_transport: Optional[Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]]],
    reserve: Optional[Reserver] = None,
) -> _GatewayBillingSession:
    try:
        resolved_cli = validate_client_request_id(body_id=client_request_id)
    except HTTPException as exc:
        raise ChatGatewayError(exc.status_code, str(exc.detail))

    endpoints = _endpoints(model, route, _messages_have_images(messages))
    if reserve is not None:
        reserve([model_id for model_id, _adapter, _upstream in endpoints])
    effective_uid = user_id or (getattr(api_key, "user_id", None) if api_key is not None else None)
    if resolved_cli and effective_uid and telemetry_repo is not None:
        try:
            existing = telemetry_repo.get_by_client_request(
                user_id=effective_uid,
                client_request_id=resolved_cli,
                attempt_no=1,
            )
        except Exception as lookup_exc:
            logger.warning("Chat client_request_id lookup skipped (%s).", type(lookup_exc).__name__)
            existing = None
        if existing is not None:
            raise ChatGatewayError(409, "Duplicate client_request_id: request already exists.")

    request_group_id = uuid.uuid4()
    reservation_id: Optional[str] = None
    reservation_created_by_us = False
    billing_transport = wallet_transport or _http_json
    if reserve is None and effective_uid and _wallet_billing_enabled():
        est = estimate_max_llm_cost(
            model_id=model,
            prompt_or_messages=messages,
            max_tokens=max_tokens,
            candidate_models=[ep[0] for ep in endpoints],
        )
        if est["is_paid"]:
            try:
                res = reserve_for_llm_request(
                    user_id=effective_uid,
                    request_group_id=str(request_group_id),
                    model_id=model,
                    amount_inr=est["reserve_amount_inr"],
                    client_request_id=resolved_cli,
                    metadata={
                        "route_type": route_type,
                        "route": route,
                        "candidates": [ep[0] for ep in endpoints],
                    },
                    transport=billing_transport,
                )
            except HTTPException as exc:
                raise ChatGatewayError(exc.status_code, str(exc.detail))
            reservation_id = res["reservation_id"]
            reservation_created_by_us = bool(res.get("created", True))

    return _GatewayBillingSession(
        requested_model=model,
        route=route,
        endpoints=endpoints,
        effective_uid=effective_uid,
        resolved_cli=resolved_cli,
        request_group_id=request_group_id,
        reservation_id=reservation_id,
        reservation_created_by_us=reservation_created_by_us,
        billing_transport=billing_transport,
        telemetry_repo=telemetry_repo,
        api_key=api_key,
        legacy_record=legacy_record,
    )


def complete(
    *,
    model: str,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    temperature: float,
    route: str,
    record: Recorder,
    reserve: Optional[Reserver] = None,
    user_id: Optional[str] = None,
    client_request_id: Optional[str] = None,
    telemetry_repo: Optional[SupabaseTelemetryRepository] = None,
    api_key: Optional[Any] = None,
    wallet_transport: Optional[Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]]] = None,
) -> Dict[str, Any]:
    """One chat completion as an OpenAI `chat.completion` object, plus provider, cost, currency, billing IDs, and attempts."""
    session = _prepare_gateway_billing(
        model=model,
        messages=messages,
        max_tokens=max_tokens,
        route=route,
        route_type="chat_completions",
        user_id=user_id,
        client_request_id=client_request_id,
        telemetry_repo=telemetry_repo,
        api_key=api_key,
        legacy_record=record,
        wallet_transport=wallet_transport,
        reserve=reserve,
    )

    attempts: List[Dict[str, Any]] = []
    last: Optional[BaseException] = None
    release_reason = "all_providers_failed"
    try:
        for attempt_no, (model_id, adapter, upstream) in enumerate(session.endpoints, start=1):
            start = time.perf_counter()
            try:
                result = adapter.chat_complete(messages=messages, max_tokens=max_tokens, temperature=temperature, model=upstream)
            except _ENDPOINT_ERRORS as exc:
                last = exc
                attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "failed", "error": type(exc).__name__})
                logger.warning("chat endpoint %s failed (%s): %s", model_id, type(exc).__name__, sanitize_diagnostic_text(exc))
                session.persist_attempt(
                    provider_name=adapter.provider_id,
                    model_id=model_id,
                    status_="failed",
                    prompt_tokens=0,
                    completion_tokens=0,
                    latency_ms=_ms(start),
                    error_message=f"Upstream error: {type(exc).__name__}",
                    attempt_no=attempt_no,
                )
                continue

            session.settled_or_held = True
            latency = _ms(start)
            usage = result["usage"]
            billing_info = _billing(model_id, usage)
            wallet_tx_id: Optional[str] = None
            if session.reservation_id is not None:
                try:
                    wallet_tx_id = session.settle_usage(
                        actual_cost_inr=float(billing_info["cost"]),
                        description=f"LLM chat ({model_id}: {usage['prompt_tokens']}+{usage['completion_tokens']} tokens)",
                    )
                except HTTPException as exc:
                    session.persist_attempt(
                        provider_name=adapter.provider_id,
                        model_id=model_id,
                        status_="success",
                        prompt_tokens=usage["prompt_tokens"],
                        completion_tokens=usage["completion_tokens"],
                        latency_ms=latency,
                        error_message="Billing settlement failed; reservation retained.",
                        attempt_no=attempt_no,
                        billing_override=billing_info,
                    )
                    raise ChatGatewayError(exc.status_code, str(exc.detail), attempts=attempts)

            session.persist_attempt(
                provider_name=adapter.provider_id,
                model_id=model_id,
                status_="success",
                prompt_tokens=usage["prompt_tokens"],
                completion_tokens=usage["completion_tokens"],
                latency_ms=latency,
                error_message=None,
                attempt_no=attempt_no,
                wallet_tx_id=wallet_tx_id,
                billing_override=billing_info,
            )
            attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "success"})
            out: Dict[str, Any] = {
                "id": f"chatcmpl-{uuid.uuid4().hex}",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": model_id,
                "provider": adapter.provider_id,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": result["content"]}, "finish_reason": result.get("finish_reason") or "stop"}],
                "usage": usage,
                "latency_ms": latency,
                **billing_info,
                "attempts": attempts,
            }
            if session.reservation_id is not None:
                out["reservation_id"] = session.reservation_id
            if wallet_tx_id is not None:
                out["wallet_transaction_id"] = wallet_tx_id
            return out

        raise _final_error(attempts, last)
    except BaseException as exc:
        if not isinstance(exc, ChatGatewayError):
            release_reason = "request_cancelled"
        raise
    finally:
        session.release(reason=release_reason)


def _sse(payload: Dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, separators=(',', ':'))}\n\n"


def stream(
    *,
    model: str,
    messages: List[Dict[str, Any]],
    max_tokens: int,
    temperature: float,
    route: str,
    record: Recorder,
    reserve: Optional[Reserver] = None,
    on_complete: Optional[Callable[[Dict[str, Any]], None]] = None,
    on_stream_error: Optional[Callable[[BaseException, str, str, int], None]] = None,
    user_id: Optional[str] = None,
    client_request_id: Optional[str] = None,
    telemetry_repo: Optional[SupabaseTelemetryRepository] = None,
    api_key: Optional[Any] = None,
    wallet_transport: Optional[Callable[[str, str, Optional[Dict[str, Any]]], Tuple[int, Dict[str, Any]]]] = None,
) -> Iterator[str]:
    """Server-sent events in OpenAI's chat.completion.chunk format, ending with usage/billing chunk and `data: [DONE]`.

    Reserves once across candidate providers before opening any upstream stream, fails over before the first chunk,
    and settles actual/estimated usage or releases the reservation cleanly across completion, mid-stream failure,
    or client disconnect.
    """
    session = _prepare_gateway_billing(
        model=model,
        messages=messages,
        max_tokens=max_tokens,
        route=route,
        route_type="chat_completions_stream",
        user_id=user_id,
        client_request_id=client_request_id,
        telemetry_repo=telemetry_repo,
        api_key=api_key,
        legacy_record=record,
        wallet_transport=wallet_transport,
        reserve=reserve,
    )

    attempts: List[Dict[str, Any]] = []
    last: Optional[BaseException] = None
    handed_to_relay = False
    release_reason = "all_providers_failed"
    try:
        for attempt_no, (model_id, adapter, upstream) in enumerate(session.endpoints, start=1):
            start = time.perf_counter()
            pending_req_id = session.create_pending_attempt(
                attempt_no=attempt_no,
                model_id=model_id,
                provider_name=adapter.provider_id,
            )
            try:
                events = adapter.chat_stream(messages=messages, max_tokens=max_tokens, temperature=temperature, model=upstream)
                first = next(events, None)  # sends the request: upstream errors raise here, before anything is sent
            except _ENDPOINT_ERRORS as exc:
                last = exc
                attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "failed", "error": type(exc).__name__})
                logger.warning("chat stream %s failed (%s): %s", model_id, type(exc).__name__, sanitize_diagnostic_text(exc))
                is_timeout = isinstance(exc, (APITimeoutError, httpx.TimeoutException, TimeoutError))
                session.persist_attempt(
                    provider_name=adapter.provider_id,
                    model_id=model_id,
                    status_="failed",
                    prompt_tokens=0,
                    completion_tokens=0,
                    latency_ms=_ms(start),
                    error_message="Upstream stream timed out." if is_timeout else f"Upstream error: {type(exc).__name__}",
                    attempt_no=attempt_no,
                    attempt_req_id=pending_req_id,
                    billing_override={"cost": 0.0, "input_cost": 0.0, "output_cost": 0.0, "currency": "INR", "usd_inr_rate": None},
                )
                continue

            attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "success"})
            handed_to_relay = True
            return _relay(
                first,
                events,
                model_id,
                adapter.provider_id,
                messages,
                start,
                attempts,
                record,
                on_complete=on_complete,
                on_stream_error=on_stream_error,
                session=session,
                attempt_no=attempt_no,
                attempt_req_id=pending_req_id,
            )

        raise _final_error(attempts, last)
    except BaseException as exc:
        if not isinstance(exc, ChatGatewayError):
            release_reason = "request_cancelled"
        raise
    finally:
        if not handed_to_relay:
            session.release(reason=release_reason)


def _relay(
    first,
    events,
    model_id: str,
    provider: str,
    messages,
    start: float,
    attempts,
    record: Recorder,
    *,
    on_complete: Optional[Callable[[Dict[str, Any]], None]] = None,
    on_stream_error: Optional[Callable[[BaseException, str, str, int], None]] = None,
    session: Optional[_GatewayBillingSession] = None,
    attempt_no: int = 1,
    attempt_req_id: Optional[uuid.UUID] = None,
) -> Iterator[str]:
    chunk_id = f"chatcmpl-{uuid.uuid4().hex}"
    created = int(time.time())
    base = {"id": chunk_id, "object": "chat.completion.chunk", "created": created, "model": model_id, "provider": provider}
    usage: Optional[Dict[str, Any]] = None
    finish = "stop"
    out_chars = 0
    finalized = False

    def _finalize_outcome(
        *,
        status_: str,
        final_usage: Dict[str, int],
        billing_info: Dict[str, Any],
        latency_ms: int,
        error_message: Optional[str],
        wallet_tx_id: Optional[str],
        usage_verified: bool = True,
    ) -> None:
        if session is not None:
            session.persist_attempt(
                provider_name=provider,
                model_id=model_id,
                status_=status_,
                prompt_tokens=final_usage["prompt_tokens"],
                completion_tokens=final_usage["completion_tokens"],
                latency_ms=latency_ms,
                error_message=error_message,
                attempt_no=attempt_no,
                attempt_req_id=attempt_req_id,
                wallet_tx_id=wallet_tx_id,
                billing_override=billing_info,
                usage_verified=usage_verified,
            )
        elif record is not None:
            record(provider, model_id, status_, final_usage["prompt_tokens"], final_usage["completion_tokens"], latency_ms, error_message, usage_verified)

    try:
        yield _sse({**base, "choices": [{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": None}]})
        event = first
        while event is not None:
            kind, value = event
            if kind == "delta":
                out_chars += len(value)
                yield _sse({**base, "choices": [{"index": 0, "delta": {"content": value}, "finish_reason": None}]})
            elif kind == "finish":
                finish = value
            elif kind == "usage":
                usage = value
            event = next(events, None)

        latency = _ms(start)
        final_usage, usage_estimated = _resolve_stream_usage(usage, messages, out_chars, model_id)
        emitted_tokens = math.ceil(out_chars / 4) if out_chars > 0 else 0
        billing_info = _billing(model_id, final_usage)
        wallet_tx_id: Optional[str] = None
        finalized = True

        if session is not None and session.reservation_id is not None:
            try:
                wallet_tx_id = session.settle_usage(
                    actual_cost_inr=float(billing_info["cost"]),
                    description=(
                        f"LLM stream ({model_id}: {final_usage['prompt_tokens']}+{final_usage['completion_tokens']} "
                        f"{'estimated ' if usage_estimated else ''}tokens)"
                    ),
                )
            except HTTPException as exc:
                _finalize_outcome(
                    status_="success",
                    final_usage=final_usage,
                    billing_info=billing_info,
                    latency_ms=latency,
                    error_message="Billing settlement failed; reservation retained for reconciliation.",
                    wallet_tx_id=None,
                    usage_verified=not usage_estimated,
                )
                yield _sse({"error": {"message": str(exc.detail), "type": "billing_error", "code": exc.status_code}})
                yield "data: [DONE]\n\n"
                return

        _finalize_outcome(
            status_="success",
            final_usage=final_usage,
            billing_info=billing_info,
            latency_ms=latency,
            error_message="Provider omitted stream usage; settled from token estimate." if usage_estimated else None,
            wallet_tx_id=wallet_tx_id,
            usage_verified=not usage_estimated,
        )
        if on_complete is not None:
            try:
                on_complete({
                    "model": model_id,
                    "provider": provider,
                    "usage": final_usage,
                    "latency_ms": latency,
                    "attempts": attempts,
                })
            except Exception as cb_err:  # noqa: BLE001 - never interrupt stream output
                logger.warning("Stream notification callback failed (%s).", type(cb_err).__name__)
        yield _sse({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
        final_payload: Dict[str, Any] = {
            **base,
            "choices": [],
            "usage": final_usage,
            "emitted_tokens": emitted_tokens,
            "usage_estimated": usage_estimated,
            "latency_ms": latency,
            **billing_info,
            "attempts": attempts,
        }
        if session is not None and session.reservation_id is not None:
            final_payload["reservation_id"] = session.reservation_id
        if wallet_tx_id is not None:
            final_payload["wallet_transaction_id"] = wallet_tx_id
        yield _sse(final_payload)
        yield "data: [DONE]\n\n"
    except _ENDPOINT_ERRORS as exc:
        finalized = True
        _close_upstream(events)
        is_timeout = isinstance(exc, (APITimeoutError, httpx.TimeoutException, TimeoutError))
        latency = _ms(start)
        logger.warning("chat stream %s broke mid-reply (%s): %s", model_id, type(exc).__name__, sanitize_diagnostic_text(exc))
        if on_stream_error is not None:
            try:
                on_stream_error(exc, model_id, provider, latency)
            except Exception as cb_err:  # noqa: BLE001
                logger.warning("Stream error notification callback failed (%s).", type(cb_err).__name__)
        if out_chars == 0 and (not isinstance(usage, dict) or not usage.get("completion_tokens")):
            zero_usage = {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0}
            zero_bill = {"cost": 0.0, "input_cost": 0.0, "output_cost": 0.0, "currency": "INR", "usd_inr_rate": None}
            if session is not None:
                session.release(reason="provider_stream_timeout" if is_timeout else "provider_stream_failed")
            _finalize_outcome(
                status_="failed",
                final_usage=zero_usage,
                billing_info=zero_bill,
                latency_ms=latency,
                error_message=(
                    "Upstream stream timed out before generating output."
                    if is_timeout
                    else "Upstream provider stopped answering before generating output."
                ),
                wallet_tx_id=None,
                usage_verified=True,
            )
        else:
            partial_usage, usage_estimated = _resolve_stream_usage(usage, messages, out_chars, model_id)
            partial_bill = _billing(model_id, partial_usage)
            wallet_tx_id = None
            err_msg = (
                "Upstream stream timed out after partial output."
                if is_timeout
                else "Upstream stream interrupted after partial output."
            )
            if usage_estimated:
                err_msg += " (estimated usage)"
            if session is not None and session.reservation_id is not None:
                try:
                    wallet_tx_id = session.settle_usage(
                        actual_cost_inr=float(partial_bill["cost"]),
                        description=f"LLM stream interrupted ({model_id}: {partial_usage['prompt_tokens']}+{partial_usage['completion_tokens']} tokens)",
                    )
                except HTTPException:
                    err_msg = "Stream interrupted after partial output; settlement failed and reservation retained."
            _finalize_outcome(
                status_="interrupted",
                final_usage=partial_usage,
                billing_info=partial_bill,
                latency_ms=latency,
                error_message=err_msg,
                wallet_tx_id=wallet_tx_id,
                usage_verified=not usage_estimated,
            )
        yield _sse({
            "error": {
                "message": "The provider timed out mid-reply. Retry the request." if is_timeout else "The provider stopped answering mid-reply. Retry the request.",
                "type": "timeout_error" if is_timeout else "upstream_error",
            }
        })
        yield "data: [DONE]\n\n"
    finally:
        if not finalized:
            finalized = True
            _close_upstream(events)
            try:
                latency = _ms(start)
                if out_chars == 0 and usage is None:
                    # Client disconnected before any assistant text arrived: settle prompt estimate if billed, or release cleanly.
                    disc_usage = _estimated_usage(messages, 0, model_id)
                    disc_bill = _billing(model_id, disc_usage)
                    usage_estimated = True
                else:
                    disc_usage, usage_estimated = _resolve_stream_usage(usage, messages, out_chars, model_id)
                    disc_bill = _billing(model_id, disc_usage)
                wallet_tx_id = None
                err_msg = "Stream ended before completion."
                if session is not None and session.reservation_id is not None:
                    try:
                        wallet_tx_id = session.settle_usage(
                            actual_cost_inr=float(disc_bill["cost"]),
                            description=f"LLM stream disconnected ({model_id}: {disc_usage['prompt_tokens']}+{disc_usage['completion_tokens']} tokens)",
                        )
                    except HTTPException:
                        err_msg = "Stream ended before completion; settlement failed and reservation retained."
                _finalize_outcome(
                    status_="interrupted",
                    final_usage=disc_usage,
                    billing_info=disc_bill,
                    latency_ms=latency,
                    error_message=err_msg,
                    wallet_tx_id=wallet_tx_id,
                    usage_verified=not usage_estimated,
                )
            except Exception as cleanup_exc:
                logger.error(
                    "Stream disconnect billing cleanup failed (%s): %s",
                    type(cleanup_exc).__name__,
                    sanitize_diagnostic_text(cleanup_exc),
                )


def _messages_have_images(messages: List[Dict[str, Any]]) -> bool:
    return any(
        isinstance(message.get("content"), list)
        and any(isinstance(part, dict) and part.get("type") == "image_url" for part in message["content"])
        for message in messages
    )


def _estimated_usage(messages: List[Dict[str, Any]], out_chars: int, model_id: str) -> Dict[str, int]:
    # shortcut: ~4 characters per token when the provider sends no usage; ask providers for usage (all four do today).
    logger.warning("No usage reported for %s; billing an estimate.", model_id)
    text = sum(
        len(content) if isinstance(content, str) else sum(
            len(part.get("text") or "") if isinstance(part, dict) and part.get("type") == "text" else 16
            for part in content if isinstance(part, (str, dict))
        )
        for message in messages
        for content in [message.get("content") or ""]
    )
    prompt = max(1, text // 4)
    completion = math.ceil(out_chars / 4)
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion}


def list_models() -> Dict[str, Any]:
    """OpenAI `list` of models: every gateway endpoint (pinned), every canonical model, tag and "auto" (routed), NVIDIA's."""
    endpoints = gateway_catalog()
    stats = _cached_stats()
    data: List[Dict[str, Any]] = []
    for m in endpoints:
        data.append({
            "id": m["id"], "object": "model", "created": 0, "owned_by": m["provider"], "enabled": m["enabled"],
            "model": canonical_model(m["id"]), "tags": m["tags"], "free": m["free"],
            **customer_price_per_1m(m["id"]), "stats": stats.get(m["id"]),
        })
    by_tag: Dict[str, List[str]] = {}
    for m in endpoints:
        if m["enabled"] and not m["free"]:  # a tag never routes to free capacity, so don't advertise it as doing so
            for tag in m["tags"]:
                by_tag.setdefault(tag, []).append(m["id"])
    for tag, ids in sorted(by_tag.items()):
        data.append({"id": tag, "object": "model", "created": 0, "owned_by": "inferxe-router", "enabled": True, "providers": sorted(ids)})
    by_model: Dict[str, List[str]] = {}
    for m in endpoints:
        if m["enabled"]:
            by_model.setdefault(canonical_model(m["id"]), []).append(m["id"])
    for name, ids in sorted(by_model.items()):
        if len(ids) > 1:  # a model served by one provider is already listed under its pinned id
            data.append({"id": name, "object": "model", "created": 0, "owned_by": "inferxe-router", "enabled": True, "providers": ids})
    if any(m["enabled"] for m in endpoints):
        data.append({"id": AUTO_MODEL, "object": "model", "created": 0, "owned_by": "inferxe-router", "enabled": True, "providers": sorted(i for ids in by_model.values() for i in ids)})
    for nvidia_model in sorted(configured_models()[1]):
        data.append({"id": nvidia_model, "object": "model", "created": 0, "owned_by": "nvidia", "enabled": nvidia_key_configured(), "input_inr_per_1m": 0.0, "output_inr_per_1m": 0.0})
    return {"object": "list", "currency": "INR", "data": data}


# ── provider stats (live, from inference_requests) ───────────────────────────────────────────────────────────────────

_stats_repo: Optional[SupabaseTelemetryRepository] = None
_stats_cache: Dict[str, Any] = {"value": {}, "fetched_at": float("-inf")}
_stats_lock = threading.Lock()


def set_stats_repository(repo: Optional[SupabaseTelemetryRepository]) -> None:
    global _stats_repo
    _stats_repo = repo
    _stats_cache.update(value={}, fetched_at=float("-inf"))


def compute_stats(rows: List[Dict[str, Any]]) -> Dict[str, Dict[str, Any]]:
    """Per gateway id: requests, success rate, median latency and output tokens per second (successful requests)."""
    grouped: Dict[str, List[Dict[str, Any]]] = {}
    for row in rows:
        if row.get("status") == "not_started":
            continue  # refused before any provider call (e.g. wallet balance): says nothing about the provider
        model_id = str(row.get("model_name") or "")
        if model_id.partition("/")[0] in GATEWAY_PROVIDERS:
            grouped.setdefault(model_id, []).append(row)
    out = {}
    for model_id, group in grouped.items():
        ok = [r for r in group if r.get("status") == "success"]
        latencies = [int(r["latency_ms"]) for r in ok if isinstance(r.get("latency_ms"), (int, float)) and r["latency_ms"] > 0]
        out_tokens = sum(int(r.get("output_tokens") or 0) for r in ok if isinstance(r.get("latency_ms"), (int, float)) and r["latency_ms"] > 0)
        out[model_id] = {
            "requests": len(group),
            "success_rate": round(len(ok) / len(group), 4),
            "p50_latency_ms": int(statistics.median(latencies)) if latencies else None,
            # End to end (includes reading the prompt), so lower than a provider's pure generation speed.
            "output_tokens_per_sec": round(out_tokens / (sum(latencies) / 1000), 1) if latencies else None,
        }
    return out


def _cached_stats() -> Dict[str, Dict[str, Any]]:
    """Stats over the last 24 hours, refreshed at most once a minute; {} while the database is unreachable."""
    if _stats_repo is None:
        return {}
    with _stats_lock:
        now = time.monotonic()
        if now - _stats_cache["fetched_at"] >= STATS_TTL_SECONDS:
            _stats_cache["fetched_at"] = now
            try:
                # shortcut: newest 1000 requests in the window (PostgREST's row cap); aggregate in SQL once traffic outgrows it.
                rows = _stats_repo.list_recent_gateway_requests(datetime.now(timezone.utc) - STATS_WINDOW, limit=1000)
                _stats_cache["value"] = compute_stats(rows)
            except Exception as exc:
                logger.warning("Provider stats unavailable (%s); keeping the last values.", type(exc).__name__)
        return _stats_cache["value"]


def provider_stats() -> Dict[str, Any]:
    return {"window_hours": int(STATS_WINDOW.total_seconds() // 3600), "endpoints": _cached_stats()}
