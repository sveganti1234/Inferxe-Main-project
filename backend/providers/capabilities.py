"""
Provider Capabilities & Lifecycle Statuses
==========================================
Canonical capability flags and provider registration/health statuses shared
across GPU cloud provider adapters, backend API routes, and health checks.
"""

from enum import Enum
from typing import Optional
from pydantic import BaseModel


class ProviderCapability(str, Enum):
    """Granular operations and telemetry signals a GPU provider adapter may support."""

    LIST_GPUS = "list_gpus"
    GET_GPU_SPEC = "get_gpu_spec"
    CHECK_AVAILABILITY = "check_availability"
    LAUNCH_GPU = "launch_gpu"
    STOP_GPU = "stop_gpu"
    PAUSE_GPU = "pause_gpu"
    RESUME_GPU = "resume_gpu"
    GET_INSTANCE_STATUS = "get_instance_status"
    LIST_INSTANCES = "list_instances"
    GET_PRICING = "get_pricing"
    CHECK_API_HEALTH = "check_api_health"
    RECONCILE_PROVISION = "reconcile_provision"
    SPOT_PRICING = "spot_pricing"
    SSH_KEYS = "ssh_keys"
    NOTEBOOKS = "notebooks"
    CUSTOM_IMAGES = "custom_images"
    EXPOSED_PORTS = "exposed_ports"

    # Hardware telemetry capabilities (only advertised if the provider API supplies them)
    GET_GPU_TEMPERATURE = "get_gpu_temperature"
    GET_GPU_UTILIZATION = "get_gpu_utilization"
    GET_GPU_MEMORY_USAGE = "get_gpu_memory_usage"

    # Serverless GPU operations (strictly separate from dedicated instance provisioning;
    # providers must explicitly verify and advertise each operation they support).
    SERVERLESS_PROFILES = "serverless_profiles"
    SERVERLESS_ENDPOINTS = "serverless_endpoints"
    SERVERLESS_CREATE_ENDPOINT = "serverless_create_endpoint"
    SERVERLESS_UPDATE_ENDPOINT = "serverless_update_endpoint"
    SERVERLESS_DELETE_ENDPOINT = "serverless_delete_endpoint"
    SERVERLESS_PAUSE_RESUME_ENDPOINT = "serverless_pause_resume_endpoint"
    SERVERLESS_TEST_ENDPOINT = "serverless_test_endpoint"
    SERVERLESS_SUBMIT_JOB = "serverless_submit_job"
    SERVERLESS_JOB_STATUS = "serverless_job_status"
    SERVERLESS_CANCEL_JOB = "serverless_cancel_job"
    SERVERLESS_LOGS = "serverless_logs"
    SERVERLESS_USAGE = "serverless_usage"


class ProviderStatusEnum(str, Enum):
    """Operational and configuration status of a provider adapter in ProviderRegistry."""

    ENABLED = "enabled"
    DISABLED = "disabled"
    MISSING_CREDENTIALS = "missing_credentials"
    INITIALIZATION_FAILED = "initialization_failed"
    CONNECTED = "connected"
    UNAVAILABLE = "unavailable"


class UnsupportedOperationResponse(BaseModel):
    """Standardized payload returned when a provider does not support an operation."""

    supported: bool = False
    status: str = "not_supported"
    provider_id: str
    operation: str
    message: str
    capability: Optional[str] = None
