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
from .mock_collector import MockGpuCollector
from .nvidia_collector import NvidiaGpuCollector


class CollectorRegistry:
    """Registry maintaining active GPU telemetry collectors."""

    def __init__(self):
        self._collectors: Dict[str, BaseGpuCollector] = {}
        # Pre-register core collectors (runtime mock fleet mirrors the 5 marketplace GPUs)
        self.register(MockGpuCollector(include_test_fixtures=False))
        self.register(NvidiaGpuCollector())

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
        1. Honor explicit GPU_HEALTH_COLLECTOR ('nvidia' or 'mock') if configured.
        2. Check whether the website has a real GPU provider enabled:
           - If the website only uses mock providers (no real provider configured),
             use MockGpuCollector so the dashboard mirrors mock cloud GPUs instead of laptop hardware.
           - Otherwise (or when used standalone), try live hardware (nvidia) first, falling back to mock.
        """
        configured = (os.getenv("GPU_HEALTH_COLLECTOR") or "auto").strip().lower()
        if configured == "mock":
            return self._collectors.get("mock", MockGpuCollector(include_test_fixtures=False))
        if configured == "nvidia":
            nvidia = self._collectors.get("nvidia")
            if nvidia and nvidia.is_available():
                return nvidia

        has_real_provider = self._has_real_website_gpu_provider()
        if has_real_provider is False:
            return self._collectors.get("mock", MockGpuCollector(include_test_fixtures=False))

        nvidia = self._collectors.get("nvidia")
        if nvidia and nvidia.is_available():
            return nvidia
        return self._collectors.get("mock", MockGpuCollector(include_test_fixtures=False))


# Global singleton registry
_GLOBAL_REGISTRY = CollectorRegistry()


def get_default_collector() -> BaseGpuCollector:
    """Convenience accessor for preferred collector."""
    return _GLOBAL_REGISTRY.get_preferred_collector()


def get_collector(collector_id: str) -> BaseGpuCollector:
    """Fetch specific collector by ID."""
    return _GLOBAL_REGISTRY.get(collector_id)
