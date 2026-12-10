"""
Collector Registry
==================
Central discovery and instantiation registry for GPU telemetry collectors.
"""

import os
from typing import Dict, List, Optional
try:
    from gpu_health.core.collector import BaseGpuCollector
except ImportError:
    from ..core.collector import BaseGpuCollector  # type: ignore
from .composite_collector import CompositeGpuCollector
from .mock_collector import MockGpuCollector
from .nvidia_collector import NvidiaGpuCollector
from .provider_collector import ProviderCatalogCollector


class CollectorRegistry:
    """Registry maintaining active GPU telemetry collectors."""

    def __init__(self):
        self._collectors: Dict[str, BaseGpuCollector] = {}
        # Pre-register core collectors (runtime mock fleet mirrors the 5 marketplace GPUs)
        self.register(MockGpuCollector(include_test_fixtures=False))
        self.register(NvidiaGpuCollector())
        self.register(ProviderCatalogCollector())

    def register(self, collector: BaseGpuCollector) -> None:
        """Register a new collector adapter."""
        self._collectors[collector.collector_id.lower()] = collector

    def get(self, collector_id: str) -> BaseGpuCollector:
        """Fetch collector by id."""
        key = collector_id.lower()
        if key not in self._collectors:
            raise KeyError(f"Collector '{collector_id}' is not registered. Available: {list(self._collectors.keys())}")
        return self._collectors[key]

    def list_collectors(self) -> List[str]:
        """List registered collector keys."""
        return list(self._collectors.keys())

    @staticmethod
    def _has_real_website_gpu_provider() -> Optional[bool]:
        """
        Inspect Inferxe's ProviderRegistry to see whether any real (non-mock) cloud GPU
        provider is enabled. Returns None if providers package is unavailable (standalone use).
        """
        try:
            from providers.registry import get_registry
            enabled = get_registry().enabled_providers()
            return any(getattr(p, "provider_id", "").lower() != "mock" for p in enabled)
        except Exception:
            return None

    def get_preferred_collector(self) -> BaseGpuCollector:
        """
        Select the active GPU collector:
        1. Honor explicit GPU_HEALTH_COLLECTOR ('nvidia', 'provider_catalog', 'composite', or 'mock').
        2. Check whether the website has a real GPU provider enabled:
           - If only mock providers are enabled, use MockGpuCollector cleanly.
           - Otherwise, combine local NVIDIA telemetry (if present) and configured cloud providers.
        """
        configured = (os.getenv("GPU_HEALTH_COLLECTOR") or "auto").strip().lower()
        if configured == "mock":
            return self._collectors.get("mock", MockGpuCollector(include_test_fixtures=False))
        if configured == "nvidia":
            nvidia = self._collectors.get("nvidia")
            if nvidia and nvidia.is_available():
                return nvidia
        if configured == "provider_catalog":
            provider_col = self._collectors.get("provider_catalog")
            if provider_col and provider_col.is_available():
                return provider_col

        has_real_provider = self._has_real_website_gpu_provider()
        if has_real_provider is False:
            return self._collectors.get("mock", MockGpuCollector(include_test_fixtures=False))

        nvidia = self._collectors.get("nvidia")
        provider_col = self._collectors.get("provider_catalog")
        active_collectors: List[BaseGpuCollector] = []
        if nvidia and nvidia.is_available():
            active_collectors.append(nvidia)
        if provider_col and provider_col.is_available():
            active_collectors.append(provider_col)

        if len(active_collectors) == 1:
            return active_collectors[0]
        if len(active_collectors) > 1:
            return CompositeGpuCollector(active_collectors)
        return self._collectors.get("mock", MockGpuCollector(include_test_fixtures=False))


# Global singleton registry
_GLOBAL_REGISTRY = CollectorRegistry()


def get_default_collector() -> BaseGpuCollector:
    """Convenience accessor for preferred collector."""
    return _GLOBAL_REGISTRY.get_preferred_collector()


def get_collector(collector_id: str) -> BaseGpuCollector:
    """Fetch specific collector by ID."""
    return _GLOBAL_REGISTRY.get(collector_id)
