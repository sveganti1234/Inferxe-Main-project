"""
GPU Health Check API Routes
===========================
FastAPI endpoints providing health monitoring, real-time diagnostic checks,
deployment readiness validation, and historical audits.
Mounted under `/api/v1/gpu/health`.
"""

import asyncio
import logging
from typing import Optional, List, Dict, Any
from fastapi import APIRouter, HTTPException, Query, status
from pydantic import BaseModel, Field

from .core.types import (
    HealthReport,
    DeploymentRequirement,
    ReadinessResult,
)
from .core.collector import DeviceNotFoundError, CollectorTimeoutError, CollectorUnavailableError
from .service import get_gpu_health_service

logger = logging.getLogger("inferxe.gpu_health.routes")

router = APIRouter(
    prefix="/api/v1/gpu/health",
    tags=["GPU Health"],
)


class GpuHealthSummaryResponse(BaseModel):
    total_gpus: int
    healthy_count: int
    warning_count: int
    critical_count: int
    unavailable_count: int
    items: List[Dict[str, Any]]


class RunCheckRequest(BaseModel):
    timeout_seconds: Optional[float] = Field(
        default=None,
        ge=0.1,
        le=60.0,
        description="Custom check execution timeout (0.1s - 60.0s)",
    )
    persist_history: bool = Field(default=True, description="Whether to persist check record to database")


class ReadinessCheckRequest(BaseModel):
    required_vram_bytes: int = Field(..., ge=0, description="Minimum free VRAM required in bytes")
    required_runtime: Optional[str] = Field(default=None, description="Compute runtime name, e.g. 'cuda'")
    min_compute_capability: Optional[str] = Field(
        default=None,
        description="Minimum GPU compute capability required, e.g. '8.0'",
    )
    min_compute_cap: Optional[str] = Field(
        default=None,
        description="Legacy alias for min_compute_capability",
    )
    min_health_score: float = Field(default=75.0, ge=0.0, le=100.0, description="Minimum acceptable health score (0-100)")
    max_acceptable_temp_celsius: float = Field(default=82.0, description="Maximum allowable current temperature")
    allow_shared: bool = Field(default=False, description="Allow sharing with other workloads")


class HistoryResponse(BaseModel):
    gpu_id: Optional[str] = None
    total: int
    limit: int
    offset: int
    history: List[Dict[str, Any]]
    persisted_backend: Optional[str] = None
    error: Optional[str] = None


@router.get("", response_model=GpuHealthSummaryResponse)
async def list_gpus_health():
    """
    Get health and operational summary for all registered and detected GPUs.
    """
    service = get_gpu_health_service()
    try:
        items = await service.list_gpus_health()
    except (CollectorTimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=f"GPU discovery timed out: {exc}",
        )
    except CollectorUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"GPU hardware collector unavailable: {exc}",
        )

    healthy = sum(1 for i in items if i.get("overall_status") == "healthy")
    warning = sum(1 for i in items if i.get("overall_status") == "warning")
    critical = sum(1 for i in items if i.get("overall_status") == "critical")
    unavailable = sum(1 for i in items if i.get("overall_status") in ("unavailable", "unknown"))

    return GpuHealthSummaryResponse(
        total_gpus=len(items),
        healthy_count=healthy,
        warning_count=warning,
        critical_count=critical,
        unavailable_count=unavailable,
        items=items,
    )


@router.get("/history", response_model=HistoryResponse)
async def get_fleet_health_history(
    gpu_id: Optional[str] = Query(default=None, description="Filter by specific GPU ID"),
    status: Optional[str] = Query(default=None, description="Filter by status (healthy, warning, critical)"),
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
):
    """
    Retrieve fleet-wide historical health audit logs with optional GPU or status filters.
    """
    service = get_gpu_health_service()
    res = await service.get_health_history(gpu_id=gpu_id, status=status, limit=limit, offset=offset)
    return HistoryResponse(
        gpu_id=gpu_id,
        total=res["total"],
        limit=limit,
        offset=offset,
        history=res["history"],
        persisted_backend=res.get("persisted_backend"),
        error=res.get("error"),
    )


from .capacity_service import (
    CapacityConflictError,
    CapacityValidationError,
    list_capacity_history,
    list_capacity_overrides,
    upsert_capacity_override,
)


class CapacityOverrideUpdateRequest(BaseModel):
    provider_id: str
    gpu_id: str
    region: str
    status: str
    reason: Optional[str] = None
    expected_version: Optional[int] = None
    updated_by: Optional[str] = None


@router.get("/capacity")
def get_gpu_capacity_overrides():
    """List current admin GPU capacity overrides."""
    items = list_capacity_overrides()
    return {"success": True, "count": len(items), "items": items}


@router.get("/capacity/history")
def get_gpu_capacity_override_history(
    provider_id: Optional[str] = Query(default=None),
    gpu_id: Optional[str] = Query(default=None),
    region: Optional[str] = Query(default=None),
    limit: int = Query(default=50, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
):
    """List append-only admin GPU capacity override history."""
    items = list_capacity_history(
        provider_id=provider_id,
        gpu_id=gpu_id,
        region=region,
        limit=limit,
        offset=offset,
    )
    return {"success": True, "count": len(items), "limit": limit, "offset": offset, "items": items}


@router.put("/capacity")
def update_gpu_capacity_override(req: CapacityOverrideUpdateRequest):
    """Create or update an admin GPU capacity override (history written by DB trigger)."""
    try:
        row = upsert_capacity_override(
            provider_id=req.provider_id,
            gpu_id=req.gpu_id,
            region=req.region,
            status=req.status,
            updated_by=req.updated_by or "admin",
            reason=req.reason,
            expected_version=req.expected_version,
        )
        return {"success": True, "override": row}
    except CapacityValidationError as exc:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
    except CapacityConflictError as exc:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(exc)) from exc
    except RuntimeError as exc:
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(exc)) from exc


@router.get("/{gpu_id}", response_model=HealthReport)
async def get_gpu_health(gpu_id: str):
    """
    Get the detailed health report and individual check results for a specific GPU.
    """
    service = get_gpu_health_service()
    try:
        return await service.get_gpu_health_report(gpu_id=gpu_id, persist=False)
    except DeviceNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"GPU with ID '{gpu_id}' not found or not registered.",
        )
    except (CollectorTimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=f"Health check timed out for GPU '{gpu_id}': {exc}",
        )
    except CollectorUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"GPU hardware collector unavailable for '{gpu_id}': {exc}",
        )
    except Exception as exc:
        logger.exception(f"Failed to generate health report for '{gpu_id}': {exc}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Internal health check error.",
        )


@router.post("/{gpu_id}/check", response_model=HealthReport)
async def trigger_health_check(gpu_id: str, payload: Optional[RunCheckRequest] = None):
    """
    Run an on-demand, synchronous health check cycle on a specific GPU.
    """
    service = get_gpu_health_service()
    persist = payload.persist_history if payload else True
    timeout_seconds = payload.timeout_seconds if payload else None
    try:
        return await service.get_gpu_health_report(
            gpu_id=gpu_id,
            persist=persist,
            timeout_seconds=timeout_seconds,
            force_refresh=True,
        )
    except DeviceNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"GPU with ID '{gpu_id}' not found.",
        )
    except (CollectorTimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=f"Health check timed out for GPU '{gpu_id}': {exc}",
        )
    except CollectorUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"GPU hardware collector unavailable for '{gpu_id}': {exc}",
        )
    except Exception as exc:
        logger.exception(f"Error running health check on '{gpu_id}': {exc}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to execute health check.",
        )


@router.post("/{gpu_id}/readiness", response_model=ReadinessResult)
async def check_readiness(gpu_id: str, payload: ReadinessCheckRequest):
    """
    Evaluate whether a GPU satisfies specific resource constraints for a requested deployment.
    """
    service = get_gpu_health_service()
    effective_compute_cap = payload.min_compute_capability or payload.min_compute_cap
    requirement = DeploymentRequirement(
        required_vram_bytes=payload.required_vram_bytes,
        required_runtime=payload.required_runtime,
        min_compute_capability=effective_compute_cap,
        min_health_score=payload.min_health_score,
        max_acceptable_temp_celsius=payload.max_acceptable_temp_celsius,
        allow_shared=payload.allow_shared,
    )
    try:
        return await service.check_deployment_readiness(gpu_id=gpu_id, requirement=requirement)
    except DeviceNotFoundError:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"GPU with ID '{gpu_id}' not found.",
        )
    except (CollectorTimeoutError, asyncio.TimeoutError) as exc:
        raise HTTPException(
            status_code=status.HTTP_504_GATEWAY_TIMEOUT,
            detail=f"Readiness evaluation timed out for GPU '{gpu_id}': {exc}",
        )
    except CollectorUnavailableError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail=f"GPU hardware collector unavailable for '{gpu_id}': {exc}",
        )
    except Exception as exc:
        logger.exception(f"Error checking deployment readiness for '{gpu_id}': {exc}")
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to check deployment readiness.",
        )


@router.get("/{gpu_id}/history", response_model=HistoryResponse)
async def get_gpu_history(
    gpu_id: str,
    status: Optional[str] = Query(default=None, description="Filter by status (healthy, warning, critical)"),
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
):
    """
    Retrieve historical health check evaluations and trends for a specific GPU.
    """
    service = get_gpu_health_service()
    res = await service.get_health_history(gpu_id=gpu_id, status=status, limit=limit, offset=offset)
    return HistoryResponse(
        gpu_id=gpu_id,
        total=res["total"],
        limit=limit,
        offset=offset,
        history=res["history"],
        persisted_backend=res.get("persisted_backend"),
        error=res.get("error"),
    )
