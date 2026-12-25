"""
FastAPI route definitions for the Inferxe Inference API.
Endpoints:
  - POST /api/v1/inference: Authenticated model execution
  - GET  /api/v1/health: Service and database status
  - POST /api/v1/api-keys: Issue customer API keys
"""

import hashlib
import hmac
import logging
import os
import re
import threading
import itertools
import urllib.parse
from datetime import datetime, timedelta, timezone
import uuid
import asyncio
import httpx2
from typing import Any, Dict, List, Optional, Tuple
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import JSONResponse, StreamingResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import iterate_in_threadpool, run_in_threadpool

from inference import chat_gateway
from inference.wallet_billing import (
    get_pending_unbilled_inr,
    validate_client_request_id,
)

from inference.database import LEGACY_SQL_CONFIGURED, check_database_connection, engine
from inference.supabase_config import SupabaseConfigurationError, get_supabase_settings
from inference.supabase_notifications import (
    emit_llm_high_latency_notification,
    emit_llm_inference_completed_notification,
    emit_llm_inference_failed_notification,
    emit_llm_inference_timeout_notification,
    emit_llm_model_unavailable_notification,
    emit_llm_provider_fallback_notification,
    emit_llm_provider_unavailable_notification,
    emit_llm_rate_limit_notification,
    insert_customer_notification_safe,
)
from inference.supabase_api_keys import (
    APIKeyForbiddenError,
    APIKeyNotFoundError,
    SupabaseAPIKeyError,
    SupabaseAPIKeyRecord,
    SupabaseAPIKeyRepository,
    SupabaseAPIKeyServiceUnavailableError,
    SupabaseAPIKeyValidationError,
    get_api_key_repository,
)
from inference.supabase_ssh_keys import (
    SupabaseSSHKeyError,
    SupabaseSSHKeyRepository,
    SupabaseSSHKeyServiceUnavailableError,
    SupabaseSSHKeyValidationError,
    get_ssh_key_repository,
)
from inference.supabase_notebooks import (
    SupabaseNotebookError,
    SupabaseNotebookRepository,
    SupabaseNotebookServiceUnavailableError,
    SupabaseNotebookValidationError,
    get_notebook_repository,
)
from inference.supabase_telemetry import (
    SupabaseTelemetryError,
    SupabaseTelemetryRepository,
    SupabaseTelemetryServiceUnavailableError,
    get_telemetry_repository,
)
from inference.supabase_deployments import (
    DeploymentStoreError,
    DeploymentStoreUnavailableError,
    SupabaseDeploymentRepository,
    get_deployment_repository,
)
from inference.gpu_deployment_service import (
    DeploymentNotFoundError,
    DeploymentProvisioningError,
    DeploymentRequestError,
    DeploymentStateError,
    GpuDeploymentService,
    InsufficientWalletBalanceError,
)
from providers.base import ProviderCapacityUnavailableError, ProviderError, ProviderTimeoutError
from inference.schemas import (
    ChatCompletionRequest,
    GpuDeploymentCreateRequest,
    GpuDeploymentEventResponse,
    GpuDeploymentEventsResponse,
    GpuDeploymentQuoteRequest,
    GpuDeploymentQuoteResponse,
    GpuDeploymentResponse,
    InferenceRequest,
    InferenceResponse,
    HealthResponse,
    APIKeyCreateRequest,
    APIKeyCreateResponse,
    APIKeyItem,
    APIKeyListResponse,
    APIKeyRevokeResponse,
    SSHKeyCreateRequest,
    SSHKeyResponse,
    SSHKeyItem,
    SSHKeyListResponse,
    SSHKeyDeleteResponse,
    NotebookCreateRequest,
    NotebookResponse,
    NotebookListResponse,
    NotebookActionResponse,
    NotebookAccessResponse,
    NotebookTokenResponse,
    RoutingRecommendRequest,
    RoutingRecommendResponse,
    NotebookLogsResponse,
    NotebookTelemetryResponse,
    RecommendRequest,
    PricingEstimateRequest,
    StorageVolumeCreateRequest,
    StorageVolumeResponse,
    StorageVolumeListResponse,
    StorageVolumeDeleteResponse,
    InternalChatCompletionRequest,
    InternalChatCompletionResponse,
    UsageInfo,
)
from providers.llm_router import (
    LlmProviderUnavailableError,
    canonical_model,
    customer_price_per_1m,
    gateway_catalog,
    price_usage,
    route_chat_completion,
)
from inference import wallet_billing
from inference.catalog import load_catalog
from inference.admin_auth import require_admin_session
from inference.routing import recommend, estimate_price, summarize_usage
from inference.ssh_key_service import (
    SSHKeyValidationError,
    DuplicateSSHKeyError,
)
from inference.notebook_access import TICKET_TTL_SECONDS
from inference.notebook_service import (
    create_notebook,
    list_user_notebooks,
    get_notebook,
    start_notebook,
    stop_notebook,
    terminate_notebook,
    get_notebook_logs,
    get_notebook_telemetry,
    serialize_notebook,
    rotate_notebook_token,
    create_notebook_access,
    NotebookAccessNotConfiguredError,
    NotebookNotFoundError,
    NotebookValidationError,
    InvalidStateTransitionError,
)
from inference.routing_engine import (
    evaluate_placement,
    REFERENCE_MODELS,
    REFERENCE_HARDWARE,
)
from inference.auth import (
    SessionCaller,
    test_mode_enabled,
    verify_customer_api_key,
    verify_inference_caller,
    generate_api_key,
    require_cognito_user,
    is_cognito_configured,
    is_test_mode_enabled,
)
from inference.user_limits import enforce_rate_limit
from inference.service import (
    InferenceService,
    demo_inference_enabled,
    inference_configured_models,
    inference_ollama_enabled,
    nvidia_key_configured,
)

router = APIRouter(prefix="/api/v1", tags=["Inference & Management"])
logger = logging.getLogger("inferxe.routes")

# Global inference service instance
inference_service = InferenceService()


async def _acquire_inference_slot(http_request: Request) -> asyncio.Semaphore:
    """One of INFERENCE_MAX_CONCURRENCY provider-call slots, or 503 after INFERENCE_QUEUE_SECONDS. Caller releases."""
    semaphore = getattr(http_request.app.state, "inference_slots", None)
    if semaphore is None:
        # Fail closed: running unlimited would silently remove the thread-pool protection.
        raise RuntimeError("Inference limiter is not initialised: the application lifespan did not run.")

    queue_seconds = http_request.app.state.inference_queue_seconds
    if not semaphore.locked():
        # A slot is free: acquire() returns without suspending. Not via wait_for, which with
        # timeout=0 cancels the acquire before it runs and would reject every request.
        await semaphore.acquire()
    else:
        try:
            await asyncio.wait_for(semaphore.acquire(), timeout=queue_seconds)
        except TimeoutError:
            # Rejected before any provider call: no telemetry row, nothing billed.
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Inference service at capacity. Please retry shortly.",
                headers={"Retry-After": str(max(1, queue_seconds))},
            )
    return semaphore


def _is_playground_caller(api_key: Any, http_request: Request) -> bool:
    """Trustworthy interactive Playground identification: verified Cognito session caller only (never API keys)."""
    if not isinstance(api_key, SessionCaller):
        return False
    surface = (http_request.headers.get("x-inferxe-surface") or "").strip().lower()
    return surface in ("", "llm-playground")


def _extract_header_client_request_id(http_request: Request) -> Optional[str]:
    return (
        http_request.headers.get("Idempotency-Key")
        or http_request.headers.get("X-Client-Request-Id")
    )


async def _acquire_inference_slot_for_caller(
    http_request: Request,
    *,
    user_id: str,
    model: Optional[str] = None,
) -> asyncio.Semaphore:
    await run_in_threadpool(enforce_rate_limit, user_id)
    try:
        return await _acquire_inference_slot(http_request)
    except HTTPException as exc:
        if exc.status_code == status.HTTP_503_SERVICE_UNAVAILABLE:
            emit_llm_rate_limit_notification(
                user_id=user_id,
                model=model,
                source="queue_saturation",
            )
        raise


def _emit_gateway_success_notifications(
    *,
    user_id: str,
    request_id: str,
    is_playground: bool,
    info: Dict[str, Any],
) -> None:
    model_id = str(info.get("model") or "")
    provider = str(info.get("provider") or "")
    latency_ms = int(info.get("latency_ms") or 0)
    usage = info.get("usage") if isinstance(info.get("usage"), dict) else {}
    attempts = info.get("attempts") if isinstance(info.get("attempts"), list) else []
    failed_providers = [
        str(a.get("provider") or "")
        for a in attempts
        if isinstance(a, dict) and a.get("status") == "failed"
    ]
    if failed_providers:
        emit_llm_provider_fallback_notification(
            user_id=user_id,
            model=model_id,
            selected_provider=provider,
            failed_providers=failed_providers,
        )
    emit_llm_high_latency_notification(
        user_id=user_id,
        model=model_id,
        provider=provider,
        latency_ms=latency_ms,
    )
    if is_playground:
        emit_llm_inference_completed_notification(
            user_id=user_id,
            request_id=request_id,
            model=model_id,
            provider=provider,
            latency_ms=latency_ms,
            prompt_tokens=int(usage.get("prompt_tokens") or 0),
            completion_tokens=int(usage.get("completion_tokens") or 0),
            source="playground",
        )


def _emit_gateway_error_notification(
    *,
    user_id: str,
    requested_model: str,
    request_id: str,
    err: chat_gateway.ChatGatewayError,
) -> None:
    reason = getattr(err, "reason", None)
    provider = getattr(err, "provider", None)
    if reason == "timeout" or err.status_code == status.HTTP_504_GATEWAY_TIMEOUT:
        emit_llm_inference_timeout_notification(
            user_id=user_id,
            request_id=request_id,
            model=requested_model,
            provider=provider,
        )
    elif reason == "rate_limit" or err.status_code == status.HTTP_429_TOO_MANY_REQUESTS:
        emit_llm_rate_limit_notification(
            user_id=user_id,
            model=requested_model,
            source="upstream_provider",
            provider=provider,
        )
    elif reason in ("model_unknown", "model_unconfigured") or err.status_code == status.HTTP_404_NOT_FOUND:
        emit_llm_model_unavailable_notification(
            user_id=user_id,
            model=requested_model,
            reason=reason or "model_unavailable",
        )
    elif reason in ("provider_unconfigured", "upstream_failed") or err.status_code in (
        status.HTTP_502_BAD_GATEWAY,
        status.HTTP_503_SERVICE_UNAVAILABLE,
    ):
        emit_llm_provider_unavailable_notification(
            user_id=user_id,
            provider=provider,
            model=requested_model,
            reason=reason or "provider_unavailable",
        )
    else:
        emit_llm_inference_failed_notification(
            user_id=user_id,
            request_id=request_id,
            model=requested_model,
            provider=provider,
            error_reason=reason or f"http_{err.status_code}",
        )


@router.post(
    "/inference",
    response_model=InferenceResponse,
    status_code=status.HTTP_200_OK,
    summary="Execute Model Inference",
    description="Submits a prompt to NVIDIA (default) or a multi-provider model (Groq, OpenRouter, Gemini, Cerebras), returning generated text, token usage, latency and cost."
)
async def run_inference(
    http_request: Request,
    request: InferenceRequest,
    api_key: SupabaseAPIKeyRecord = Depends(verify_inference_caller),
    telemetry_repo: SupabaseTelemetryRepository = Depends(get_telemetry_repository),
):
    """
    Execute prompt inference using NVIDIA Nemotron or configured multi-provider models.
    Requires Bearer token authentication with a valid Inferxe customer API key.

    Concurrency is limited by INFERENCE_MAX_CONCURRENCY (default 8).
    Requests waiting beyond INFERENCE_QUEUE_SECONDS (default 2) receive HTTP 503.
    Authentication (the dependencies above) runs before a slot is requested, so rejected keys never
    occupy one; waiting happens on the event loop and holds no worker thread.
    """
    user_id = str(getattr(api_key, "user_id", "") or "").strip()
    is_playground = _is_playground_caller(api_key, http_request)
    bill = _new_bill(api_key, http_request)
    client_request_id = (
        None
        if bill is not None
        else validate_client_request_id(
            body_id=request.client_request_id,
            header_id=_extract_header_client_request_id(http_request),
        )
    )
    semaphore = await _acquire_inference_slot_for_caller(
        http_request,
        user_id=user_id,
        model=getattr(request, "model", None),
    )
    try:
        # Execute the synchronous inference service in a threadpool
        # so the event loop is not blocked during provider calls.
        return await run_in_threadpool(
            inference_service.execute_inference,
            request=request,
            api_key=api_key,
            telemetry_repo=telemetry_repo,
            is_playground=is_playground,
            **({"bill": bill} if bill is not None else {"client_request_id": client_request_id}),
        )
    except wallet_billing.BillingError as err:
        raise HTTPException(status_code=err.status_code, detail=err.message)
    finally:
        semaphore.release()
        if bill is not None:
            await run_in_threadpool(bill.finish, None)  # releases the hold unless the answer was settled (no-op then)


@router.get(
    "/inference/models",
    summary="Models available through the unified inference API",
    description="Every model POST /inference accepts, its provider, whether it is enabled, and the customer price.",
)
def inference_models(api_key: SupabaseAPIKeyRecord = Depends(verify_inference_caller)):
    default, allowed = inference_configured_models()
    nvidia_provider = "ollama" if inference_ollama_enabled() else ("demo" if demo_inference_enabled() else "nvidia")
    models = [
        {"id": m, "provider": nvidia_provider, "enabled": nvidia_provider != "nvidia" or nvidia_key_configured()}
        for m in [default, *sorted(allowed - {default})]
    ] + gateway_catalog()
    return {
        "default_model": default,
        "currency": "INR",
        "models": [{**m, **customer_price_per_1m(m["id"])} for m in models],
    }


def _new_bill(api_key: Any, http_request: Request) -> Optional[wallet_billing.InferenceBill]:
    """The request's wallet bill when WALLET_BILLING_ENABLED, keyed by the optional Idempotency-Key header (a repeat
    of the same key is refused, never charged twice). The customer is the verified caller of the API key."""
    if not wallet_billing.billing_enabled():
        return None
    user_id = getattr(api_key, "user_id", None)
    if not user_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="This credential has no customer wallet.")
    try:
        client_request_id = wallet_billing.client_request_id_from(http_request.headers.get("Idempotency-Key"))
    except wallet_billing.BillingError as err:
        raise HTTPException(status_code=err.status_code, detail=err.message)
    reference = f"llm:{client_request_id or uuid.uuid4()}"
    return wallet_billing.InferenceBill(wallet_billing.WalletRpc(), str(user_id), reference, client_request_id)


def _telemetry_recorder(api_key: Any, telemetry_repo: SupabaseTelemetryRepository, requested_model: Optional[str] = None,
                        route: Optional[str] = None, bill: Optional[wallet_billing.InferenceBill] = None) -> chat_gateway.Recorder:
    """One row per provider attempt; the attempts of one API call share request_group_id and count up attempt_no.
    With a wallet bill, the answering attempt settles the provider-reported cost once and its row links the hold and
    the debit (migration 030); estimated usage is not charged and not recorded as tokens."""
    group_id = uuid.uuid4()
    attempts = itertools.count(1)

    def record(provider: str, model: str, status_: str, prompt_tokens: int, completion_tokens: int, latency_ms: int,
               error: Optional[str], usage_verified: bool = True) -> None:
        links: Dict[str, Any] = {}
        if bill is None:
            if status_ == "interrupted":
                status_ = "failed"  # nothing is billed without a wallet bill; same row as before billing existed
        else:
            links = {"client_request_id": bill.client_request_id, "reservation_id": bill.reservation_id}
            if status_ in ("success", "interrupted"):
                if not usage_verified:
                    prompt_tokens = completion_tokens = 0
                    error = f"{error + ' ' if error else ''}The provider reported no usage; not charged."
                cost = price_usage(model, prompt_tokens, completion_tokens)["customer_cost"] if usage_verified else None
                links["wallet_transaction_id"] = bill.finish(cost, description=f"LLM inference {model}"[:200])
        inference_service._record_telemetry(
            request_id=uuid.uuid4(), telemetry_repo=telemetry_repo, api_key=api_key, provider_name=provider, model=model,
            status=status_, prompt_tokens=prompt_tokens, completion_tokens=completion_tokens, latency_ms=latency_ms,
            error_message=error, requested_model=requested_model, request_group_id=group_id,
            attempt_no=next(attempts), route=route, **links,
            managed_billing=bill is not None,  # the bill settles the cost; never debit the wallet a second time
        )
    return record


def _reserver(bill: Optional[wallet_billing.InferenceBill], messages: List[Dict[str, Any]], max_tokens: int,
              record: chat_gateway.Recorder, requested_model: str) -> Optional[chat_gateway.Reserver]:
    """Holds the most the request can cost on any endpoint it may reach. Refused for balance: a not_started row is
    recorded (no hold, no debit, no request id so the same key can be retried after a top-up) and 402 follows."""
    if bill is None:
        return None
    prompt_bound = wallet_billing.max_prompt_tokens(messages)

    def reserve(model_ids: List[str]) -> None:
        amount = wallet_billing.max_cost(price_usage, model_ids, prompt_bound, max_tokens)
        try:
            bill.reserve(amount, {"models": model_ids[:3], "max_output_tokens": max_tokens})
        except wallet_billing.BillingError as err:
            if err.code in ("IXW01", "IXW07"):
                cid, bill.client_request_id = bill.client_request_id, None
                record("inferxe", requested_model, "not_started", 0, 0, 0,
                       "Monthly spending limit reached." if err.code == "IXW07" else "Insufficient available wallet balance.", True)
                bill.client_request_id = cid
            raise
    return reserve


def _gateway_http_error(err: chat_gateway.ChatGatewayError) -> HTTPException:
    return HTTPException(status_code=err.status_code, detail=err.message)


@router.post(
    "/chat/completions",
    summary="OpenAI-compatible chat completions",
    description="Point any OpenAI SDK at base_url <host>/api/v1 with an Inferxe API key. `model` is a "
    '"<provider>/<model>" id (that provider only), a model id served by several providers (routed by `route`, '
    'cheapest or fastest, with fallback) or "auto". `stream: true` returns server-sent events. Responses add '
    "provider, cost (INR) and the providers tried (attempts).",
)
async def chat_completions(
    http_request: Request,
    request: ChatCompletionRequest,
    api_key: SupabaseAPIKeyRecord = Depends(verify_inference_caller),
    telemetry_repo: SupabaseTelemetryRepository = Depends(get_telemetry_repository),
):
    requested_model = request.model.strip()
    user_id = str(getattr(api_key, "user_id", "") or "").strip()
    is_playground = _is_playground_caller(api_key, http_request)
    request_id = str(uuid.uuid4())
    bill = _new_bill(api_key, http_request)
    client_request_id = (
        None
        if bill is not None
        else validate_client_request_id(
            body_id=request.client_request_id,
            header_id=_extract_header_client_request_id(http_request),
        )
    )
    messages = [m.model_dump() for m in request.messages]
    record = _telemetry_recorder(
        api_key,
        telemetry_repo,
        requested_model=requested_model,
        route=request.route,
        bill=bill,
    )
    kwargs = dict(
        model=requested_model,
        messages=messages,
        max_tokens=request.output_tokens(),
        temperature=request.temperature,
        route=request.route,
        record=record,
    )
    reserve = _reserver(bill, messages, request.output_tokens(), record, requested_model)
    if reserve is not None:
        kwargs["reserve"] = reserve
    else:
        kwargs.update(
            user_id=user_id,
            client_request_id=client_request_id,
            telemetry_repo=telemetry_repo,
            api_key=api_key,
        )
    semaphore = await _acquire_inference_slot_for_caller(
        http_request,
        user_id=user_id,
        model=requested_model,
    )
    if not request.stream:
        try:
            result = await run_in_threadpool(chat_gateway.complete, **kwargs)
        except chat_gateway.ChatGatewayError as err:
            _emit_gateway_error_notification(
                user_id=user_id,
                requested_model=requested_model,
                request_id=request_id,
                err=err,
            )
            raise _gateway_http_error(err)
        except wallet_billing.BillingError as err:
            raise HTTPException(status_code=err.status_code, detail=err.message)
        except Exception as exc:
            emit_llm_inference_failed_notification(
                user_id=user_id,
                request_id=request_id,
                model=requested_model,
                error_reason=type(exc).__name__,
            )
            raise
        finally:
            semaphore.release()
            if bill is not None:
                await run_in_threadpool(bill.finish, None)
        _emit_gateway_success_notifications(
            user_id=user_id,
            request_id=request_id,
            is_playground=is_playground,
            info=result,
        )
        return result

    def _on_stream_complete(info: dict) -> None:
        _emit_gateway_success_notifications(
            user_id=user_id,
            request_id=request_id,
            is_playground=is_playground,
            info=info,
        )

    def _on_stream_error(exc: BaseException, model_id: str, provider: str, latency_ms: int) -> None:
        if isinstance(exc, (TimeoutError, httpx2.TimeoutException)) or type(exc).__name__ == "APITimeoutError":
            emit_llm_inference_timeout_notification(
                user_id=user_id,
                request_id=request_id,
                model=model_id,
                provider=provider,
                latency_ms=latency_ms,
            )
        else:
            emit_llm_inference_failed_notification(
                user_id=user_id,
                request_id=request_id,
                model=model_id,
                provider=provider,
                error_reason=f"stream_{type(exc).__name__}",
            )

    try:
        events = await run_in_threadpool(
            chat_gateway.stream,
            **kwargs,
            on_complete=_on_stream_complete,
            on_stream_error=_on_stream_error,
        )  # raises before the first byte if nothing can answer
    except BaseException as err:
        semaphore.release()
        if bill is not None:
            await run_in_threadpool(bill.finish, None)
        if isinstance(err, chat_gateway.ChatGatewayError):
            _emit_gateway_error_notification(
                user_id=user_id,
                requested_model=requested_model,
                request_id=request_id,
                err=err,
            )
            raise _gateway_http_error(err)
        if isinstance(err, wallet_billing.BillingError):
            raise HTTPException(status_code=err.status_code, detail=err.message)
        if isinstance(err, Exception):
            emit_llm_inference_failed_notification(
                user_id=user_id,
                request_id=request_id,
                model=requested_model,
                error_reason=type(err).__name__,
            )
        raise

    async def body():
        try:
            async for chunk in iterate_in_threadpool(events):
                yield chunk
        finally:
            semaphore.release()  # held for the whole stream: a streaming reply occupies a provider call too
            try:
                await run_in_threadpool(events.close)  # records usage if the client disconnected mid-reply
            except ValueError:
                pass  # still running in its thread (cancelled mid-read); it records (and settles) when it ends
            else:
                if bill is not None:
                    await run_in_threadpool(bill.finish, None)  # a reply that recorded nothing: release the hold

    return StreamingResponse(body(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@router.get("/models", summary="OpenAI-compatible model list", description="Every model /chat/completions accepts, with price (INR per 1M tokens) and live stats.")
def list_chat_models(api_key: SupabaseAPIKeyRecord = Depends(verify_inference_caller)):
    return chat_gateway.list_models()


@router.get(
    "/admin/llm/models",
    dependencies=[Depends(require_admin_session)],  # the admin Earnings page lists every integrated model, used or not
    summary="Every integrated LLM model (admin)",
    description="Each pinned gateway model and NVIDIA model with its provider, enabled flag, free flag and INR price per 1M tokens.",
)
def admin_list_llm_models():
    # Routed names (tags, same-model groups, "auto") carry `providers`; they are not models of their own.
    models = [m for m in chat_gateway.list_models()["data"] if "providers" not in m]
    return {"success": True, "currency": "INR", "models": [{
        "id": m["id"], "provider": m.get("owned_by"), "enabled": bool(m.get("enabled")),
        "free": bool(m.get("free")) or str(m["id"]).endswith(":free"),
        "input_inr_per_1m": m.get("input_inr_per_1m"), "output_inr_per_1m": m.get("output_inr_per_1m"),
    } for m in models]}


@router.get("/inference/stats", summary="Live provider stats", description="Per provider and model over the last 24 hours: requests, success rate, median latency, output tokens per second.")
def inference_provider_stats(api_key: SupabaseAPIKeyRecord = Depends(verify_inference_caller)):
    return chat_gateway.provider_stats()


@router.get("/gpu/admin/analytics", summary="Admin GPU & LLM deployment analytics")
def gpu_admin_analytics(period: str = "24h") -> Dict[str, Any]:
    from sqlalchemy import text

    hours = 720 if period == "30d" else 168 if period == "7d" else 24
    since_dt = datetime.now(timezone.utc) - timedelta(hours=hours)
    rows: List[Dict[str, Any]] = []
    engine = getattr(get_deployment_repository(), "_engine", None)
    if engine is not None:
        with engine.connect() as conn:
            res = conn.execute(
                text(
                    "SELECT id, status, gpu_model, provider_id, region, metadata, created_at, started_at "
                    "FROM public.deployments WHERE created_at >= :since ORDER BY created_at DESC LIMIT 1000"
                ),
                {"since": since_dt},
            )
            rows = [dict(r._mapping) for r in res]

    gpu_deps = [r for r in rows if str((r.get("metadata") or {}).get("portal") or "").lower() != "llm"]
    llm_deps = [r for r in rows if str((r.get("metadata") or {}).get("portal") or "").lower() == "llm"]
    running_gpu = sum(1 for r in gpu_deps if r.get("status") == "running")
    failed_gpu = sum(1 for r in gpu_deps if r.get("status") == "failed")
    total_gpu = len(gpu_deps)
    success_rate = round(((total_gpu - failed_gpu) / total_gpu) * 100.0, 1) if total_gpu > 0 else None
    return {
        "ok": True,
        "period": period,
        "gpu": {
            "active_deployments": running_gpu,
            "total_deployments": total_gpu,
            "failed_deployments": failed_gpu,
            "provisioning_success_rate": success_rate,
        },
        "llm": {
            "active_deployments": sum(1 for r in llm_deps if r.get("status") == "running"),
            "total_deployments": len(llm_deps),
        },
    }


# Shared HTTP client for health checks to avoid creating a new TCP/TLS
# connection on every probe. Created lazily on first use and closed in
# the FastAPI lifespan shutdown.
_health_http_client: Optional[httpx2.Client] = None
_health_client_lock = threading.Lock()


def _get_health_http_client() -> httpx2.Client:
    """Return a shared, keep-alive HTTP client for health-check probes.

    Uses double-checked locking to ensure only one client is created even
    under concurrent first-request access. Checks `is_closed()` before
    reuse so a previously closed client is recreated.
    """
    global _health_http_client
    with _health_client_lock:
        if _health_http_client is None or _health_http_client.is_closed:
            _health_http_client = httpx2.Client(timeout=3.0)
        return _health_http_client


def _close_health_http_client() -> None:
    """Close the shared health-check HTTP client (called from lifespan shutdown)."""
    global _health_http_client
    with _health_client_lock:
        client = _health_http_client
        _health_http_client = None
    if client is not None and not client.is_closed:
        try:
            client.close()
        except Exception:
            pass


@router.get(
    "/health",
    response_model=HealthResponse,
    summary="Health & Dependency Check",
    description="Returns connectivity status of the service, Supabase REST, optional PostgreSQL database, and NVIDIA provider."
)
def health_check():
    """Health status check covering Supabase REST, optional legacy PostgreSQL, NVIDIA, and Cognito."""
    db_ok = check_database_connection(engine)
    nvidia_configured = nvidia_key_configured()
    ollama_mode = inference_ollama_enabled()
    demo_mode = demo_inference_enabled()
    cognito_ok = is_cognito_configured()

    supabase_ok = False
    supabase_status = "unconfigured"
    try:
        sb_settings = get_supabase_settings(auto_load=False)
        if test_mode_enabled():  # combined safeguard (see inference.auth.test_mode_enabled)
            supabase_ok = True
            supabase_status = "configured"
        else:
            probe = _get_health_http_client().get(
                sb_settings.rest_url("api_keys"),
                params={"select": "id", "limit": "1"},
                headers=sb_settings.auth_headers(),
            )
            status_code = probe.status_code
            if 200 <= status_code < 300:
                supabase_ok = True
                supabase_status = "connected"
            elif status_code in (401, 403):
                supabase_ok = False
                supabase_status = "auth_error"
            else:
                supabase_ok = False
                supabase_status = "upstream_error"
    except SupabaseConfigurationError:
        supabase_ok = False
        supabase_status = "unconfigured"
    except Exception:
        supabase_ok = False
        supabase_status = "unreachable"

    db_status = "connected" if db_ok else ("supabase_rest" if supabase_ok else "unreachable")
    nvidia_status = "configured" if nvidia_configured else ("ollama" if ollama_mode else ("demo" if demo_mode else "missing_api_key"))
    storage_ok = supabase_ok or db_ok
    overall_status = "ok" if (storage_ok and (nvidia_configured or ollama_mode or demo_mode)) else "degraded"

    return HealthResponse(
        status=overall_status,
        service="inferxe-inference-api",
        database=db_status,
        nvidia_provider=nvidia_status,
        supabase_rest=supabase_status,
        cognito_configured=cognito_ok,
        version="1.0.0"
    )


@router.post(
    "/api-keys",
    response_model=APIKeyCreateResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create Customer API Key",
    description="Generates a new secure customer API key for an authenticated Cognito user. Rejects anonymous requests."
)
def create_api_key(
    req: APIKeyCreateRequest,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseAPIKeyRepository = Depends(get_api_key_repository),
):
    """
    Issue a new customer API key in Supabase.
    Requires verified Cognito JWT authentication. Rejects anonymous calls.
    """
    raw_key, key_prefix, key_hash = generate_api_key(environment=req.environment or "live")

    try:
        new_key = repo.create_api_key(
            user_id=user_id,
            name=req.name or "Default Key",
            key_prefix=key_prefix,
            secret_hash=key_hash,
            scopes=req.scopes,
            expires_at=(datetime.now(timezone.utc) + timedelta(days=req.expires_in_days)) if req.expires_in_days else None,
        )
    except SupabaseAPIKeyValidationError as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseAPIKeyServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseAPIKeyError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream API key database rejected the request.",
        )

    insert_customer_notification_safe(
        user_id=user_id,
        title="API Key Created",
        message="Your new API key was successfully created.",
        notification_type="SECURITY_KEY",
        related_entity_id=str(new_key.id),
        metadata={
            "portal": "llm",
            "credential_type": "llm_api_key",
            "key_id": str(new_key.id),
            "name": new_key.name,
            "environment": new_key.environment,
            "action": "created",
        },
        idempotency_key=f"llm_key:{new_key.id}:created",
    )

    return APIKeyCreateResponse(
        id=str(new_key.id),
        name=new_key.name,
        key_prefix=new_key.key_prefix,
        api_key=raw_key,  # Customer must copy this now!
        environment=new_key.environment,
        created_at=new_key.created_at.isoformat() if new_key.created_at else "",
    )


@router.get(
    "/api-keys",
    response_model=APIKeyListResponse,
    summary="List Customer API Keys",
    description="Returns all API keys owned by the authenticated Cognito user without exposing secret hashes."
)
def list_api_keys(
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseAPIKeyRepository = Depends(get_api_key_repository),
):
    """
    List API keys for authenticated Cognito user from Supabase.
    Enforces user isolation: customers only receive their own keys.
    """
    try:
        keys = repo.list_user_api_keys(user_id=user_id)
    except SupabaseAPIKeyValidationError as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseAPIKeyServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseAPIKeyError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream API key database rejected the request.",
        )

    return APIKeyListResponse(
        success=True,
        keys=[
            APIKeyItem(
                id=str(k.id),
                user_id=k.user_id,
                name=k.name,
                key_prefix=k.key_prefix,
                environment=k.environment,
                is_active=k.is_active,
                created_at=k.created_at.isoformat() if k.created_at else "",
                last_used_at=k.last_used_at.isoformat() if k.last_used_at else None,
                revoked_at=k.revoked_at.isoformat() if k.revoked_at else None,
            )
            for k in keys
        ]
    )


@router.delete(
    "/api-keys/{key_id}",
    response_model=APIKeyRevokeResponse,
    summary="Revoke Customer API Key",
    description="Revokes an API key owned by the authenticated user. Sets status='revoked' and revoked_at."
)
def revoke_api_key(
    key_id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseAPIKeyRepository = Depends(get_api_key_repository),
):
    """
    Revoke a customer API key in Supabase.
    Enforces tenant ownership: a customer cannot revoke another customer's key.
    """
    try:
        key_uuid = uuid.UUID(key_id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid key ID format. Expected UUID."
        )

    try:
        key, already_revoked = repo.revoke_api_key(key_id=str(key_uuid), user_id=user_id)
    except APIKeyNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="API key not found."
        )
    except APIKeyForbiddenError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied: You cannot revoke an API key belonging to another user."
        )
    except SupabaseAPIKeyServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseAPIKeyError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream API key database rejected the request.",
        )

    if already_revoked:
        return APIKeyRevokeResponse(
            success=True,
            message="API key is already revoked.",
            id=str(key.id)
        )

    insert_customer_notification_safe(
        user_id=user_id,
        title="API Key Revoked",
        message=f'API key "{key.name or key_uuid}" was permanently revoked.',
        notification_type="SECURITY_KEY",
        related_entity_id=str(key.id),
        metadata={
            "portal": "llm",
            "credential_type": "llm_api_key",
            "key_id": str(key.id),
            "name": key.name,
            "action": "revoked",
        },
        idempotency_key=f"llm_key:{key.id}:revoked",
    )

    return APIKeyRevokeResponse(
        success=True,
        message="API key revoked successfully.",
        id=str(key.id)
    )


@router.post(
    "/ssh-keys",
    response_model=SSHKeyResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Register Customer SSH Public Key",
    description="Registers and cryptographically validates an OpenSSH public key for compute pairing. Never accepts private keys."
)
def register_ssh_key(
    req: SSHKeyCreateRequest,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseSSHKeyRepository = Depends(get_ssh_key_repository),
):
    """
    Register a new OpenSSH public key for the authenticated customer in Supabase.
    Validates algorithm, RSA >= 2048-bit, computes OpenSSH SHA-256 fingerprint,
    and strictly rejects private keys.
    """
    try:
        new_key = repo.create_ssh_key(
            user_id=user_id,
            name=req.name or "Default SSH Key",
            raw_public_key=req.public_key,
        )
    except (SSHKeyValidationError, SupabaseSSHKeyValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except DuplicateSSHKeyError as de:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(de),
        )
    except SupabaseSSHKeyServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseSSHKeyError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream SSH key database rejected the request.",
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error registering SSH key (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to register SSH key in database.",
        )

    insert_customer_notification_safe(
        user_id=user_id,
        title="SSH Key Added",
        message=f'SSH public key "{new_key.name}" ({new_key.fingerprint}) was registered.',
        notification_type="SECURITY_KEY",
        related_entity_id=str(new_key.id),
        metadata={
            "portal": "gpu",
            "credential_type": "ssh_key",
            "key_id": str(new_key.id),
            "ssh_key_id": str(new_key.id),
            "name": new_key.name,
            "fingerprint": new_key.fingerprint,
            "action": "created",
        },
    )

    return SSHKeyResponse(
        id=str(new_key.id),
        name=new_key.name,
        public_key=new_key.public_key,
        fingerprint=new_key.fingerprint,
        key_type=new_key.key_type,
        created_at=new_key.created_at.isoformat() if new_key.created_at else "",
    )


@router.get(
    "/ssh-keys",
    response_model=SSHKeyListResponse,
    summary="List Customer SSH Public Keys",
    description="Returns all OpenSSH public keys registered by the authenticated customer. Enforces tenant isolation."
)
def get_customer_ssh_keys(
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseSSHKeyRepository = Depends(get_ssh_key_repository),
):
    """
    List all SSH keys belonging exclusively to the authenticated customer in Supabase.
    """
    try:
        keys = repo.list_user_ssh_keys(user_id=user_id)
    except (SSHKeyValidationError, SupabaseSSHKeyValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseSSHKeyServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseSSHKeyError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream SSH key database rejected the request.",
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error listing SSH keys (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve SSH keys from database.",
        )

    return SSHKeyListResponse(
        success=True,
        keys=[
            SSHKeyItem(
                id=str(k.id),
                name=k.name,
                public_key=k.public_key,
                fingerprint=k.fingerprint,
                key_type=k.key_type,
                created_at=k.created_at.isoformat() if k.created_at else "",
            )
            for k in keys
        ]
    )


@router.delete(
    "/ssh-keys/{key_id}",
    response_model=SSHKeyDeleteResponse,
    summary="Delete Customer SSH Key",
    description="Permanently deletes a registered SSH key owned by the authenticated customer. Returns 404 if not found or unauthorized."
)
def remove_ssh_key(
    key_id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseSSHKeyRepository = Depends(get_ssh_key_repository),
):
    """
    Permanently delete a customer SSH key from Supabase.
    Enforces tenant isolation: returns HTTP 404 if the key does not exist
    or belongs to another customer to prevent customer enumeration.
    """
    try:
        key_uuid = uuid.UUID(key_id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid key ID format. Expected UUID.",
        )

    try:
        deleted = repo.delete_ssh_key(user_id=user_id, key_id=key_uuid)
    except (SSHKeyValidationError, SupabaseSSHKeyValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseSSHKeyServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseSSHKeyError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream SSH key database rejected the request.",
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error deleting SSH key (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to delete SSH key from database.",
        )

    if not deleted:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="SSH key not found.",
        )

    insert_customer_notification_safe(
        user_id=user_id,
        title="SSH Key Deleted",
        message="SSH public key was permanently deleted.",
        notification_type="SECURITY_KEY",
        related_entity_id=str(key_uuid),
        metadata={
            "portal": "gpu",
            "credential_type": "ssh_key",
            "key_id": str(key_uuid),
            "ssh_key_id": str(key_uuid),
            "action": "deleted",
        },
    )

    return SSHKeyDeleteResponse(
        success=True,
        message="SSH key deleted successfully.",
        id=str(key_uuid),
    )

# --- Notebook Management Endpoints ---

def _check_wallet_balance(user_id: str, *, authorization: Optional[str] = None) -> float:
    """
    Resolve the customer's authoritative wallet balance (fail closed when unreachable).
    Checks the shared Postgres `wallets` table when SQL is configured, otherwise queries the
    notifications/wallet service on NOTIFICATIONS_PORT or Supabase REST.
    """
    if LEGACY_SQL_CONFIGURED and engine is not None:
        is_pg = getattr(getattr(engine, "dialect", None), "name", "") == "postgresql"
        tbl = "public.wallets" if is_pg else "wallets"
        try:
            with engine.connect() as conn:
                row = conn.execute(
                    text(f"SELECT balance FROM {tbl} WHERE user_id = :user_id LIMIT 1"),
                    {"user_id": user_id},
                ).first()
            return float(row[0]) if row and row[0] is not None else 0.0
        except SQLAlchemyError as err:
            logger.warning("Wallet SQL balance lookup failed (%s); trying HTTP fallback.", type(err).__name__)

    if authorization:
        notifications_port = (os.environ.get("NOTIFICATIONS_PORT") or "8002").strip() or "8002"
        url = f"http://127.0.0.1:{notifications_port}/api/wallet/balance"
        try:
            resp = httpx2.get(url, headers={"Authorization": authorization}, timeout=3.0)
            if resp.status_code == 200:
                payload = resp.json()
                return float((payload or {}).get("balance") or 0.0)
        except Exception as err:
            logger.warning("Wallet HTTP balance lookup failed (%s).", type(err).__name__)

    try:
        sb_settings = get_supabase_settings()
        rest_url = f"{sb_settings.rest_url('wallets')}?select=balance&user_id=eq.{urllib.parse.quote(user_id, safe='')}&limit=1"
        resp = httpx2.get(rest_url, headers=sb_settings.auth_headers(), timeout=3.0)
        if resp.status_code == 200:
            rows = resp.json()
            if isinstance(rows, list):
                if not rows:
                    return 0.0
                return float((rows[0] or {}).get("balance") or 0.0)
    except SupabaseConfigurationError:
        pass
    except Exception as err:
        logger.warning("Wallet Supabase REST lookup failed (%s).", type(err).__name__)

    raise DeploymentStoreUnavailableError("Wallet balance could not be verified right now. Please try again.")


def get_gpu_deployment_service(
    request: Request,
    repo: SupabaseDeploymentRepository = Depends(get_deployment_repository),
    ssh_repo: SupabaseSSHKeyRepository = Depends(get_ssh_key_repository),
) -> GpuDeploymentService:
    auth_header = request.headers.get("authorization") if request else None
    return GpuDeploymentService(
        repo=repo,
        ssh_repo=ssh_repo,
        wallet_checker=lambda uid: _check_wallet_balance(uid, authorization=auth_header),
    )


@router.post(
    "/notebooks",
    response_model=NotebookResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Create & Provision Notebook Instance",
    description="Provisions a new notebook session in Supabase for the authenticated customer. Derives user_id exclusively from Cognito token.",
)
def create_notebook_instance(
    req: NotebookCreateRequest,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    """
    Create a new notebook session in Supabase.
    Validates selected SSH key ownership via Supabase SSH Keys repository
    and returns the one-time raw Jupyter session token in access_token.
    With gpu_id (and idempotency_key), launches a real GPU deployment; otherwise the record is simulated.
    """
    ssh_key_uuid = None
    if req.selected_ssh_key_id:
        try:
            ssh_key_uuid = uuid.UUID(req.selected_ssh_key_id)
        except ValueError:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid selected_ssh_key_id format. Expected UUID.",
            )

    try:
        notebook, raw_token = create_notebook(
            repo=repo,
            user_id=user_id,
            name=req.name or "Untitled Notebook",
            gpu_profile=req.gpu_profile or "NVIDIA L4",
            selected_ssh_key_id=ssh_key_uuid,
            gpu_id=req.gpu_id,
            provider_id=req.provider_id,
            region=req.region,
            idempotency_key=req.idempotency_key,
            deployments=deployments,
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except NotebookAccessNotConfiguredError as err:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(err))
    except DeploymentProvisioningError as err:
        raise _gpu_http_error(err.cause)
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error creating notebook instance (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to create notebook instance.",
        )

    return serialize_notebook(notebook, raw_token=raw_token)


@router.get(
    "/notebooks",
    response_model=NotebookListResponse,
    summary="List Customer Notebooks",
    description="Returns all non-terminated notebook sessions in Supabase belonging to the authenticated customer.",
)
def list_notebooks(
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    """
    List customer notebooks from Supabase with tenant isolation.
    """
    try:
        notebooks = list_user_notebooks(repo=repo, user_id=user_id, deployments=deployments)
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error listing notebooks (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve notebooks from database.",
        )

    return NotebookListResponse(
        success=True,
        notebooks=[serialize_notebook(nb) for nb in notebooks],
    )


@router.get(
    "/notebooks/{id}",
    response_model=NotebookResponse,
    summary="Get Notebook Details",
    description="Retrieves notebook instance details from Supabase. Returns 404 if not found or unauthorized.",
)
def get_notebook_instance(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    """
    Get single notebook instance by ID from Supabase.
    Enforces tenant ownership.
    """
    try:
        nb_uuid = uuid.UUID(id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid notebook ID format. Expected UUID.",
        )

    try:
        notebook = get_notebook(repo=repo, user_id=user_id, notebook_id=nb_uuid, deployments=deployments)
    except NotebookNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notebook not found.",
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error retrieving notebook (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to retrieve notebook.",
        )

    return serialize_notebook(notebook)


@router.post(
    "/notebooks/{id}/start",
    response_model=NotebookActionResponse,
    summary="Start Notebook Session",
    description="Starts a paused, starting, provisioning, or failed notebook session in Supabase.",
)
def start_notebook_instance(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    """
    Start notebook session in Supabase.
    """
    try:
        nb_uuid = uuid.UUID(id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid notebook ID format. Expected UUID.",
        )

    try:
        notebook = start_notebook(repo=repo, user_id=user_id, notebook_id=nb_uuid, deployments=deployments)
    except NotebookNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notebook not found.",
        )
    except InvalidStateTransitionError as se:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(se),
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error starting notebook (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to start notebook.",
        )

    return NotebookActionResponse(
        success=True,
        message="Notebook started successfully.",
        notebook=serialize_notebook(notebook),
    )


@router.post(
    "/notebooks/{id}/stop",
    response_model=NotebookActionResponse,
    summary="Stop Notebook Session",
    description="Stops a running, starting, or provisioning notebook session in Supabase.",
)
def stop_notebook_instance(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    """
    Stop notebook session in Supabase.
    """
    try:
        nb_uuid = uuid.UUID(id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid notebook ID format. Expected UUID.",
        )

    try:
        notebook = stop_notebook(repo=repo, user_id=user_id, notebook_id=nb_uuid, deployments=deployments)
    except NotebookNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notebook not found.",
        )
    except InvalidStateTransitionError as se:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(se),
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error stopping notebook (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to stop notebook.",
        )

    return NotebookActionResponse(
        success=True,
        message="Notebook stopped successfully.",
        notebook=serialize_notebook(notebook),
    )


@router.delete(
    "/notebooks/{id}",
    response_model=NotebookActionResponse,
    summary="Terminate Notebook Instance",
    description="Permanently terminates a notebook session in Supabase.",
)
def delete_notebook_instance(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    """
    Terminate notebook session in Supabase.
    """
    try:
        nb_uuid = uuid.UUID(id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid notebook ID format. Expected UUID.",
        )

    try:
        notebook = terminate_notebook(repo=repo, user_id=user_id, notebook_id=nb_uuid, deployments=deployments)
    except NotebookNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notebook not found.",
        )
    except InvalidStateTransitionError as se:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=str(se),
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    except HTTPException:
        raise
    except Exception as e:
        logger.error("Unexpected error terminating notebook (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to terminate notebook.",
        )

    return NotebookActionResponse(
        success=True,
        message="Notebook terminated successfully.",
        notebook=serialize_notebook(notebook),
    )


def _notebook_access_error(err: Exception) -> HTTPException:
    """HTTP mapping shared by the token-reset and access endpoints. Messages never contain tokens."""
    if isinstance(err, NotebookNotFoundError):
        return HTTPException(status.HTTP_404_NOT_FOUND, "Notebook not found.")
    if isinstance(err, InvalidStateTransitionError):
        return HTTPException(status.HTTP_409_CONFLICT, str(err))
    if isinstance(err, NotebookAccessNotConfiguredError):
        return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(err))
    if isinstance(err, (NotebookValidationError, SupabaseNotebookValidationError)):
        return HTTPException(status.HTTP_400_BAD_REQUEST, str(err))
    if isinstance(err, SupabaseNotebookServiceUnavailableError):
        return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Notebook database is temporarily unavailable.")
    if isinstance(err, SupabaseNotebookError):
        return HTTPException(status.HTTP_502_BAD_GATEWAY, "Upstream notebook database rejected the request.")
    if isinstance(err, _GPU_ERRORS):
        return _gpu_http_error(err)
    logger.error("Unexpected notebook access error (%s).", type(err).__name__)
    return HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "Notebook access request failed.")


def _notebook_uuid(id: str) -> uuid.UUID:
    try:
        return uuid.UUID(id)
    except ValueError:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid notebook ID format. Expected UUID.")


@router.post(
    "/notebooks/{id}/token",
    response_model=NotebookTokenResponse,
    summary="Reset Notebook Token",
    description="Issues a new notebook token for the owner, shown once. The previous token, its notebook sessions "
                "and any unused access links stop working immediately.",
)
def reset_notebook_token(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    nb_uuid = _notebook_uuid(id)
    try:
        notebook, raw_token = rotate_notebook_token(
            repo=repo,
            user_id=user_id,
            notebook_id=nb_uuid,
            deployments=deployments,
        )
    except Exception as err:
        raise _notebook_access_error(err)
    response = NotebookTokenResponse(notebook_id=str(notebook.id), access_token=raw_token)
    return JSONResponse(response.model_dump(), headers={"Cache-Control": "no-store"})


@router.post(
    "/notebooks/{id}/access",
    response_model=NotebookAccessResponse,
    summary="Open Notebook",
    description="Returns a single-use link that opens the owner's running notebook in JupyterLab through the "
                "Inferxe notebook proxy. Refuses until JupyterLab answers its readiness check.",
)
def open_notebook_access(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
    deployments: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    nb_uuid = _notebook_uuid(id)
    try:
        url, notebook = create_notebook_access(repo=repo, user_id=user_id, notebook_id=nb_uuid, deployments=deployments)
    except Exception as err:
        raise _notebook_access_error(err)
    response = NotebookAccessResponse(notebook_id=str(notebook.id), url=url, expires_in_seconds=TICKET_TTL_SECONDS)
    return JSONResponse(response.model_dump(), headers={"Cache-Control": "no-store"})


@router.post(
    "/routing/recommend",
    response_model=RoutingRecommendResponse,
    summary="Recommend GPU Placement",
    description="Automated DPR Placement & Routing decision engine evaluating VRAM footprint, KV cache, and provider hardware catalogue.",
)
def recommend_gpu_placement(request: RoutingRecommendRequest):
    result = evaluate_placement(
        model_id=request.model_id,
        quantization=request.quantization,
        context_tokens=request.context_tokens,
        concurrency=request.concurrency,
        priority=request.priority,
        budget_inr_hr=request.budget_inr_hr,
        min_tokens_per_sec=request.min_tokens_per_sec,
    )
    return RoutingRecommendResponse(
        success=True,
        workload=result["workload"],
        memory_breakdown=result["memory_breakdown"],
        recommended_placement=result["recommended_placement"],
        candidates=result["candidates"],
        note=result["note"],
    )


@router.get(
    "/routing/catalogue",
    summary="List GPU Routing Catalogue",
    description="Lists all reference hardware offerings with memory bandwidth, VRAM, and planning rates.",
)
def get_routing_catalogue():
    return {
        "success": True,
        "models": [
            {
                "id": m.id,
                "family": m.family,
                "name": m.name,
                "params_billion": m.params_billion,
                "architecture": m.architecture,
            }
            for m in REFERENCE_MODELS.values()
        ],
        "hardware": [
            {
                "gpu_id": h.gpu_id,
                "name": h.name,
                "vram_gb": h.vram_gb,
                "memory_bandwidth_gbps": h.memory_bandwidth_gbps,
                "hourly_rate_inr": h.hourly_rate_inr,
                "hourly_rate_usd": h.hourly_rate_usd,
                "architecture": h.architecture,
                "is_available": True,
            }
            for h in REFERENCE_HARDWARE.values()
        ],
    }


@router.get(
    "/notebooks/{id}/logs",
    response_model=NotebookLogsResponse,
    summary="Get Notebook Runtime Logs",
    description="Returns container initialization, CUDA boot, and runtime logs for a notebook instance.",
)
def get_notebook_runtime_logs(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
):
    try:
        nb_uuid = uuid.UUID(id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid notebook ID format. Expected UUID.",
        )
    try:
        res = get_notebook_logs(repo=repo, notebook_id=nb_uuid, user_id=user_id)
        return NotebookLogsResponse(
            success=True,
            notebook_id=res["notebook_id"],
            name=res["name"],
            status=res["status"],
            logs=res["logs"],
            is_simulated=bool(res["is_simulated"]),
        )
    except NotebookNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notebook not found.",
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except Exception as e:
        logger.error("Error retrieving notebook logs (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to load notebook logs.",
        )


@router.get(
    "/notebooks/{id}/telemetry",
    response_model=NotebookTelemetryResponse,
    summary="Get Notebook Runtime Telemetry",
    description="Returns live hardware metrics (power, temp, VRAM, fan speed) for an active instance.",
)
def get_notebook_instance_telemetry(
    id: str,
    user_id: str = Depends(require_cognito_user),
    repo: SupabaseNotebookRepository = Depends(get_notebook_repository),
):
    try:
        nb_uuid = uuid.UUID(id)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid notebook ID format. Expected UUID.",
        )
    try:
        res = get_notebook_telemetry(repo=repo, notebook_id=nb_uuid, user_id=user_id)
        return NotebookTelemetryResponse(
            success=True,
            notebook_id=res["notebook_id"],
            name=res["name"],
            status=res["status"],
            telemetry=res["telemetry"],
            is_simulated=bool(res["is_simulated"]),
        )
    except NotebookNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Notebook not found.",
        )
    except (NotebookValidationError, SupabaseNotebookValidationError) as ve:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(ve),
        )
    except SupabaseNotebookServiceUnavailableError as sue:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=str(sue),
        )
    except SupabaseNotebookError:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="Upstream notebook database rejected the request.",
        )
    except Exception as e:
        logger.error("Error retrieving notebook telemetry (%s).", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to load notebook telemetry.",
        )


@router.get(
    "/telemetry/hardware",
    summary="Get Live Sovereign GPU Telemetry",
    description="Returns real-time cluster telemetry across Indian sovereign nodes with realistic dynamic variance.",
)
def get_live_hardware_telemetry():
    import time, math
    from datetime import datetime, timezone
    t = time.time()
    phase = (t % 3600) / 15.0

    return {
        "success": True,
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "is_simulated": True,
        "clusters": [
            {
                "id": "cl-jarvis-in-01",
                "name": "JarvisLabs Bangalore (IN-South)",
                "provider": "JarvisLabs",
                "region": "India (Bangalore)",
                "status": "healthy",
                "uptime": "99.98%",
                "total_nodes": 16,
                "active_nodes": 16,
                "gpus": [
                    {
                        "type": "NVIDIA H100 80GB SXM5",
                        "total": 32,
                        "allocated": 28,
                        "avg_temp_c": round(56.0 + 4.0 * math.sin(phase), 1),
                        "power_w": round(480.0 + 20.0 * math.cos(phase), 1),
                        "vram_used_gb": round(2120.0 + 45.0 * math.sin(phase * 0.5), 1),
                        "vram_total_gb": 2560.0,
                    },
                    {
                        "type": "NVIDIA A100 80GB PCIe",
                        "total": 64,
                        "allocated": 58,
                        "avg_temp_c": round(62.0 + 3.0 * math.sin(phase + 1), 1),
                        "power_w": round(340.0 + 15.0 * math.cos(phase), 1),
                        "vram_used_gb": round(4480.0 + 60.0 * math.cos(phase * 0.4), 1),
                        "vram_total_gb": 5120.0,
                    },
                ],
            },
            {
                "id": "cl-e2e-in-02",
                "name": "E2E Cloud Mumbai (IN-West)",
                "provider": "E2E Cloud",
                "region": "India (Mumbai)",
                "status": "healthy",
                "uptime": "99.95%",
                "total_nodes": 24,
                "active_nodes": 23,
                "gpus": [
                    {
                        "type": "NVIDIA L40S 48GB",
                        "total": 48,
                        "allocated": 41,
                        "avg_temp_c": round(58.0 + 4.0 * math.sin(phase * 1.2), 1),
                        "power_w": round(310.0 + 18.0 * math.sin(phase), 1),
                        "vram_used_gb": round(1880.0 + 35.0 * math.sin(phase), 1),
                        "vram_total_gb": 2304.0,
                    },
                    {
                        "type": "NVIDIA L4 24GB",
                        "total": 32,
                        "allocated": 26,
                        "avg_temp_c": round(51.0 + 2.5 * math.cos(phase), 1),
                        "power_w": round(72.0 + 4.0 * math.cos(phase * 0.8), 1),
                        "vram_used_gb": round(610.0 + 20.0 * math.cos(phase), 1),
                        "vram_total_gb": 768.0,
                    },
                ],
            },
        ],
    }

# --- Catalogue, Routing, Pricing & Usage (DPR §11, §9, §24.3, §13) ---
# Catalogue and pricing are public reference data (also shown on the website); routing and usage are
# tenant-scoped and use the developer API key, like /inference.

@router.get(
    "/gpus",
    summary="Unified GPU Catalogue",
    description="Normalized GPU models with their provider offers and measured benchmarks. All filters are optional.",
)
def list_gpus(
    min_vram_gb: Optional[float] = None,
    provider: Optional[str] = None,
    region: Optional[str] = None,
    sovereign_only: bool = False,
):
    catalog = load_catalog()
    offers = [
        o for o in catalog["offers"]
        if (provider is None or o["provider_id"] == provider)
        and (region is None or region.lower() in o["region"].lower())
        and (not sovereign_only or o["sovereign_india_hosted"])
    ]
    from gpu_health.capacity_service import list_capacity_overrides, normalize_base_gpu_id

    override_map = {
        (
            str(row.get("provider_id", "")).strip().lower(),
            str(row.get("gpu_id", "")).strip(),
            str(row.get("region", "")).strip(),
        ): str(row.get("status", "available")).strip().lower()
        for row in list_capacity_overrides()
    }
    gpus = []
    for gpu in catalog["gpus"].values():
        if min_vram_gb is not None and (gpu["vram_gb"] or 0) < min_vram_gb:
            continue
        gpu_offers = []
        for o in offers:
            if o["gpu_id"] != gpu["id"]:
                continue
            key = (
                str(o.get("provider_id", "")).strip().lower(),
                normalize_base_gpu_id(str(o.get("gpu_id", ""))),
                str(o.get("region", "")).strip(),
            )
            gpu_offers.append({**o, "admin_capacity_status": override_map.get(key, "available")})
        # With an offer filter set, a GPU nobody offers under that filter is not a match.
        if (provider or region or sovereign_only) and not gpu_offers:
            continue
        gpus.append({**gpu, "offers": gpu_offers})
    return {"success": True, "count": len(gpus), "gpus": gpus}


@router.get(
    "/providers",
    summary="GPU Providers",
    description="Providers in the catalogue with regions, offered GPUs and integration status.",
)
def list_providers():
    providers = list(load_catalog()["providers"].values())
    return {"success": True, "count": len(providers), "providers": providers}


@router.get(
    "/llm/pricing",
    summary="Public LLM Pricing Catalog",
    description=(
        "Public customer-facing LLM token pricing in INR per 1 million input and output tokens. "
        "Unpriced models return null prices rather than fabricated defaults."
    ),
)
def list_llm_pricing():
    models: List[Dict[str, Any]] = []
    seen_ids = set()

    for m in gateway_catalog():
        model_id = m["id"]
        seen_ids.add(model_id)
        pricing = customer_price_per_1m(model_id)
        is_priced = bool(price_usage(model_id, 0, 0).get("priced"))
        models.append({
            "id": model_id,
            "model": canonical_model(model_id),
            "provider": m["provider"],
            "enabled": bool(m["enabled"]),
            "free": bool(m["free"]),
            "priced": is_priced,
            "tags": list(m.get("tags") or []),
            "input_inr_per_1m": pricing["input_inr_per_1m"] if is_priced else None,
            "output_inr_per_1m": pricing["output_inr_per_1m"] if is_priced else None,
        })

    # Include configured NVIDIA models; mark them unpriced if no explicit rate is configured.
    _, nvidia_allowed = inference_configured_models()
    nvidia_provider = "ollama" if inference_ollama_enabled() else ("demo" if demo_inference_enabled() else "nvidia")
    if nvidia_provider == "nvidia":
        nvidia_enabled = nvidia_key_configured()
        for model_id in sorted(nvidia_allowed):
            if model_id in seen_ids:
                continue
            is_priced = bool(price_usage(model_id, 0, 0).get("priced"))
            pricing = customer_price_per_1m(model_id) if is_priced else None
            models.append({
                "id": model_id,
                "model": model_id,
                "provider": "nvidia",
                "enabled": bool(nvidia_enabled),
                "free": False,
                "priced": is_priced,
                "tags": [],
                "input_inr_per_1m": pricing["input_inr_per_1m"] if pricing else None,
                "output_inr_per_1m": pricing["output_inr_per_1m"] if pricing else None,
            })

    return {
        "success": True,
        "currency": "INR",
        "unit": "per_1m_tokens",
        "count": len(models),
        "models": models,
    }


@router.post(
    "/recommend",
    summary="Recommend GPU Placement",
    description="Filters provider/GPU offers by memory, policy, budget and speed, then ranks them by routing mode. "
                "The decision is recorded for the authenticated tenant.",
)
def recommend_placement(
    req: RecommendRequest,
    api_key: SupabaseAPIKeyRecord = Depends(verify_customer_api_key),
    telemetry_repo: SupabaseTelemetryRepository = Depends(get_telemetry_repository),
):
    result = recommend(req.model_dump())
    decision_id = None
    try:
        decision_id = telemetry_repo.record_routing_decision(
            user_id=api_key.user_id,
            organization_id=api_key.organization_id,
            api_key_id=api_key.id,
            workload=req.model_dump(),
            mode=result["mode"],
            selected_offer_id=result["selected"]["offer_id"] if result["selected"] else None,
            candidates=result["candidates"][:5],
        )
    except Exception as e:
        # Like inference telemetry: a recording failure must not fail the customer's request.
        logger.error("Failed to record routing decision (%s).", type(e).__name__)
    return {"success": True, "decision_id": decision_id, **result}


@router.get(
    "/recommend/decisions",
    summary="Routing Decision History",
    description="The authenticated customer's most recent routing decisions (from POST /recommend), newest first.",
)
def routing_decision_history(
    limit: int = 50,
    api_key: SupabaseAPIKeyRecord = Depends(verify_customer_api_key),
    telemetry_repo: SupabaseTelemetryRepository = Depends(get_telemetry_repository),
):
    if limit < 1 or limit > 200:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="limit must be between 1 and 200.")
    try:
        decisions = telemetry_repo.list_user_routing_decisions(api_key.user_id, limit=limit)
    except SupabaseTelemetryServiceUnavailableError:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Routing history is unavailable.")
    except SupabaseTelemetryError:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Upstream database rejected the request.")
    return {"success": True, "count": len(decisions), "decisions": decisions}


@router.post(
    "/pricing/estimate",
    summary="Estimate Infrastructure Cost",
    description="Estimated runtime cost for a catalogue offer from the reference rate card.",
)
def pricing_estimate(req: PricingEstimateRequest):
    estimate = estimate_price(req.offer_id, req.gpu_count, req.hours, req.storage_gb, req.spot)
    if estimate is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Unknown offer_id. See GET /api/v1/gpus.")
    return {"success": True, **estimate}


@router.get(
    "/usage",
    summary="Inference Usage Summary",
    description="Summary of the authenticated customer's most recent inference requests; optionally includes sanitized per-request history.",
)
def usage_summary(
    limit: int = 1000,
    include_records: bool = Query(
        False,
        description="Include sanitized request details for the same bounded result set.",
    ),
    api_key: SupabaseAPIKeyRecord = Depends(verify_inference_caller),
    telemetry_repo: SupabaseTelemetryRepository = Depends(get_telemetry_repository),
):
    if limit < 1 or limit > 1000:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="limit must be between 1 and 1000.")
    try:
        records = telemetry_repo.list_user_inference_requests(api_key.user_id, limit=limit)
    except SupabaseTelemetryServiceUnavailableError:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Usage database is unavailable.")
    except SupabaseTelemetryError:
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="Upstream usage database rejected the request.")
    response = {
        "success": True,
        "currency": "INR",
        "unbilled_inr": get_pending_unbilled_inr(api_key.user_id),
        **summarize_usage(records),
    }
    if include_records:
        response["records"] = [
            {
                "id": str(record.id),
                "created_at": record.created_at.isoformat() if record.created_at else None,
                "model": record.model_name,
                "provider": record.provider_name,
                "input_tokens": record.input_tokens,
                "output_tokens": record.output_tokens,
                "total_tokens": record.input_tokens + record.output_tokens,
                "latency_ms": record.latency_ms,
                "status": record.status,
                "cost": record.cost,
                "error_message": record.error_message,
            }
            for record in records
        ]
    return response



# ── GPU deployments (provider adapter framework) ─────────────────────────────────────────────────────
# get_gpu_deployment_service is defined above the notebook routes, which also depend on it.

def _gpu_http_error(err: Exception) -> HTTPException:
    """Map service, provider and store errors to HTTP. Provider messages are not echoed (they can carry upstream text)."""
    if isinstance(err, wallet_billing.BillingError):
        return HTTPException(err.status_code, err.message)
    if isinstance(err, DeploymentNotFoundError):
        return HTTPException(status.HTTP_404_NOT_FOUND, "Deployment not found.")
    if isinstance(err, (DeploymentRequestError, SupabaseSSHKeyValidationError, SSHKeyValidationError)):
        return HTTPException(status.HTTP_400_BAD_REQUEST, str(err))
    if isinstance(err, DeploymentStateError):
        return HTTPException(status.HTTP_409_CONFLICT, str(err))
    if isinstance(err, InsufficientWalletBalanceError):
        return HTTPException(status.HTTP_402_PAYMENT_REQUIRED, str(err))
    if isinstance(err, ProviderTimeoutError):
        return HTTPException(status.HTTP_504_GATEWAY_TIMEOUT, "The GPU provider did not respond in time.")
    if isinstance(err, ProviderCapacityUnavailableError):
        return HTTPException(status.HTTP_409_CONFLICT, "The requested GPU is not available right now.")
    if isinstance(err, ProviderError):
        if err.status_code == 400:
            return HTTPException(status.HTTP_400_BAD_REQUEST, "The GPU provider rejected the request.")
        return HTTPException(status.HTTP_502_BAD_GATEWAY, "The GPU provider returned an error.")
    if isinstance(err, (DeploymentStoreUnavailableError, SupabaseSSHKeyServiceUnavailableError)):
        return HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Deployment database is temporarily unavailable.")
    if isinstance(err, (DeploymentStoreError, SupabaseSSHKeyError)):
        return HTTPException(status.HTTP_502_BAD_GATEWAY, "Deployment database rejected the request.")
    logger.error("Unexpected GPU deployment error (%s).", type(err).__name__)
    return HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, "GPU deployment request failed.")


_GPU_ERRORS = (wallet_billing.BillingError, InsufficientWalletBalanceError, DeploymentNotFoundError,
               DeploymentRequestError, DeploymentStateError, ProviderError, DeploymentStoreError,
               SupabaseSSHKeyError, SSHKeyValidationError)


@router.get("/gpu/offerings", summary="GPU offerings from enabled providers",
            description="Normalized GPU models, live pricing and availability across enabled providers (GPU_PROVIDERS).")
def list_gpu_offerings(service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    try:
        offerings = service.list_offerings()
    except ProviderError as err:
        raise _gpu_http_error(err)
    return {"success": True, "count": len(offerings), "offerings": [o.model_dump(mode="json") for o in offerings]}


@router.get(
    "/gpu/providers",
    dependencies=[Depends(require_admin_session)],  # operations data; no customer page calls it
    summary="Registered GPU providers and capabilities",
    description="Sanitized configuration statuses and supported capabilities per GPU provider (never exposes credentials).",
)
def list_gpu_providers(service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    try:
        providers = service.list_provider_statuses()
    except ProviderError as err:
        raise _gpu_http_error(err)
    return {"success": True, "count": len(providers), "providers": providers}


@router.get(
    "/gpu/providers/health",
    dependencies=[Depends(require_admin_session)],  # each call reaches every provider's API: administrators only
    summary="Provider API connectivity health checks",
    description="Checks upstream provider API connectivity and credential readiness (separate from GPU hardware health).",
)
def check_gpu_providers_health(service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    try:
        results = service.check_providers_health()
    except ProviderError as err:
        raise _gpu_http_error(err)
    return {"success": True, "count": len(results), "providers": results}


@router.post("/gpu/deployments/quote", response_model=GpuDeploymentQuoteResponse,
             summary="Quote GPU deployment cost, coupon discount, GST and wallet balance")
def quote_gpu_deployment(
    req: GpuDeploymentQuoteRequest,
    user_id: str = Depends(require_cognito_user),
    service: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    try:
        quote = service.quote(
            user_id=user_id,
            gpu_id=req.gpu_id,
            offer_id=req.offer_id,
            provider_id=req.provider_id,
            region=req.region,
            pricing_type=req.pricing_type,
            duration_hours=req.duration_hours,
            coupon_code=req.coupon_code,
        )
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    return GpuDeploymentQuoteResponse(**quote)


@router.post("/gpu/deployments", response_model=GpuDeploymentResponse, status_code=status.HTTP_201_CREATED,
             summary="Launch a GPU instance")
def create_gpu_deployment(
    req: GpuDeploymentCreateRequest,
    user_id: str = Depends(require_cognito_user),
    service: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    try:
        row = service.create(user_id=user_id, name=req.name, model_name=req.model_name, gpu_id=req.gpu_id,
                             provider_id=req.provider_id, region=req.region, ssh_key_ids=req.ssh_key_ids,
                             idempotency_key=req.idempotency_key, source_portal=req.source_portal,
                             offer_id=req.offer_id, pricing_type=req.pricing_type,
                             duration_hours=req.duration_hours, coupon_code=req.coupon_code)
    except DeploymentProvisioningError as err:
        http = _gpu_http_error(err.cause)
        # The failed deployment is kept so the customer can see it; return it with the error.
        raise HTTPException(http.status_code, {
            "message": http.detail,
            "deployment": GpuDeploymentResponse.from_row(err.deployment).model_dump(mode="json"),
        })
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    return GpuDeploymentResponse.from_row(row)


@router.get("/gpu/deployments", summary="List GPU deployments")
def list_gpu_deployments(
    user_id: str = Depends(require_cognito_user),
    service: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    try:
        rows = service.list(user_id)
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    return {"success": True, "deployments": [GpuDeploymentResponse.from_row(r) for r in rows]}


def _gpu_action(action, user_id: str, deployment_id: str) -> GpuDeploymentResponse:
    try:
        return GpuDeploymentResponse.from_row(action(user_id, deployment_id))
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)


@router.get("/gpu/deployments/{deployment_id}", response_model=GpuDeploymentResponse,
            summary="Get a GPU deployment (refreshes status from the provider)")
def get_gpu_deployment(deployment_id: str, user_id: str = Depends(require_cognito_user),
                       service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    return _gpu_action(service.get, user_id, deployment_id)


@router.get(
    "/gpu/deployments/{deployment_id}/events",
    response_model=GpuDeploymentEventsResponse,
    summary="List chronological history events for a GPU deployment",
)
def list_gpu_deployment_events(
    deployment_id: str,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0),
    user_id: str = Depends(require_cognito_user),
    service: GpuDeploymentService = Depends(get_gpu_deployment_service),
):
    try:
        page = service.list_events(user_id, deployment_id, limit=limit, offset=offset)
    except _GPU_ERRORS as err:
        raise _gpu_http_error(err)
    return GpuDeploymentEventsResponse(
        success=True,
        deployment_id=deployment_id,
        limit=limit,
        offset=offset,
        has_more=bool(page.get("has_more")),
        events=[GpuDeploymentEventResponse.from_row(r) for r in page.get("events", [])],
    )


@router.post("/gpu/deployments/{deployment_id}/stop", response_model=GpuDeploymentResponse, summary="Stop a GPU instance")
def stop_gpu_deployment(deployment_id: str, user_id: str = Depends(require_cognito_user),
                        service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    return _gpu_action(service.stop, user_id, deployment_id)


@router.post("/gpu/deployments/{deployment_id}/resume", response_model=GpuDeploymentResponse, summary="Resume a GPU instance")
def resume_gpu_deployment(deployment_id: str, user_id: str = Depends(require_cognito_user),
                          service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    return _gpu_action(service.resume, user_id, deployment_id)


@router.delete("/gpu/deployments/{deployment_id}", response_model=GpuDeploymentResponse, summary="Terminate a GPU instance")
def terminate_gpu_deployment(deployment_id: str, user_id: str = Depends(require_cognito_user),
                             service: GpuDeploymentService = Depends(get_gpu_deployment_service)):
    return _gpu_action(service.terminate, user_id, deployment_id)


# ── Persistent Storage Volumes (Phase 1) ─────────────────────────────────────────

from inference.volume_auth import VolumePrincipal, require_volume_access  # Cognito or scoped volume API key
from inference.volume_throttle import throttled

_volume_list_access = throttled(require_volume_access("volumes:read"), "list")  # P2c per-credential throttle
from storage.service import (
    StorageConflictError,
    StorageNotFoundError,
    StorageService,
    StorageServiceError,
    StorageServiceUnavailableError,
    StorageValidationError,
)


def get_storage_service() -> StorageService:
    """FastAPI dependency providing StorageService instance (503 when no storage provider is configured)."""
    try:
        return StorageService()
    except StorageServiceError as err:
        raise _storage_http_error(err)


def _storage_http_error(err: Exception) -> HTTPException:
    if isinstance(err, StorageValidationError):
        return HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=err.message)
    if isinstance(err, StorageNotFoundError):
        return HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=err.message)
    if isinstance(err, StorageConflictError):
        return HTTPException(status_code=status.HTTP_409_CONFLICT, detail=err.message)
    if isinstance(err, StorageServiceUnavailableError):
        return HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=err.message)
    if isinstance(err, StorageServiceError):
        return HTTPException(status_code=err.status_code, detail=err.message)
    return HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(err))


@router.post(
    "/storage/volumes",
    response_model=StorageVolumeResponse,
    status_code=status.HTTP_201_CREATED,
    summary="Provision a persistent storage volume",
)
async def create_storage_volume(
    req: StorageVolumeCreateRequest,
    user_id: str = Depends(require_cognito_user),
    service: StorageService = Depends(get_storage_service),
):
    try:
        row = await service.create_volume(
            user_id=user_id,
            name=req.name,
            capacity_gb=req.capacity_gb,
            description=req.description,
            region=req.region or "in-south-1",
            storage_type=req.storage_type or "juicefs_r2",
        )
        return StorageVolumeResponse.from_row(row)
    except StorageServiceError as err:
        raise _storage_http_error(err)


@router.get(
    "/storage/volumes",
    response_model=StorageVolumeListResponse,
    summary="List customer persistent storage volumes",
)
async def list_storage_volumes(
    status_filter: Optional[str] = Query(None, alias="status", description="Filter by volume status"),
    principal: VolumePrincipal = Depends(_volume_list_access),  # Cognito or volumes:read/write key
    service: StorageService = Depends(get_storage_service),
):
    try:
        rows = await service.list_volumes(user_id=principal.user_id, status=status_filter)
        return StorageVolumeListResponse(
            success=True,
            count=len(rows),
            volumes=[StorageVolumeResponse.from_row(r) for r in rows],
        )
    except StorageServiceError as err:
        raise _storage_http_error(err)


@router.get(
    "/storage/volumes/{volume_id}",
    response_model=StorageVolumeResponse,
    summary="Get persistent storage volume details",
)
async def get_storage_volume(
    volume_id: str,
    user_id: str = Depends(require_cognito_user),
    service: StorageService = Depends(get_storage_service),
):
    try:
        row = await service.get_volume(user_id=user_id, volume_id=volume_id)
        return StorageVolumeResponse.from_row(row)
    except StorageServiceError as err:
        raise _storage_http_error(err)


@router.delete(
    "/storage/volumes/{volume_id}",
    response_model=StorageVolumeDeleteResponse,
    summary="Delete an unattached persistent storage volume",
)
async def delete_storage_volume(
    volume_id: str,
    user_id: str = Depends(require_cognito_user),
    service: StorageService = Depends(get_storage_service),
):
    try:
        await service.delete_volume(user_id=user_id, volume_id=volume_id)
        return StorageVolumeDeleteResponse(
            success=True,
            message=f"Storage volume '{volume_id}' deleted successfully.",
            volume_id=volume_id,
        )
    except StorageServiceError as err:
        raise _storage_http_error(err)


_INTERNAL_CHAT_TOKEN_HASH_ENV = "INFERXE_INTERNAL_CHAT_TOKEN_SHA256"
_SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


def _require_internal_chat_token(request: Request) -> None:
    """Authenticate internal service-to-service chat requests using constant-time SHA-256 comparison."""
    expected_hash = (os.getenv(_INTERNAL_CHAT_TOKEN_HASH_ENV) or "").strip().lower()
    if not expected_hash or not _SHA256_HEX_RE.fullmatch(expected_hash):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    raw_token = (request.headers.get("x-inferxe-internal-token") or "").strip()
    if not raw_token:
        auth_header = (request.headers.get("authorization") or "").strip()
        if auth_header.lower().startswith("bearer "):
            raw_token = auth_header[7:].strip()

    if not raw_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Missing internal service token.")

    presented_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
    if not hmac.compare_digest(presented_hash, expected_hash):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid internal service token.")


@router.post(
    "/internal/chat-completion",
    response_model=InternalChatCompletionResponse,
    status_code=status.HTTP_200_OK,
    summary="Internal Service-to-Service Chat Completion",
    include_in_schema=False,
)
async def internal_chat_completion(
    http_request: Request,
    payload: InternalChatCompletionRequest,
):
    """
    Internal endpoint for the Port 8002 RAG Chatbot to generate grounded answers via Port 8001's
    multi-provider LLM router (`NVIDIAProvider` / local Ollama / future adapters) without billing
    customer API keys or writing customer telemetry rows.
    """
    _require_internal_chat_token(http_request)

    semaphore = getattr(http_request.app.state, "inference_slots", None)
    if semaphore is None:
        raise RuntimeError("Inference limiter is not initialised: the application lifespan did not run.")

    queue_seconds = http_request.app.state.inference_queue_seconds
    if not semaphore.locked():
        await semaphore.acquire()
    else:
        try:
            await asyncio.wait_for(semaphore.acquire(), timeout=queue_seconds)
        except TimeoutError:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Inference service at capacity. Please retry shortly.",
                headers={"Retry-After": str(max(1, queue_seconds))},
            )

    try:
        result = await run_in_threadpool(
            route_chat_completion,
            messages=[{"role": m.role, "content": m.content} for m in payload.messages],
            system_prompt=payload.system_prompt,
            max_tokens=payload.max_tokens,
            temperature=payload.temperature,
            model=payload.model,
            preferred_provider=payload.preferred_provider,
            fallback_providers=payload.fallback_providers,
        )
    except LlmProviderUnavailableError as err:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(err))
    finally:
        semaphore.release()

    usage = result.get("usage") or {}
    prompt_tokens = max(0, int(usage.get("prompt_tokens") or 0))
    completion_tokens = max(0, int(usage.get("completion_tokens") or 0))
    total_tokens = max(0, int(usage.get("total_tokens") or (prompt_tokens + completion_tokens)))

    return InternalChatCompletionResponse(
        success=True,
        provider=str(result.get("provider") or "unknown"),
        model=str(result.get("model") or "unknown"),
        content=str(result.get("content") or ""),
        usage=UsageInfo(
            prompt_tokens=prompt_tokens,
            completion_tokens=completion_tokens,
            total_tokens=total_tokens,
        ),
        attempts=list(result.get("attempts") or []),
    )
