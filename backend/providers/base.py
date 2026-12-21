"""
Abstract Base Provider Adapter
==============================
Defines the contract that every GPU infrastructure cloud adapter must implement.
Adheres to DPR Section 10: Provider Adapter Framework.
"""

from abc import ABC, abstractmethod
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Union

from .capabilities import ProviderCapability, UnsupportedOperationResponse
from .types import (
    DEFAULT_SERVING_IMAGE,
    ContainerConfig,
    GpuOffering,
    ProvisionRequest,
    InstanceHandle,
    InstanceStatus,
)


class ProviderError(Exception):
    """Base exception for GPU cloud provider operations."""
    def __init__(self, message: str, provider_id: str = "", status_code: int = 500):
        super().__init__(message)
        self.message = message
        self.provider_id = provider_id
        self.status_code = status_code


class ProviderAuthenticationError(ProviderError):
    """Raised when provider API credentials are invalid or missing."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=401)


class ProviderQuotaExceededError(ProviderError):
    """Raised when account budget or GPU instance quota is exceeded."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=429)


class ProviderCapacityUnavailableError(ProviderError):
    """Raised when the requested GPU type is out of stock in the chosen region."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=503)


class ProviderInstanceNotFoundError(ProviderError):
    """Raised when querying an instance that does not exist at the provider."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=404)


class ProviderTimeoutError(ProviderError):
    """Raised when a provider call does not finish within the allowed time."""
    def __init__(self, message: str, provider_id: str = ""):
        super().__init__(message, provider_id=provider_id, status_code=504)


class ProviderUnsupportedOperationError(ProviderError):
    """Raised when a provider does not support a requested operation or capability."""
    def __init__(
        self,
        operation: str,
        provider_id: str = "",
        message: Optional[str] = None,
        capability: Optional[str] = None,
    ):
        resolved = message or f"Provider '{provider_id or 'unknown'}' does not support '{operation}'."
        super().__init__(resolved, provider_id=provider_id, status_code=501)
        self.operation = operation
        self.capability = capability

    def to_response(self) -> Dict[str, Any]:
        """Return a standardized 'not_supported' payload."""
        return UnsupportedOperationResponse(
            provider_id=self.provider_id,
            operation=self.operation,
            message=self.message,
            capability=self.capability,
        ).model_dump()


class BaseGpuProvider(ABC):
    """Abstract interface defining required operations for GPU cloud providers."""

    # True when provision_instance() installs ProvisionRequest.ssh_public_keys on the instance.
    # Providers that cannot must leave this False so callers refuse keys instead of silently dropping them.
    supports_ssh_keys: bool = False

    # True only when provision_instance() can host a notebook workload instead of a model-serving container.
    # Notebook launches also require supports_ssh_keys; providers left False are never picked for notebooks.
    supports_notebooks: bool = False

    # True only when provision_instance() runs ProvisionRequest.container_image instead of the provider's default
    # serving stack, and when it publishes ProvisionRequest.service_ports (returning InstanceHandle.port_mappings).
    supports_custom_images: bool = False
    supports_exposed_ports: bool = False

    # Extended adapter capability declarations (override in concrete adapters as appropriate)
    supports_pause_resume: bool = True
    supports_stop_gpu: bool = True
    supports_spot_pricing: bool = True
    supports_health_telemetry: bool = False
    supports_temperature_telemetry: bool = False
    supports_utilization_telemetry: bool = False
    supports_memory_telemetry: bool = False
    supports_reconciliation: bool = False
    requires_credentials_for_catalog: bool = False
    is_mock: bool = False

    # Serverless GPU capability flags (strictly opt-in; Dedicated adapters default to False)
    supports_serverless_profiles: bool = False
    supports_serverless_endpoints: bool = False
    supports_serverless_create_endpoint: bool = False
    supports_serverless_update_endpoint: bool = False
    supports_serverless_delete_endpoint: bool = False
    supports_serverless_pause_resume_endpoint: bool = False
    supports_serverless_test_endpoint: bool = False
    supports_serverless_submit_job: bool = False
    supports_serverless_job_status: bool = False
    supports_serverless_cancel_job: bool = False
    supports_serverless_logs: bool = False
    supports_serverless_usage: bool = False

    def is_configured(self) -> bool:
        """Whether required credentials/configuration are available for authenticated calls."""
        return True

    def capabilities(self) -> List[str]:
        """Return the sorted list of canonical ProviderCapability values supported by this adapter."""
        caps = {
            ProviderCapability.LIST_GPUS.value,
            ProviderCapability.GET_GPU_SPEC.value,
            ProviderCapability.CHECK_AVAILABILITY.value,
            ProviderCapability.LAUNCH_GPU.value,
            ProviderCapability.GET_INSTANCE_STATUS.value,
            ProviderCapability.GET_PRICING.value,
            ProviderCapability.CHECK_API_HEALTH.value,
        }
        if self.supports_stop_gpu:
            caps.add(ProviderCapability.STOP_GPU.value)
        if self.supports_pause_resume:
            caps.add(ProviderCapability.PAUSE_GPU.value)
            caps.add(ProviderCapability.RESUME_GPU.value)
        if self.supports_spot_pricing:
            caps.add(ProviderCapability.SPOT_PRICING.value)
        if self.supports_ssh_keys:
            caps.add(ProviderCapability.SSH_KEYS.value)
        if self.supports_notebooks:
            caps.add(ProviderCapability.NOTEBOOKS.value)
        if self.supports_custom_images:
            caps.add(ProviderCapability.CUSTOM_IMAGES.value)
        if self.supports_exposed_ports:
            caps.add(ProviderCapability.EXPOSED_PORTS.value)
        if self.supports_reconciliation:
            caps.add(ProviderCapability.RECONCILE_PROVISION.value)
        if self.supports_health_telemetry or self.supports_temperature_telemetry:
            caps.add(ProviderCapability.GET_GPU_TEMPERATURE.value)
        if self.supports_health_telemetry or self.supports_utilization_telemetry:
            caps.add(ProviderCapability.GET_GPU_UTILIZATION.value)
        if self.supports_health_telemetry or self.supports_memory_telemetry:
            caps.add(ProviderCapability.GET_GPU_MEMORY_USAGE.value)
        serverless_flags = (
            (self.supports_serverless_profiles, ProviderCapability.SERVERLESS_PROFILES),
            (self.supports_serverless_endpoints, ProviderCapability.SERVERLESS_ENDPOINTS),
            (self.supports_serverless_create_endpoint, ProviderCapability.SERVERLESS_CREATE_ENDPOINT),
            (self.supports_serverless_update_endpoint, ProviderCapability.SERVERLESS_UPDATE_ENDPOINT),
            (self.supports_serverless_delete_endpoint, ProviderCapability.SERVERLESS_DELETE_ENDPOINT),
            (self.supports_serverless_pause_resume_endpoint, ProviderCapability.SERVERLESS_PAUSE_RESUME_ENDPOINT),
            (self.supports_serverless_test_endpoint, ProviderCapability.SERVERLESS_TEST_ENDPOINT),
            (self.supports_serverless_submit_job, ProviderCapability.SERVERLESS_SUBMIT_JOB),
            (self.supports_serverless_job_status, ProviderCapability.SERVERLESS_JOB_STATUS),
            (self.supports_serverless_cancel_job, ProviderCapability.SERVERLESS_CANCEL_JOB),
            (self.supports_serverless_logs, ProviderCapability.SERVERLESS_LOGS),
            (self.supports_serverless_usage, ProviderCapability.SERVERLESS_USAGE),
        )
        for enabled_flag, cap in serverless_flags:
            if enabled_flag:
                caps.add(cap.value)
        return sorted(caps)

    @staticmethod
    def _capability_key(capability: Union[str, ProviderCapability]) -> str:
        if isinstance(capability, ProviderCapability):
            return capability.value
        return capability.strip().lower()

    def supports_capability(self, capability: Union[str, ProviderCapability]) -> bool:
        """Check whether the adapter declares the requested capability."""
        return self._capability_key(capability) in set(self.capabilities())

    def not_supported_response(self, operation: str, message: Optional[str] = None) -> Dict[str, Any]:
        """Standardized structured payload when an operation is unsupported."""
        return UnsupportedOperationResponse(
            provider_id=self.provider_id,
            operation=operation,
            message=message or f"{self.display_name} does not support '{operation}'.",
            capability=operation,
        ).model_dump()

    def require_capability(self, capability: Union[str, ProviderCapability], operation: Optional[str] = None) -> None:
        """Raise ProviderUnsupportedOperationError when the adapter does not declare a capability."""
        key = self._capability_key(capability)
        if not self.supports_capability(key):
            raise ProviderUnsupportedOperationError(
                operation=operation or key,
                provider_id=self.provider_id,
                message=f"{self.display_name} does not support '{operation or key}'.",
                capability=key,
            )

    def unsupported_features(self, *, notebook: bool = False, container: Optional[ContainerConfig] = None) -> List[str]:
        """Features a workload needs that this provider cannot deliver; empty when it can run the workload."""
        missing = []
        if notebook and not self.supports_notebooks:
            missing.append("notebook workloads")
        if notebook and not self.supports_ssh_keys:
            missing.append("SSH key delivery")
        if container is not None and container.image != DEFAULT_SERVING_IMAGE and not self.supports_custom_images:
            missing.append("custom container images")
        if container is not None and container.service_ports and not self.supports_exposed_ports:
            missing.append("exposed service ports")
        return missing

    def reject_unsupported_container(self, request: ProvisionRequest) -> None:
        """Adapters call this so a container setting they cannot honour fails loudly instead of being dropped."""
        missing = self.unsupported_features(container=ContainerConfig(
            image=request.container_image, service_ports=request.service_ports))
        if missing:
            raise ProviderError(f"{self.display_name} does not support {', '.join(missing)}",
                                provider_id=self.provider_id, status_code=400)

    @property
    @abstractmethod
    def provider_id(self) -> str:
        """Unique provider slug, e.g. 'jarvislabs', 'mock'."""
        pass

    @property
    @abstractmethod
    def display_name(self) -> str:
        """Human-readable provider name, e.g. 'JarvisLabs.ai'."""
        pass

    @abstractmethod
    async def list_offerings(self) -> List[GpuOffering]:
        """Fetch normalized GPU catalog entries with current pricing and availability."""
        pass

    @abstractmethod
    async def check_availability(self, gpu_id: str, region: Optional[str] = None) -> bool:
        """Check whether a specific GPU type can currently be provisioned."""
        pass

    @abstractmethod
    async def provision_instance(self, request: ProvisionRequest) -> InstanceHandle:
        """Provision a GPU instance and configure the serving runtime container."""
        pass

    @abstractmethod
    async def get_instance_status(self, provider_instance_id: str) -> InstanceStatus:
        """Retrieve real-time health, lifecycle state, and hardware telemetry."""
        pass

    @abstractmethod
    async def pause_instance(self, provider_instance_id: str) -> bool:
        """Pause/stop an active GPU instance to preserve volume state while halting compute charges."""
        pass

    @abstractmethod
    async def resume_instance(self, provider_instance_id: str) -> bool:
        """Resume a paused GPU instance."""
        pass

    @abstractmethod
    async def terminate_instance(self, provider_instance_id: str) -> bool:
        """Permanently destroy a GPU instance and release provider compute resources."""
        pass

    async def get_gpu_spec(self, gpu_id: str) -> Optional[GpuOffering]:
        """Look up normalized specifications for a single GPU model offered by this provider."""
        target = (gpu_id or "").strip().lower()
        offerings = await self.list_offerings()
        for offering in offerings:
            if offering.gpu_id.lower() == target or (offering.provider_gpu_id or "").lower() == target:
                return offering
        return None

    async def get_pricing(self, gpu_id: Optional[str] = None) -> List[Dict[str, Any]]:
        """Return normalized pricing entries with original currency and FX conversion metadata."""
        offerings = await self.list_offerings()
        target = gpu_id.strip().lower() if gpu_id else None
        rows: List[Dict[str, Any]] = []
        for offer in offerings:
            if target and offer.gpu_id.lower() != target:
                continue
            rows.append(
                {
                    "provider_id": offer.provider_id,
                    "gpu_id": offer.gpu_id,
                    "pricing_type": offer.pricing_type.value,
                    "region": offer.region,
                    "hourly_price_inr": offer.hourly_price_inr,
                    "hourly_price_usd": offer.hourly_price_usd,
                    "original_price": offer.original_price,
                    "original_currency": offer.original_currency,
                    "conversion_status": offer.conversion_status,
                    "exchange_rate": offer.exchange_rate,
                    "exchange_rate_timestamp": offer.exchange_rate_timestamp,
                }
            )
        return rows

    async def list_instances(self) -> List[InstanceStatus]:
        """List active instances visible at this provider (empty when unsupported or unavailable)."""
        return []

    async def find_instance_by_deployment(self, deployment_id: str) -> Optional[InstanceHandle]:
        """Reconcile an uncertain launch timeout by looking up deployment_id at the provider."""
        return None

    async def check_api_health(self) -> Dict[str, Any]:
        """Verify provider API connectivity and credential readiness (separate from GPU hardware health)."""
        return {
            "provider_id": self.provider_id,
            "display_name": self.display_name,
            "status": "connected" if self.is_configured() else "missing_credentials",
            "configured": self.is_configured(),
            "capabilities": self.capabilities(),
            "checked_at": datetime.now(timezone.utc),
            "data_source": "mock" if self.is_mock else "provider",
        }

    # --- Optional provider-neutral Serverless GPU normalization hooks ---

    serverless_scaling_metrics: tuple[str, ...] = ("queue-depth", "concurrency")

    def normalize_serverless_endpoint_status(self, raw_status: Any, *, max_workers: int = 1) -> Any:
        from providers.serverless import normalize_serverless_endpoint_status

        return normalize_serverless_endpoint_status(raw_status, max_workers=max_workers)

    def normalize_serverless_job_status(self, raw_status: Any) -> Any:
        from providers.serverless import normalize_serverless_job_status

        return normalize_serverless_job_status(raw_status)

    def resolve_serverless_endpoint_url(
        self,
        remote: Dict[str, Any],
        provider_endpoint_id: str,
    ) -> Optional[str]:
        if isinstance(remote, dict):
            url = remote.get("endpoint_url") or remote.get("url")
            if url:
                return str(url)
        return None

    def extract_serverless_worker_and_request_counts(
        self,
        remote: Dict[str, Any],
        *,
        fallback_active: int = 0,
        fallback_reqs: int = 0,
    ) -> tuple[int, int]:
        from providers.serverless import extract_serverless_worker_and_request_counts

        return extract_serverless_worker_and_request_counts(
            remote,
            fallback_active=fallback_active,
            fallback_reqs=fallback_reqs,
        )
