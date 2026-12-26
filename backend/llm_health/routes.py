"""
LLM Health Check API Routes
===========================
FastAPI endpoints for LLM provider health monitoring and historical audits.
Mounted under `/api/v1/llm/health`.
"""

from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from .core.types import LlmHealthStatus, LlmSystemHealthReport
from .schemas import (
    LlmHealthCheckRequest,
    LlmHealthHistoryResponse,
    LlmModelHealthHistoryResponse,
    LlmModelHealthLatestResponse,
    LlmModelHealthSummary,
    LlmProviderHealthSummary,
    LlmSystemHealthSummaryResponse,
)
from .service import LlmHealthService, get_llm_health_service

try:
    from inference.database import get_db
except ImportError:
    from backend.inference.database import get_db  # type: ignore

router = APIRouter(
    prefix="/api/v1/llm/health",
    tags=["LLM Health"],
)


@router.get("/", response_model=LlmSystemHealthSummaryResponse)
def get_latest_llm_health(
    db: Session = Depends(get_db),
    service: LlmHealthService = Depends(get_llm_health_service),
) -> LlmSystemHealthSummaryResponse:
    """Retrieve the latest persisted health status for all LLM providers."""
    items = [LlmProviderHealthSummary(**row) for row in service.get_latest_all_statuses(db=db)]
    counts = {
        LlmHealthStatus.HEALTHY.value: 0,
        LlmHealthStatus.DEGRADED.value: 0,
        LlmHealthStatus.UNHEALTHY.value: 0,
        LlmHealthStatus.UNKNOWN.value: 0,
    }
    for item in items:
        if item.status in counts:
            counts[item.status] += 1

    if counts[LlmHealthStatus.UNHEALTHY.value] > 0:
        overall = LlmHealthStatus.UNHEALTHY.value
    elif counts[LlmHealthStatus.DEGRADED.value] > 0:
        overall = LlmHealthStatus.DEGRADED.value
    elif counts[LlmHealthStatus.HEALTHY.value] > 0:
        overall = LlmHealthStatus.HEALTHY.value
    else:
        overall = LlmHealthStatus.UNKNOWN.value

    return LlmSystemHealthSummaryResponse(
        overall_status=overall,
        total_providers=len(items),
        healthy_count=counts[LlmHealthStatus.HEALTHY.value],
        degraded_count=counts[LlmHealthStatus.DEGRADED.value],
        unhealthy_count=counts[LlmHealthStatus.UNHEALTHY.value],
        unknown_count=counts[LlmHealthStatus.UNKNOWN.value],
        providers=items,
    )


@router.get("/providers/{provider_id}", response_model=LlmProviderHealthSummary)
def get_latest_provider_health(
    provider_id: str,
    db: Session = Depends(get_db),
    service: LlmHealthService = Depends(get_llm_health_service),
) -> LlmProviderHealthSummary:
    """Retrieve the latest persisted health status for one LLM provider."""
    row = service.get_latest_provider_status(provider_id, db=db)
    if row is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"No health record found for LLM provider '{provider_id}'.",
        )
    return LlmProviderHealthSummary(**row)


@router.post("/check", response_model=LlmSystemHealthReport)
async def run_llm_health_check(
    body: Optional[LlmHealthCheckRequest] = None,
    include_models: bool = Query(
        default=False,
        description="Also check each listed model (model listing only; chat probes stay off unless enabled in thresholds)",
    ),
    service: LlmHealthService = Depends(get_llm_health_service),
) -> LlmSystemHealthReport:
    """Trigger an on-demand health check across registered LLM providers.

    Does not hold a `get_db` session open while awaiting external HTTP calls;
    `LlmHealthService.check_all()` opens a short-lived session only when persisting.
    """
    req = body or LlmHealthCheckRequest()
    return await service.check_all(
        include_disabled=req.include_disabled,
        include_unconfigured=req.include_unconfigured,
        include_models=include_models,
        persist=req.persist_history,
    )


@router.get("/models", response_model=LlmModelHealthLatestResponse)
def get_latest_model_health(
    provider_id: Optional[str] = Query(default=None, max_length=64),
    db: Session = Depends(get_db),
    service: LlmHealthService = Depends(get_llm_health_service),
) -> LlmModelHealthLatestResponse:
    """Latest persisted health record for every checked model (optionally one provider's)."""
    items = [LlmModelHealthSummary(**row) for row in service.get_latest_model_statuses(provider_id=provider_id, db=db)]
    return LlmModelHealthLatestResponse(total_models=len(items), items=items)


@router.get("/models/history", response_model=LlmModelHealthHistoryResponse)
def get_model_health_history(
    provider_id: Optional[str] = Query(default=None, max_length=64),
    model_id: Optional[str] = Query(default=None, max_length=160),
    status_filter: Optional[str] = Query(default=None, alias="status", max_length=32),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    service: LlmHealthService = Depends(get_llm_health_service),
) -> LlmModelHealthHistoryResponse:
    """Paginated model-level health history, newest first."""
    rows = service.get_model_history(
        provider_id=provider_id,
        model_id=model_id,
        status=status_filter,
        limit=limit,
        offset=offset,
        db=db,
    )
    items = [LlmModelHealthSummary(**row) for row in rows]
    return LlmModelHealthHistoryResponse(total_returned=len(items), limit=limit, offset=offset, items=items)


@router.get("/history", response_model=LlmHealthHistoryResponse)
def get_llm_health_history(
    provider_id: Optional[str] = Query(default=None),
    status_filter: Optional[str] = Query(default=None, alias="status"),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    db: Session = Depends(get_db),
    service: LlmHealthService = Depends(get_llm_health_service),
) -> LlmHealthHistoryResponse:
    """Retrieve paginated historical LLM health-check records."""
    rows = service.get_history(
        provider_id=provider_id,
        status=status_filter,
        limit=limit,
        offset=offset,
        db=db,
    )
    items = [LlmProviderHealthSummary(**row) for row in rows]
    return LlmHealthHistoryResponse(
        total_returned=len(items),
        limit=limit,
        offset=offset,
        items=items,
    )
