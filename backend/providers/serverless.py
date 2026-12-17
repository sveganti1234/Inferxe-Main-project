"""
Serverless GPU Contracts & Capability Inspection
================================================
Typed schemas and provider-capability helpers for Serverless GPU endpoints,
profiles, jobs, and provider-reported usage.

Strictly separate from Dedicated GPU instance contracts (`GpuOffering`,
`ProvisionRequest`, `InstanceHandle`), while reusing shared container/env
validation and registry infrastructure from `providers.types` and `providers.registry`.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .capabilities import ProviderCapability
from .registry import ProviderRegistry
from .types import validate_container_image, validate_env_vars

SERVERLESS_CAPABILITIES: tuple[ProviderCapability, ...] = (
    ProviderCapability.SERVERLESS_PROFILES,
    ProviderCapability.SERVERLESS_ENDPOINTS,
    ProviderCapability.SERVERLESS_CREATE_ENDPOINT,
    ProviderCapability.SERVERLESS_UPDATE_ENDPOINT,
    ProviderCapability.SERVERLESS_DELETE_ENDPOINT,
    ProviderCapability.SERVERLESS_PAUSE_RESUME_ENDPOINT,
    ProviderCapability.SERVERLESS_TEST_ENDPOINT,
    ProviderCapability.SERVERLESS_SUBMIT_JOB,
    ProviderCapability.SERVERLESS_JOB_STATUS,
    ProviderCapability.SERVERLESS_CANCEL_JOB,
    ProviderCapability.SERVERLESS_LOGS,
    ProviderCapability.SERVERLESS_USAGE,
)


class ServerlessEndpointStatus(str, Enum):
    QUEUED = "queued"
    DEPLOYING = "deploying"
    ACTIVE = "active"
    PAUSED = "paused"
    SCALING = "scaling"
    DEGRADED = "degraded"
    FAILED = "failed"
    DELETED = "deleted"


class ServerlessJobStatus(str, Enum):
    QUEUED = "Queued"
    STARTING = "Starting"
    RUNNING = "Running"
    COMPLETED = "Completed"
    FAILED = "Failed"
    TIMED_OUT = "Timed Out"
    CANCELLED = "Cancelled"


class ServerlessProfile(BaseModel):
    """Verified GPU hardware profile offered for serverless workloads by a specific provider."""

    profile_id: str
    gpu_model: str
    vram_gb: int
    provider_id: str
    provider_name: str
    region: str
    currency: str
    price_per_second: Optional[float] = None
    price_per_hour_equiv: Optional[float] = None
    available: bool = False
    availability_note: Optional[str] = None
    capabilities: List[str] = Field(default_factory=list)


class ServerlessAutoscalingConfig(BaseModel):
    metric: str = Field(default="queue-depth", min_length=1, max_length=64)
    target: int = Field(default=4, ge=1, le=1000)
    idle_timeout_seconds: int = Field(default=60, ge=10, le=3600)


class ServerlessEndpointCreateRequest(BaseModel):
    """Validated payload for creating a Serverless GPU endpoint."""

    model_config = ConfigDict(hide_input_in_errors=True)

    name: str = Field(..., min_length=3, max_length=63, pattern=r"^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$")
    provider_id: str = Field(..., min_length=1, max_length=64)
    region: str = Field(..., min_length=1, max_length=64)
    gpu_profile_id: str = Field(..., min_length=1, max_length=128)
    container_image: str = Field(..., min_length=1, max_length=255)
    workload_config: Optional[str] = Field(default=None, max_length=8192)
    env_vars: Dict[str, str] = Field(default_factory=dict, repr=False)
    min_workers: int = Field(default=0, ge=0, le=32)
    max_workers: int = Field(default=1, ge=1, le=64)
    autoscaling: ServerlessAutoscalingConfig = Field(default_factory=ServerlessAutoscalingConfig)
    execution_timeout_seconds: int = Field(default=300, ge=10, le=86400)
    idempotency_key: Optional[str] = Field(default=None, min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$")

    @field_validator("container_image")
    @classmethod
    def check_image(cls, v: str) -> str:
        return validate_container_image(v.strip())

    @field_validator("env_vars")
    @classmethod
    def check_env(cls, v: Dict[str, str]) -> Dict[str, str]:
        return validate_env_vars(v)

    @model_validator(mode="after")
    def check_worker_bounds(self) -> "ServerlessEndpointCreateRequest":
        if self.max_workers < self.min_workers:
            raise ValueError("max_workers must be greater than or equal to min_workers")
        return self


class ServerlessEndpointUpdateRequest(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)

    container_image: Optional[str] = Field(default=None, max_length=255)
    workload_config: Optional[str] = Field(default=None, max_length=8192)
    env_vars: Optional[Dict[str, str]] = Field(default=None, repr=False)
    min_workers: Optional[int] = Field(default=None, ge=0, le=32)
    max_workers: Optional[int] = Field(default=None, ge=1, le=64)
    autoscaling: Optional[ServerlessAutoscalingConfig] = None
    execution_timeout_seconds: Optional[int] = Field(default=None, ge=10, le=86400)

    @field_validator("container_image")
    @classmethod
    def check_image(cls, v: Optional[str]) -> Optional[str]:
        return validate_container_image(v.strip()) if v is not None else None

    @field_validator("env_vars")
    @classmethod
    def check_env(cls, v: Optional[Dict[str, str]]) -> Optional[Dict[str, str]]:
        return validate_env_vars(v) if v is not None else None

    @model_validator(mode="after")
    def check_worker_bounds(self) -> "ServerlessEndpointUpdateRequest":
        if self.min_workers is not None and self.max_workers is not None and self.max_workers < self.min_workers:
            raise ValueError("max_workers must be greater than or equal to min_workers")
        return self


class ServerlessJobSubmitRequest(BaseModel):
    endpoint_id: str = Field(..., min_length=1, max_length=128)
    payload: Dict[str, Any] = Field(default_factory=dict)
    sync: bool = Field(default=False)
    idempotency_key: Optional[str] = Field(default=None, min_length=1, max_length=128, pattern=r"^[A-Za-z0-9._:-]+$")


class ServerlessProviderCapabilitiesView(BaseModel):
    provider_id: str
    display_name: str
    status: str
    enabled: bool
    configured: bool
    supports_serverless: bool
    supported_operations: List[str] = Field(default_factory=list)
    regions: List[str] = Field(default_factory=list)


def inspect_serverless_providers(registry: ProviderRegistry) -> List[ServerlessProviderCapabilitiesView]:
    """Return sanitized per-provider Serverless capability declarations without exposing credentials."""
    views: List[ServerlessProviderCapabilitiesView] = []
    serverless_set = {cap.value for cap in SERVERLESS_CAPABILITIES}
    for entry in registry.list_provider_statuses():
        provider = registry.get(entry.provider_id)
        declared = [c for c in (provider.capabilities() if provider else entry.capabilities) if c in serverless_set]
        views.append(
            ServerlessProviderCapabilitiesView(
                provider_id=entry.provider_id,
                display_name=entry.display_name,
                status=entry.status.value if hasattr(entry.status, "value") else str(entry.status),
                enabled=bool(entry.enabled),
                configured=bool(entry.configured),
                supports_serverless=bool(declared) and ProviderCapability.SERVERLESS_ENDPOINTS.value in declared,
                supported_operations=declared,
                regions=list(getattr(provider, "serverless_regions", []) or []),
            )
        )
    return views


class ServerlessEndpointEvent(BaseModel):
    id: str
    event_type: str
    message: str
    created_at: datetime


class ServerlessEndpointRecord(BaseModel):
    id: str
    provider_endpoint_id: Optional[str] = None
    name: str
    provider_id: str
    provider_name: str
    region: str
    gpu_profile_id: str
    gpu_model: str
    endpoint_url: Optional[str] = None
    status: ServerlessEndpointStatus
    active_workers: int = 0
    min_workers: int = 0
    max_workers: int = 1
    request_count: int = 0
    created_at: datetime
    container_image: str
    workload_config: Optional[str] = None
    env_var_keys: List[str] = Field(default_factory=list)
    autoscaling: ServerlessAutoscalingConfig = Field(default_factory=ServerlessAutoscalingConfig)
    execution_timeout_seconds: int = 300
    supported_actions: List[str] = Field(default_factory=list)
    recent_events: List[ServerlessEndpointEvent] = Field(default_factory=list)


class ServerlessJobRecord(BaseModel):
    job_id: str
    provider_job_id: Optional[str] = None
    endpoint_id: str
    endpoint_name: str
    provider_id: Optional[str] = None
    submitted_at: datetime
    duration_seconds: Optional[float] = None
    status: ServerlessJobStatus
    result: Optional[Any] = None
    error: Optional[str] = None
    logs_supported: bool = False
