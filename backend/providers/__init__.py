"""
GPU Infrastructure Provider Adapters
====================================
Plug-and-play provider adapter kit and normalized interfaces for cloud GPU providers.
"""

from __future__ import annotations

import importlib
from typing import Any

from .base import (
    BaseGpuProvider,
    ProviderAuthenticationError,
    ProviderCapacityUnavailableError,
    ProviderError,
    ProviderInstanceNotFoundError,
    ProviderQuotaExceededError,
    ProviderTimeoutError,
    ProviderUnsupportedOperationError,
)
from .capabilities import (
    ProviderCapability,
    ProviderStatusEnum,
    UnsupportedOperationResponse,
)
from .http_client import ProviderAuthConfig, ProviderHttpClient, sanitize_secret_text
from .mock_adapter import MockGpuProvider
from .normalization import (
    ExchangeRateQuote,
    NormalizedPricing,
    canonical_gpu_id,
    convert_currency,
    infer_gpu_vendor,
    load_configured_fx_quote,
    normalize_gpu_offering,
)
from .registry import (
    ProviderRegistry,
    get_provider,
    get_registry,
    list_available_providers,
)
from .rest_adapter import RestGpuProvider
from .types import (
    GpuOffering,
    InstanceHandle,
    InstanceStatus,
    InstanceStatusEnum,
    PricingTypeEnum,
    ProviderHealthCheckResult,
    ProviderRegistryStatus,
    ProvisionRequest,
)

__all__ = [
    "GpuOffering",
    "ProvisionRequest",
    "InstanceHandle",
    "InstanceStatus",
    "InstanceStatusEnum",
    "PricingTypeEnum",
    "ProviderHealthCheckResult",
    "ProviderRegistryStatus",
    "ProviderCapability",
    "ProviderStatusEnum",
    "UnsupportedOperationResponse",
    "BaseGpuProvider",
    "RestGpuProvider",
    "ProviderHttpClient",
    "ProviderAuthConfig",
    "sanitize_secret_text",
    "ExchangeRateQuote",
    "NormalizedPricing",
    "convert_currency",
    "normalize_gpu_offering",
    "canonical_gpu_id",
    "infer_gpu_vendor",
    "load_configured_fx_quote",
    "ProviderError",
    "ProviderAuthenticationError",
    "ProviderQuotaExceededError",
    "ProviderCapacityUnavailableError",
    "ProviderInstanceNotFoundError",
    "ProviderTimeoutError",
    "ProviderUnsupportedOperationError",
    "MockGpuProvider",
    "ProviderRegistry",
    "get_registry",
    "get_provider",
    "list_available_providers",
]


def __getattr__(name: str) -> Any:
    """Resolve optional plugin adapters lazily so deleting a provider folder never breaks `import providers`."""
    optional_map = {
        "JarvisLabsGpuProvider": ".jarvislabs.adapter",
        "RunPodGpuProvider": ".runpod.adapter",
    }
    module_path = optional_map.get(name)
    if module_path is not None:
        try:
            module = importlib.import_module(module_path, package=__name__)
            return getattr(module, name)
        except (ImportError, AttributeError) as exc:
            raise AttributeError(f"Optional provider adapter '{name}' is not installed.") from exc
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
