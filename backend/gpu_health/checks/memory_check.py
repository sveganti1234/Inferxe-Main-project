"""
Memory Health Check
===================
Verifies total installed VRAM, reports memory pressure, and conducts a safe,
bounded micro-allocation test to verify page table and memory controller integrity.
"""

from typing import Optional
try:
    from gpu_health.core.checks import BaseHealthCheck
    from gpu_health.core.types import (
        CheckResult,
        CheckResultStatus,
        GpuDeviceInfo,
        GpuMetrics,
        MetricCapability,
    )
    from gpu_health.core.config import HealthThresholds
    from gpu_health.core.collector import BaseGpuCollector
except ImportError:
    from ..core.checks import BaseHealthCheck  # type: ignore
    from ..core.types import (  # type: ignore
        CheckResult,
        CheckResultStatus,
        GpuDeviceInfo,
        GpuMetrics,
        MetricCapability,
    )
    from ..core.config import HealthThresholds  # type: ignore
    from ..core.collector import BaseGpuCollector  # type: ignore


class MemoryCheck(BaseHealthCheck):
    """Verifies VRAM status and conducts safe bounded allocation testing."""

    @property
    def name(self) -> str:
        return "memory"

    @property
    def required_capability(self) -> Optional[MetricCapability]:
        return MetricCapability.MEMORY_INFO

    async def run(
        self,
        device_info: GpuDeviceInfo,
        metrics: GpuMetrics,
        collector: BaseGpuCollector,
        thresholds: HealthThresholds,
    ) -> CheckResult:
        total_vram = device_info.total_vram_bytes
        used_vram = metrics.vram_used_bytes
        free_vram = metrics.vram_free_bytes

        if total_vram is None or total_vram <= 0:
            return CheckResult(
                check_name=self.name,
                status=CheckResultStatus.FAILED,
                message="Total VRAM reported as 0 or invalid.",
                metrics={"total_vram_bytes": total_vram},
                error="InvalidMemoryCapacityError: Device reported zero or missing total VRAM",
            )

        # Derive usage percentage safely from whichever telemetry fields exist
        usage_pct = metrics.vram_usage_pct
        if usage_pct is None and used_vram is not None:
            usage_pct = round((used_vram / total_vram) * 100.0, 2)
        elif usage_pct is None and free_vram is not None:
            inferred_used = max(total_vram - free_vram, 0)
            usage_pct = round((inferred_used / total_vram) * 100.0, 2)

        # Guard against missing telemetry while MEMORY_INFO was claimed
        if used_vram is None and free_vram is None and usage_pct is None:
            return CheckResult(
                check_name=self.name,
                status=CheckResultStatus.UNAVAILABLE,
                message="VRAM usage telemetry unavailable from driver; cannot verify memory pressure.",
                metrics={
                    "total_vram_bytes": total_vram,
                    "vram_used_bytes": None,
                    "vram_free_bytes": None,
                    "usage_pct": None,
                },
                error="MemoryTelemetryUnavailable: Real-time VRAM usage and free counters missing",
            )

        # Run safe bounded micro-allocation test if capability supported
        alloc_tested = MetricCapability.MEMORY_ALLOCATION in device_info.capabilities
        alloc_ok = True
        if alloc_tested:
            alloc_ok = await collector.test_memory_allocation(
                gpu_id=device_info.gpu_id,
                size_bytes=thresholds.safe_alloc_test_bytes,
                timeout_seconds=thresholds.check_timeout_seconds,
            )

        if not alloc_ok:
            return CheckResult(
                check_name=self.name,
                status=CheckResultStatus.FAILED,
                message=f"Bounded memory allocation test failed for {thresholds.safe_alloc_test_bytes / (1024**2):.1f}MB.",
                metrics={
                    "total_vram_bytes": total_vram,
                    "vram_used_bytes": used_vram,
                    "vram_free_bytes": free_vram,
                    "usage_pct": usage_pct,
                    "allocation_tested": True,
                },
                error="MemoryAllocationError: Driver failed to allocate test buffer",
            )

        free_gb_label = f"{free_vram / (1024 ** 3):.1f} GB" if free_vram is not None else "unknown"
        base_metrics = {
            "total_vram_bytes": total_vram,
            "vram_used_bytes": used_vram,
            "vram_free_bytes": free_vram,
            "usage_pct": usage_pct,
            "allocation_tested": alloc_tested,
        }

        # Check critical threshold first, then warning threshold (without dividing None)
        if usage_pct is not None and usage_pct >= thresholds.critical_vram_pct:
            return CheckResult(
                check_name=self.name,
                status=CheckResultStatus.WARNING,
                message=f"VRAM nearly full ({usage_pct:.1f}% used, critical >= {thresholds.critical_vram_pct:.0f}%). Free: {free_gb_label}.",
                metrics=base_metrics,
                threshold_applied={"critical_vram_pct": thresholds.critical_vram_pct},
            )

        if usage_pct is not None and usage_pct >= thresholds.warning_vram_pct:
            return CheckResult(
                check_name=self.name,
                status=CheckResultStatus.WARNING,
                message=f"High VRAM pressure ({usage_pct:.1f}% used, warning >= {thresholds.warning_vram_pct:.0f}%). Free: {free_gb_label}.",
                metrics=base_metrics,
                threshold_applied={"warning_vram_pct": thresholds.warning_vram_pct},
            )

        total_gb = round(total_vram / (1024 ** 3), 1)
        usage_label = f"{usage_pct:.1f}% used" if usage_pct is not None else "usage unknown"
        alloc_note = "Bounded alloc OK." if alloc_tested else "Bounded alloc unsupported (CUDA runtime unavailable)."

        return CheckResult(
            check_name=self.name,
            status=CheckResultStatus.PASSED,
            message=f"VRAM healthy: {free_gb_label} free of {total_gb} GB ({usage_label}). {alloc_note}",
            metrics=base_metrics,
        )
