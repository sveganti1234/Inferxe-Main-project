"""
LLM portal chat API (signed-in customers only).

  GET  /api/llm/chat/models   whether chat is available, which model serves each route, and every allowed model
  POST /api/llm/chat          send the conversation (optionally pinned to one allowed model), get the reply plus the model that answered

Both endpoints need a verified Cognito sign-in (llm_portal.auth.require_user); anonymous callers get HTTP 401.
Every request is bounded: at most CHAT_MAX_TOKENS output tokens, a capped conversation size (schemas.py), a
process-wide budget of LLM_PORTAL_PER_MINUTE calls, the customer's own rate limit (inference/user_limits.py), and LLM_PORTAL_MAX_CONCURRENCY simultaneous model calls.
No conversation is stored. Each answered or failed model call is recorded in inference_requests (tokens, latency,
cost, status; never the messages), like the inference API's calls; demo replies are not recorded.
"""

import asyncio
import logging
import time
import uuid
from typing import Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, status
from openai import APIConnectionError, APIStatusError, APITimeoutError, AuthenticationError, RateLimitError
from starlette.concurrency import run_in_threadpool

from inference.user_limits import enforce_rate_limit
from llm_portal import config
from llm_portal.config import configured_models
from llm_portal.auth import require_user
from llm_portal.model_router import ROUTE_LABELS, choose_model, route_models
from llm_portal.provider import get_provider
from llm_portal.schemas import ChatModelsResponse, ChatRequest, ChatResponse, Usage
from llm_portal.throttle import MinuteBudget

logger = logging.getLogger("inferxe.llm_portal.chat")

router = APIRouter(prefix="/api/llm/chat", tags=["LLM Portal Chat"], dependencies=[Depends(require_user)])

_budget = MinuteBudget()
_telemetry_repo = None  # tests may install a fake with set_telemetry_repository()


def set_telemetry_repository(repo) -> None:
    global _telemetry_repo
    _telemetry_repo = repo


def _record_usage(user_id: str, *, model: str, provider: str, status_: str, prompt_tokens: int, completion_tokens: int,
                  latency_ms: int, error: Optional[str], route: str, requested_model: Optional[str]) -> None:
    """Best effort: a telemetry failure is logged and never fails the chat."""
    try:
        from inference.supabase_telemetry import SupabaseTelemetryRepository
        from providers.llm_router import price_usage
        bill = price_usage(model, prompt_tokens, completion_tokens)
        (_telemetry_repo or SupabaseTelemetryRepository()).record_inference_request(
            request_id=uuid.uuid4(), user_id=user_id, model_name=model, provider_name=provider, input_tokens=prompt_tokens,
            output_tokens=completion_tokens, latency_ms=latency_ms, status=status_, error_message=error,
            cost=bill["customer_cost"], input_cost=bill["input_cost"], output_cost=bill["output_cost"], currency=bill["currency"],
            usd_inr_rate=bill["usd_inr_rate"], route=route, requested_model=requested_model, attempt_no=1,
        )
    except Exception as err:  # noqa: BLE001
        logger.error("LLM portal usage was not recorded (%s).", type(err).__name__)


def reset_budget() -> None:
    """Clear the process-wide budget (tests)."""
    _budget.reset()


@router.get("/models", response_model=ChatModelsResponse, summary="Chat availability and routes")
def chat_models() -> ChatModelsResponse:
    default, mapping = route_models()
    demo = config.demo_enabled()
    return ChatModelsResponse(
        enabled=config.chat_enabled() and (config.nvidia_key_configured() or config.ollama_enabled() or demo),
        demo=demo,
        default_model=default,
        routes=mapping,
        models=[default, *sorted(configured_models()[1] - {default})],
    )


@router.post("", response_model=ChatResponse, summary="Send a message")
async def chat(http_request: Request, request: ChatRequest, user_id: str = Depends(require_user)) -> ChatResponse:
    if not config.chat_enabled():
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="The LLM portal chat is turned off on this server.")
    if request.model is not None and request.model not in configured_models()[1]:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_CONTENT, detail="That model is not available on this portal.")

    await run_in_threadpool(enforce_rate_limit, user_id)
    wait = _budget.acquire(config.per_minute_budget())
    if wait:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"The chat is busy. Try again in {wait} seconds.",
            headers={"Retry-After": str(wait)},
        )

    semaphore = getattr(http_request.app.state, "chat_slots", None)
    if semaphore is None:
        raise RuntimeError("Chat limiter is not initialised: the application lifespan did not run.")
    queue_seconds = config.queue_seconds()
    if not semaphore.locked():
        await semaphore.acquire()
    else:
        try:
            await asyncio.wait_for(semaphore.acquire(), timeout=queue_seconds)
        except TimeoutError:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="The chat is at capacity. Please retry shortly.",
                headers={"Retry-After": str(queue_seconds)},
            )

    try:
        return await run_in_threadpool(_run_chat, request, user_id)
    finally:
        semaphore.release()


def _run_chat(request: ChatRequest, user_id: Optional[str] = None) -> ChatResponse:
    if request.model is not None:
        route, model = "selected", request.model
    else:
        route, model = choose_model(request.messages[-1].content)

    try:
        provider = get_provider()
    except ValueError as err:
        logger.error("Chat provider is not configured: %s", err)
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="No model provider is configured on this server.")

    demo = config.demo_enabled() and not (config.nvidia_key_configured() or config.ollama_enabled())
    provider_name = "ollama" if config.ollama_enabled() else "nvidia"
    started = time.perf_counter()

    def record(status_: str, prompt_tokens: int = 0, completion_tokens: int = 0, error: Optional[str] = None, answered_by: str = model,
               provider_used: str = provider_name) -> None:
        if user_id and not demo:
            _record_usage(user_id, model=answered_by, provider=provider_used, status_=status_, prompt_tokens=prompt_tokens,
                          completion_tokens=completion_tokens, latency_ms=max(0, int((time.perf_counter() - started) * 1000)),
                          error=error, route=route, requested_model=request.model)

    try:
        result = provider.chat(
            [{"role": m.role, "content": m.content} for m in request.messages],
            max_tokens=request.max_tokens,
            temperature=request.temperature,
            model=model,
        )
    except Exception as err:
        record("failed", error=f"Upstream error: {type(err).__name__}")
        _raise_chat_error(err)
    usage = result.get("usage") or {}
    prompt_tokens = max(0, int(usage.get("prompt_tokens") or 0))
    completion_tokens = max(0, int(usage.get("completion_tokens") or 0))
    answered_by = (result.get("model") or "").strip() or model
    if (result.get("provider") or provider_name) != "demo":
        record("success", prompt_tokens, completion_tokens, answered_by=answered_by, provider_used=result.get("provider") or provider_name)
    logger.info("route=%s model=%s tokens=%d+%d", route, answered_by, prompt_tokens, completion_tokens)

    return ChatResponse(
        reply=result.get("content") or "",
        model=answered_by,
        route=route,
        route_label=ROUTE_LABELS[route],
        provider=result.get("provider") or "nvidia",
        usage=Usage(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=prompt_tokens + completion_tokens,
        ),
    )


def _raise_chat_error(err: Exception) -> None:
    """The HTTP error for a failed provider call (the mapping is unchanged)."""
    try:
        raise err
    except RateLimitError:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="The model is rate limited right now. Try again shortly.")
    except (APITimeoutError, httpx.TimeoutException, TimeoutError):
        raise HTTPException(status_code=status.HTTP_504_GATEWAY_TIMEOUT, detail="The model took too long to answer. Try again.")
    except AuthenticationError:
        logger.critical("Model provider authentication failed. Verify the server NVIDIA_API_KEY.")
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="The model provider rejected the server's credentials.")
    except (APIConnectionError, APIStatusError, httpx.RequestError, httpx.HTTPStatusError, ConnectionError, OSError) as err:
        logger.error("Model provider error (%s)", type(err).__name__)
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="The model provider is temporarily unavailable.")
    except Exception as err:
        logger.error("Chat failed (%s)", type(err).__name__)
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail="The chat could not answer this message.")
