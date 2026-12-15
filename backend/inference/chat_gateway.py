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
from openai import APIError, RateLimitError, APITimeoutError

from inference.service import nvidia_key_configured
from inference.supabase_telemetry import SupabaseTelemetryRepository, sanitize_diagnostic_text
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
    return {"cost": price_usage(model_id, usage["prompt_tokens"], usage["completion_tokens"])["customer_cost"], "currency": "INR"}


def complete(*, model: str, messages: List[Dict[str, Any]], max_tokens: int, temperature: float, route: str, record: Recorder,
             reserve: Optional[Reserver] = None) -> Dict[str, Any]:
    """One chat completion as an OpenAI `chat.completion` object, plus provider, cost, currency and attempts."""
    attempts: List[Dict[str, Any]] = []
    last: Optional[BaseException] = None
    endpoints = _endpoints(model, route, _messages_have_images(messages))
    if reserve is not None:
        reserve([model_id for model_id, _adapter, _upstream in endpoints])
    for model_id, adapter, upstream in endpoints:
        start = time.perf_counter()
        try:
            result = adapter.chat_complete(messages=messages, max_tokens=max_tokens, temperature=temperature, model=upstream)
        except _ENDPOINT_ERRORS as exc:
            last = exc
            attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "failed", "error": type(exc).__name__})
            logger.warning("chat endpoint %s failed (%s): %s", model_id, type(exc).__name__, sanitize_diagnostic_text(exc))
            record(adapter.provider_id, model_id, "failed", 0, 0, _ms(start), f"Upstream error: {type(exc).__name__}", True)
            continue
        latency = _ms(start)
        usage = result["usage"]
        record(adapter.provider_id, model_id, "success", usage["prompt_tokens"], usage["completion_tokens"], latency, None, True)
        attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "success"})
        return {
            "id": f"chatcmpl-{uuid.uuid4().hex}",
            "object": "chat.completion",
            "created": int(time.time()),
            "model": model_id,
            "provider": adapter.provider_id,
            "choices": [{"index": 0, "message": {"role": "assistant", "content": result["content"]}, "finish_reason": result.get("finish_reason") or "stop"}],
            "usage": usage,
            "latency_ms": latency,
            **_billing(model_id, usage),
            "attempts": attempts,
        }
    raise _final_error(attempts, last)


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
) -> Iterator[str]:
    """Server-sent events in OpenAI's chat.completion.chunk format, ending with a usage chunk and `data: [DONE]`.

    Falls back to the next endpoint only while no text has been sent; after that an upstream failure ends the stream
    with an `error` event. Raises ChatGatewayError before the first event when no endpoint can answer, so the route can
    still return an ordinary HTTP error.
    """
    endpoints = _endpoints(model, route, _messages_have_images(messages))
    if reserve is not None:
        reserve([model_id for model_id, _adapter, _upstream in endpoints])
    attempts: List[Dict[str, Any]] = []
    last: Optional[BaseException] = None
    for model_id, adapter, upstream in endpoints:
        start = time.perf_counter()
        events = adapter.chat_stream(messages=messages, max_tokens=max_tokens, temperature=temperature, model=upstream)
        try:
            first = next(events, None)  # sends the request: upstream errors raise here, before anything is sent
        except _ENDPOINT_ERRORS as exc:
            last = exc
            attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "failed", "error": type(exc).__name__})
            logger.warning("chat stream %s failed (%s): %s", model_id, type(exc).__name__, sanitize_diagnostic_text(exc))
            record(adapter.provider_id, model_id, "failed", 0, 0, _ms(start), f"Upstream error: {type(exc).__name__}", True)
            continue
        attempts.append({"model": model_id, "provider": adapter.provider_id, "status": "success"})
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
        )
    raise _final_error(attempts, last)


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
) -> Iterator[str]:
    chunk_id = f"chatcmpl-{uuid.uuid4().hex}"
    created = int(time.time())
    base = {"id": chunk_id, "object": "chat.completion.chunk", "created": created, "model": model_id, "provider": provider}
    usage: Optional[Dict[str, int]] = None
    finish = "stop"
    out_chars = 0
    recorded = False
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
        verified = usage is not None
        if usage is None:
            usage = _estimated_usage(messages, out_chars, model_id)
        latency = _ms(start)
        recorded = True
        record(provider, model_id, "success", usage["prompt_tokens"], usage["completion_tokens"], latency, None, verified)
        if on_complete is not None:
            try:
                on_complete({
                    "model": model_id,
                    "provider": provider,
                    "usage": usage,
                    "latency_ms": latency,
                    "attempts": attempts,
                })
            except Exception as cb_err:  # noqa: BLE001 - never interrupt stream output
                logger.warning("Stream notification callback failed (%s).", type(cb_err).__name__)
        yield _sse({**base, "choices": [{"index": 0, "delta": {}, "finish_reason": finish}]})
        yield _sse({**base, "choices": [], "usage": usage, "latency_ms": latency, **_billing(model_id, usage), "attempts": attempts})
        yield "data: [DONE]\n\n"
    except _ENDPOINT_ERRORS as exc:
        logger.warning("chat stream %s broke mid-reply (%s): %s", model_id, type(exc).__name__, sanitize_diagnostic_text(exc))
        if on_stream_error is not None:
            try:
                on_stream_error(exc, model_id, provider, _ms(start))
            except Exception as cb_err:  # noqa: BLE001
                logger.warning("Stream error notification callback failed (%s).", type(cb_err).__name__)
        yield _sse({"error": {"message": "The provider stopped answering mid-reply. Retry the request.", "type": "upstream_error"}})
        yield "data: [DONE]\n\n"
    finally:
        if not recorded:
            # Mid-reply failure or the client went away: the provider still billed what it generated. Charged only
            # when the provider reported that usage; an estimate is recorded but never billed.
            verified = usage is not None
            done = usage if verified else _estimated_usage(messages, out_chars, model_id)
            record(provider, model_id, "interrupted", done["prompt_tokens"], done["completion_tokens"], _ms(start),
                   "Stream ended before completion.", verified)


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
