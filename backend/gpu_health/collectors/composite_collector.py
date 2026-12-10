"""
Composite GPU Collector
=======================
Combines multiple available BaseGpuCollector instances (e.g. local NVIDIA NVML
plus configured cloud provider adapters) into a unified collector interface.
"""

from __future__ import annotations

from typing import Dict, List, Optional

try:
    from gpu_health.core.collector import BaseGpuCollector, DeviceNotFoundError
    from gpu_health.core.types import GpuDeviceInfo, GpuMetrics
except ImportError:
    from ..core.collector import BaseGpuCollector, DeviceNotFoundError  # type: ignore
    from ..core.types import GpuDeviceInfo, GpuMetrics  # type: ignore


class CompositeGpuCollector(BaseGpuCollector):
    """Aggregates devices and telemetry across multiple underlying collectors."""

    def __init__(self, collectors: List[BaseGpuCollector]):
        self._collectors = list(collectors)
        self._owner_map: Dict[str, BaseGpuCollector] = {}

    @property
    def collector_id(self) -> str:
        return "composite"

    @property
    def vendor_name(self) -> str:
        return "Composite"

    def is_available(self) -> bool:
        return any(c.is_available() for c in self._collectors)

    def invalidate_cache(self, gpu_id: Optional[str] = None) -> None:
        for c in self._collectors:
            c.invalidate_cache(gpu_id)

    async def detect_devices(self) -> List[GpuDeviceInfo]:
        devices: List[GpuDeviceInfo] = []
        seen_ids = set()
        self._owner_map.clear()

        for collector in self._collectors:
            if not collector.is_available():
                continue
            for dev in await collector.detect_devices():
                if dev.gpu_id in seen_ids:
                    continue
                seen_ids.add(dev.gpu_id)
                self._owner_map[dev.gpu_id] = collector
                devices.append(dev)
        return devices

    async def _resolve_owner(self, gpu_id: str) -> BaseGpuCollector:
        if gpu_id not in self._owner_map:
            await self.detect_devices()
        owner = self._owner_map.get(gpu_id)
        if owner is None:
            raise DeviceNotFoundError(
                f"GPU '{gpu_id}' is not managed by any active collector.",
                collector_id=self.collector_id,
            )
        return owner

    async def get_device_info(self, gpu_id: str) -> GpuDeviceInfo:
        owner = await self._resolve_owner(gpu_id)
        return await owner.get_device_info(gpu_id)

    async def collect_metrics(self, gpu_id: str) -> GpuMetrics:
        owner = await self._resolve_owner(gpu_id)
        return await owner.collect_metrics(gpu_id)

    async def test_memory_allocation(self, gpu_id: str, size_bytes: int, timeout_seconds: float) -> bool:
        owner = await self._resolve_owner(gpu_id)
        return await owner.test_memory_allocation(gpu_id, size_bytes, timeout_seconds)

    async def test_compute(self, gpu_id: str, timeout_seconds: float) -> bool:
        owner = await self._resolve_owner(gpu_id)
        return await owner.test_compute(gpu_id, timeout_seconds)
