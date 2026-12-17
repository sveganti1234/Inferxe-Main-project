"""
Serverless GPU API Routes (`/api/v1/serverless/*`)
===================================================
Dedicated HTTP boundary for Serverless GPU capabilities, verified profiles,
endpoint lifecycle, job execution, logs, and provider-reported usage.

Keeps Dedicated GPU operations (`/api/v1/gpu/deployments*`) untouched while
enforcing customer ownership, capability gates, and safe provider error mapping.
"""

from __future__ import annotations

from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import JSONResponse

from inference.auth import require_cognito_user
from inference.gpu_deployment_service import GpuDeploymentService
from inference.routes import get_gpu_deployment_service
from inference.serverless_service import (
    ServerlessNotFoundError,
    ServerlessRequestError,
    ServerlessService,
    ServerlessStateError,
)
from inference.supabase_serverless import (
    ServerlessConflictError,
    ServerlessStoreError,
    ServerlessStoreUnavailableError,
    get_serverless_repository,
)
from providers.base import (
    ProviderAuthenticationError,
    ProviderCapacityUnavailableError,
    ProviderError,
    ProviderInstanceNotFoundError,
    ProviderQuotaExceededError,
    ProviderTimeoutError,
    ProviderUnsupportedOperationError,
)
from providers.serverless import (
    ServerlessEndpointCreateRequest,
    ServerlessEndpointUpdateRequest,
    ServerlessJobSubmitRequest,
)

router = APIRouter(prefix="/api/v1/serverless", tags=["Serverless GPU"])


def get_serverless_service(
    deploy_service: GpuDeploymentService = Depends(get_gpu_deployment_service),
    repo: Any = Depends(get_serverless_repository),
) -> ServerlessService:
    return ServerlessService(repo=repo, registry=deploy_service.registry)


def _handle_serverless_error(err: Exception):
    if isinstance(err, ProviderUnsupportedOperationError):
        return JSONResponse(status_code=status.HTTP_501_NOT_IMPLEMENTED, content=err.to_response())
    if isinstance(err, ServerlessNotFoundError):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=str(err))
    if isinstance(err, ServerlessRequestError):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(err))
    if isinstance(err, (ServerlessStateError, ServerlessConflictError)):
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=str(err))
    if isinstance(err, ServerlessStoreUnavailableError):
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=str(err))
    if isinstance(err, ServerlessStoreError):
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail=str(err))
    if isinstance(err, ProviderAuthenticationError):
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Provider authentication failed.")
    if isinstance(err, ProviderInstanceNotFoundError):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Serverless resource not found at provider.")
    if isinstance(err, ProviderQuotaExceededError):
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="Provider rate limit or quota exceeded.")
    if isinstance(err, ProviderCapacityUnavailableError):
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Requested serverless GPU capacity is unavailable.")
    if isinstance(err, ProviderTimeoutError):
        raise HTTPException(status_code=status.HTTP_504_GATEWAY_TIMEOUT, detail="The GPU provider did not respond in time.")
    if isinstance(err, ProviderError):
        if err.status_code == 400:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=err.message)
        if err.status_code == 503:
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail=err.message)
        raise HTTPException(status_code=status.HTTP_502_BAD_GATEWAY, detail="The GPU provider returned an error.")
    raise err


@router.get(
    "/capabilities",
    summary="Serverless GPU provider capabilities and verified profiles",
    description="Lists registered providers with explicit serverless capability declarations and only verified serverless GPU profiles.",
)
async def get_serverless_capabilities(
    _user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    return await service.get_capabilities()


@router.get(
    "/endpoints",
    summary="List serverless GPU endpoints",
    description="Lists customer-owned endpoints from enabled serverless-capable providers.",
)
async def list_serverless_endpoints(
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        return await service.list_endpoints(user_id=user_id)
    except Exception as err:
        return _handle_serverless_error(err)


@router.post(
    "/endpoints",
    summary="Deploy a serverless GPU endpoint",
    description="Creates a serverless endpoint on a provider that explicitly supports SERVERLESS_CREATE_ENDPOINT.",
)
async def create_serverless_endpoint(
    req: ServerlessEndpointCreateRequest,
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        payload = await service.create_endpoint(user_id=user_id, request=req)
        return JSONResponse(status_code=status.HTTP_201_CREATED, content={"success": True, "endpoint": payload})
    except Exception as err:
        return _handle_serverless_error(err)


@router.get(
    "/endpoints/{endpoint_id}",
    summary="Get details for a serverless GPU endpoint",
    description="Retrieves a single customer-owned endpoint and synchronizes live status with its provider.",
)
async def get_serverless_endpoint(
    endpoint_id: str,
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        payload = await service.get_endpoint(user_id=user_id, endpoint_id=endpoint_id)
        return {"success": True, "endpoint": payload}
    except Exception as err:
        return _handle_serverless_error(err)


@router.patch("/endpoints/{endpoint_id}", summary="Update a serverless GPU endpoint")
async def update_serverless_endpoint(
    endpoint_id: str,
    req: ServerlessEndpointUpdateRequest,
    provider_id: str = Query(..., min_length=1),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        payload = await service.update_endpoint(
            user_id=user_id,
            endpoint_id=endpoint_id,
            provider_id=provider_id,
            request=req,
        )
        return {"success": True, "endpoint": payload}
    except Exception as err:
        return _handle_serverless_error(err)


@router.post("/endpoints/{endpoint_id}/{action}", summary="Pause, resume, or test a serverless endpoint")
async def run_serverless_endpoint_action(
    endpoint_id: str,
    action: str,
    provider_id: str = Query(..., min_length=1),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    if action not in ("pause", "resume", "test"):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Unknown endpoint action '{action}'.")
    try:
        result = await service.run_endpoint_action(
            user_id=user_id,
            endpoint_id=endpoint_id,
            provider_id=provider_id,
            action=action,
        )
        return {"success": True, "result": result}
    except Exception as err:
        return _handle_serverless_error(err)


@router.delete("/endpoints/{endpoint_id}", summary="Delete a serverless GPU endpoint")
async def delete_serverless_endpoint(
    endpoint_id: str,
    provider_id: str = Query(..., min_length=1),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        await service.delete_endpoint(user_id=user_id, endpoint_id=endpoint_id, provider_id=provider_id)
        return {"success": True, "deleted": True, "endpoint_id": endpoint_id}
    except Exception as err:
        return _handle_serverless_error(err)


@router.get("/jobs", summary="List serverless workload jobs")
async def list_serverless_jobs(
    endpoint_id: Optional[str] = Query(default=None),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        return await service.list_jobs(user_id=user_id, endpoint_id=endpoint_id)
    except Exception as err:
        return _handle_serverless_error(err)


@router.post("/jobs", summary="Submit a serverless workload job")
async def submit_serverless_job(
    req: ServerlessJobSubmitRequest,
    provider_id: str = Query(..., min_length=1),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        payload = await service.submit_job(user_id=user_id, provider_id=provider_id, request=req)
        return JSONResponse(status_code=status.HTTP_201_CREATED, content={"success": True, "job": payload})
    except Exception as err:
        return _handle_serverless_error(err)


@router.get("/jobs/{job_id}", summary="Get live status and output for a serverless job")
async def get_serverless_job(
    job_id: str,
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        payload = await service.get_job(user_id=user_id, job_id=job_id)
        return {"success": True, "job": payload}
    except Exception as err:
        return _handle_serverless_error(err)


@router.post("/jobs/{job_id}/cancel", summary="Cancel a running or queued serverless job")
async def cancel_serverless_job(
    job_id: str,
    provider_id: str = Query(..., min_length=1),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        res = await service.cancel_job(user_id=user_id, job_id=job_id, provider_id=provider_id)
        return {"success": True, "job": res}
    except Exception as err:
        return _handle_serverless_error(err)


@router.get("/jobs/{job_id}/logs", summary="Fetch execution logs for a serverless job")
async def get_serverless_job_logs(
    job_id: str,
    provider_id: str = Query(..., min_length=1),
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        logs = await service.get_job_logs(user_id=user_id, job_id=job_id, provider_id=provider_id)
        return {"success": True, "job_id": job_id, "logs": logs}
    except Exception as err:
        return _handle_serverless_error(err)


@router.get("/usage", summary="Fetch provider-reported serverless GPU usage and billing")
async def get_serverless_usage(
    user_id: str = Depends(require_cognito_user),
    service: ServerlessService = Depends(get_serverless_service),
):
    try:
        return await service.get_usage(user_id=user_id)
    except Exception as err:
        return _handle_serverless_error(err)
