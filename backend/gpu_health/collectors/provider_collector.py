"""
Provider Catalog & Telemetry Collector
======================================
Connects Inferxe's plug-and-play GPU provider registry cleanly to the GPU Health
Check Engine without duplicating health evaluation logic.

Separation of concerns:
- Provider adapters supply API connectivity, active instance identifiers, GPU specs,
  and any telemetry sensors the cloud provider API genuinely returns.
- Missing sensors (e.g. temperature, power, ECC errors on cloud APIs) are NOT added to
  GpuDeviceInfo.capabilities, so GpuHealthEngine marks them UNSUPPORTED cleanly.
- Direct host allocation/compute probes are refused cleanly with CollectorUnavailableError
  unless a local/node driver collector handles that GPU.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Dict, List, Optional

try:
    from gpu_health.core.collector import (
        BaseGpuCollector,
        CollectorUnavailableError,
        DeviceNotFoundError,
    )
    from gpu_health.core.types import (
        GpuDeviceInfo,
        GpuMetrics,
        MetricCapability,
    )
except ImportError:
    from ..core.collector import (  # type: ignore
        BaseGpuCollector,
        CollectorUnavailableError,
        DeviceNotFoundError,
    )
    from ..core.types import (  # type: ignore
        GpuDeviceInfo,
        GpuMetrics,
        MetricCapability,
    )

logger = logging.getLogger("inferxe.gpu_health.provider_collector")


class ProviderCatalogCollector(BaseGpuCollector):
    """Bridge collector surfacing enabled, configured non-mock cloud provider GPUs."""

    def __init__(self, registry=None):
        self._registry = registry
        self._device_index: Dict[str, tuple[GpuDeviceInfo, Optional[GpuMetrics]]] = {}

    @property
    def collector_id(self) -> str:
        return "provider_catalog"

    @property
    def vendor_name(self) -> str:
        return "CloudProvider"

    def _get_registry(self):
        if self._registry is not None:
            return self._registry
        from providers.registry import get_registry
        return get_registry()

    def _active_real_providers(self):
        try:
            reg = self._get_registry()
            return [
                p
                for p in reg.enabled_providers()
                if not getattr(p, "is_mock", False) and p.is_configured()
            ]
        except Exception:
            return []

    def is_available(self) -> bool:
        return len(self._active_real_providers()) > 0

    def invalidate_cache(self, gpu_id: Optional[str] = None) -> None:
        if gpu_id:
            self._device_index.pop(gpu_id, None)
        else:
            self._device_index.clear()

    async def detect_devices(self) -> List[GpuDeviceInfo]:
        devices: List[GpuDeviceInfo] = []
        self._device_index.clear()
        idx_counter = 0

        for provider in self._active_real_providers():
            try:
                instances = await provider.list_instances()
            except Exception as exc:  # noqa: BLE001
                logger.warning("Provider '%s' instance scan skipped: %s", provider.provider_id, type(exc).__name__)
                instances = []

            offerings = []
            try:
                offerings = await provider.list_offerings()
            except Exception as exc:  # noqa: BLE001
                logger.warning("Provider '%s' offerings scan skipped: %s", provider.provider_id, type(exc).__name__)

            spec_by_gid = {o.gpu_id.lower(): o for o in offerings}

            # 1. Active instances supplied by the provider (carry real runtime metrics if supported)
            for inst in instances:
                caps: List[MetricCapability] = [MetricCapability.ACCESSIBILITY]
                if inst.temperature_celsius is not None:
                    caps.append(MetricCapability.THERMAL)
                if inst.gpu_utilization_pct is not None:
                    caps.append(MetricCapability.UTILIZATION)
                if inst.power_draw_watts is not None:
                    caps.append(MetricCapability.POWER)

                matched_spec = spec_by_gid.get((inst.gpu_id or "").lower())
                total_vram_bytes = (matched_spec.vram_gb * (1024 ** 3)) if matched_spec else 0
                used_bytes: Optional[int] = None
                free_bytes: Optional[int] = None
                if inst.memory_used_gb is not None and total_vram_bytes > 0:
                    used_bytes = int(inst.memory_used_gb * (1024 ** 3))
                    free_bytes = max(0, total_vram_bytes - used_bytes)
                    caps.append(MetricCapability.MEMORY_INFO)

                dev_id = f"{provider.provider_id}:{inst.provider_instance_id}"
                info = GpuDeviceInfo(
                    gpu_id=dev_id,
                    device_index=idx_counter,
                    vendor=(matched_spec.vendor if matched_spec and matched_spec.vendor else provider.display_name),
                    model=(matched_spec.name if matched_spec else (inst.gpu_id or "Cloud GPU Instance")),
                    total_vram_bytes=total_vram_bytes,
                    runtime_version=(matched_spec.runtime_family if matched_spec else None),
                    compute_capability=(matched_spec.compute_capability if matched_spec else None),
                    provider_id=provider.provider_id,
                    listing_id=inst.provider_instance_id,
                    capabilities=caps,
                )
                metrics = GpuMetrics(
                    gpu_id=dev_id,
                    vram_used_bytes=used_bytes,
                    vram_free_bytes=free_bytes,
                    temperature_celsius=inst.temperature_celsius,
                    gpu_utilization_pct=inst.gpu_utilization_pct,
                    power_draw_watts=inst.power_draw_watts,
                    timestamp=datetime.now(timezone.utc),
                )
                self._device_index[dev_id] = (info, metrics)
                devices.append(info)
                idx_counter += 1

            # 2. If provider exposes no active running instances yet, expose catalog availability entries
            # without inventing hardware telemetry metrics (capabilities stays minimal).
            if not instances:
                for offer in offerings:
                    dev_id = f"{provider.provider_id}:{offer.gpu_id}"
                    info = GpuDeviceInfo(
                        gpu_id=dev_id,
                        device_index=idx_counter,
                        vendor=offer.vendor or "Unknown",
                        model=offer.name,
                        total_vram_bytes=offer.vram_gb * (1024 ** 3),
                        runtime_version=offer.runtime_family,
                        compute_capability=offer.compute_capability,
                        provider_id=provider.provider_id,
                        listing_id=offer.provider_gpu_id or offer.gpu_id,
                        capabilities=[MetricCapability.ACCESSIBILITY] if offer.is_available else [],
                    )
                    metrics = GpuMetrics(gpu_id=dev_id, timestamp=datetime.now(timezone.utc))
                    self._device_index[dev_id] = (info, metrics)
                    devices.append(info)
                    idx_counter += 1

        return devices

    async def get_device_info(self, gpu_id: str) -> GpuDeviceInfo:
        if gpu_id not in self._device_index:
            await self.detect_devices()
        entry = self._device_index.get(gpu_id)
        if not entry:
            raise DeviceNotFoundError(f"GPU '{gpu_id}' not found in provider catalog.", collector_id=self.collector_id)
        return entry[0]

    async def collect_metrics(self, gpu_id: str) -> GpuMetrics:
        await self.detect_devices()
        entry = self._device_index.get(gpu_id)
        if not entry:
            raise DeviceNotFoundError(f"GPU '{gpu_id}' not found in provider catalog.", collector_id=self.collector_id)
        return entry[1] or GpuMetrics(gpu_id=gpu_id, timestamp=datetime.now(timezone.utc))

    async def test_memory_allocation(self, gpu_id: str, size_bytes: int, timeout_seconds: float) -> bool:
        raise CollectorUnavailableError(
            "Cloud API collector does not execute remote host memory allocation checks.",
            collector_id=self.collector_id,
        )

    async def test_compute(self, gpu_id: str, timeout_seconds: float) -> bool:
        raise CollectorUnavailableError(
            "Cloud API collector does not execute remote host compute checks.",
            collector_id=self.collector_id,
        )
