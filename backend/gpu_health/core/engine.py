"""
GPU Health Check Engine Orchestrator
====================================
Central coordinator providing a clean, reusable interface for GPU discovery,
metric scraping, individual check execution, health evaluation, and deployment readiness.
"""

import time
import asyncio
from typing import List, Dict, Optional, Any

from .types import (
    GpuDeviceInfo,
    GpuMetrics,
    CheckResult,
    CheckResultStatus,
    HealthReport,
    HealthStatus,
    AvailabilityStatus,
    DeploymentRequirement,
    ReadinessResult,
)
from .config import HealthThresholds
from .collector import BaseGpuCollector, DeviceNotFoundError, CollectorTimeoutError
from .checks import BaseHealthCheck
from .evaluator import HealthEvaluator
from .readiness import DeploymentReadinessChecker


class GpuHealthEngine:
    """Reusable, framework-independent GPU health evaluation engine."""

    def __init__(
        self,
        collector: Optional[BaseGpuCollector] = None,
        checks: Optional[List[BaseHealthCheck]] = None,
        thresholds: Optional[HealthThresholds] = None,
    ):
        self.collector = collector
        self.checks: Dict[str, BaseHealthCheck] = {}
        if checks is not None:
            for chk in checks:
                self.checks[chk.name] = chk
        else:
            try:
                from gpu_health.checks import get_standard_checks
            except ImportError:
                from ..checks import get_standard_checks  # type: ignore
            for chk in get_standard_checks():
                self.checks[chk.name] = chk

        self.thresholds = thresholds or HealthThresholds.default()
        self.evaluator = HealthEvaluator(thresholds=self.thresholds)
        self.readiness_checker = DeploymentReadinessChecker()

    def set_collector(self, collector: BaseGpuCollector) -> None:
        """Assign or update the active hardware telemetry collector."""
        self.collector = collector

    def register_check(self, check: BaseHealthCheck) -> None:
        """Register an individual health check."""
        self.checks[check.name] = check

    def _ensure_collector(self) -> BaseGpuCollector:
        """Ensure a collector is configured."""
        if not self.collector:
            # Lazy load default registry collector if available
            try:
                from gpu_health.collectors.registry import get_default_collector
            except ImportError:
                from ..collectors.registry import get_default_collector  # type: ignore
            self.collector = get_default_collector()
        return self.collector

    def invalidate_cache(self, gpu_id: Optional[str] = None) -> None:
        """Invalidate cached device info / driver metadata on the active collector."""
        collector = self._ensure_collector()
        collector.invalidate_cache(gpu_id=gpu_id)

    async def detect_gpus(self, timeout_seconds: Optional[float] = None) -> List[GpuDeviceInfo]:
        """Discover all accessible GPUs on the system within configured timeout."""
        collector = self._ensure_collector()
        timeout = timeout_seconds or self.thresholds.check_timeout_seconds
        try:
            return await asyncio.wait_for(collector.detect_devices(), timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise CollectorTimeoutError(
                f"GPU discovery timed out after {timeout:.1f}s.",
                collector_id=collector.collector_id,
            ) from exc

    async def get_gpu_info(self, gpu_id: str, timeout_seconds: Optional[float] = None) -> GpuDeviceInfo:
        """Retrieve static hardware info and capabilities for a specific GPU ID."""
        collector = self._ensure_collector()
        timeout = timeout_seconds or self.thresholds.check_timeout_seconds
        try:
            return await asyncio.wait_for(collector.get_device_info(gpu_id), timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise CollectorTimeoutError(
                f"Fetching GPU info for '{gpu_id}' timed out after {timeout:.1f}s.",
                collector_id=collector.collector_id,
            ) from exc

    async def collect_metrics(self, gpu_id: str, timeout_seconds: Optional[float] = None) -> GpuMetrics:
        """Retrieve real-time hardware telemetry for a specific GPU ID."""
        collector = self._ensure_collector()
        timeout = timeout_seconds or self.thresholds.check_timeout_seconds
        try:
            return await asyncio.wait_for(collector.collect_metrics(gpu_id), timeout=timeout)
        except asyncio.TimeoutError as exc:
            raise CollectorTimeoutError(
                f"Collecting telemetry for '{gpu_id}' timed out after {timeout:.1f}s.",
                collector_id=collector.collector_id,
            ) from exc

    async def run_check(
        self,
        gpu_id: str,
        check_name: str,
        timeout_seconds: Optional[float] = None,
    ) -> CheckResult:
        """Execute a single specified health check."""
        collector = self._ensure_collector()
        if check_name not in self.checks:
            raise ValueError(f"Health check '{check_name}' is not registered.")

        timeout = timeout_seconds or self.thresholds.check_timeout_seconds
        device_info = await self.get_gpu_info(gpu_id, timeout_seconds=timeout)
        metrics = await self.collect_metrics(gpu_id, timeout_seconds=timeout)
        check = self.checks[check_name]

        return await check.execute_safe(
            device_info=device_info,
            metrics=metrics,
            collector=collector,
            thresholds=self.thresholds,
            timeout_seconds=timeout,
        )

    async def run_all_checks(
        self,
        gpu_id: str,
        timeout_seconds: Optional[float] = None,
        overall_timeout_seconds: Optional[float] = None,
    ) -> HealthReport:
        """
        Execute all registered health checks within bounded per-check and overall timeouts,
        evaluate health score, and generate a standardized HealthReport.
        """
        start_time = time.perf_counter()
        collector = self._ensure_collector()
        per_check_timeout = timeout_seconds or self.thresholds.check_timeout_seconds
        overall_timeout = overall_timeout_seconds or self.thresholds.overall_timeout_seconds
        deadline = time.monotonic() + overall_timeout

        check_results: List[CheckResult] = []
        try:
            device_info = await self.get_gpu_info(
                gpu_id,
                timeout_seconds=min(per_check_timeout, max(deadline - time.monotonic(), 0.05)),
            )
        except CollectorTimeoutError as exc:
            elapsed_ms = (time.perf_counter() - start_time) * 1000.0
            check_results.append(
                CheckResult(
                    check_name="accessibility",
                    status=CheckResultStatus.FAILED,
                    message=str(exc),
                    duration_ms=round(elapsed_ms, 2),
                    threshold_applied={"timeout_seconds": min(per_check_timeout, overall_timeout)},
                    error=f"CollectorTimeoutError: {exc}",
                )
            )
            fallback_dev = GpuDeviceInfo(
                gpu_id=gpu_id,
                vendor=collector.vendor_name,
                model="Unknown (Timed Out)",
                total_vram_bytes=0,
            )
            return self.evaluator.evaluate(
                device_info=fallback_dev,
                metrics=GpuMetrics(gpu_id=gpu_id),
                check_results=check_results,
                execution_duration_ms=elapsed_ms,
            )

        remaining = deadline - time.monotonic()
        if remaining <= 0:
            elapsed_ms = (time.perf_counter() - start_time) * 1000.0
            check_results.append(
                CheckResult(
                    check_name="telemetry_collection",
                    status=CheckResultStatus.FAILED,
                    message=f"Health check cycle exceeded overall timeout ({overall_timeout:.1f}s).",
                    duration_ms=round(elapsed_ms, 2),
                    threshold_applied={"overall_timeout_seconds": overall_timeout},
                    error=f"CollectorTimeoutError: Exceeded overall {overall_timeout:.1f}s cycle budget",
                )
            )
            return self.evaluator.evaluate(
                device_info=device_info,
                metrics=GpuMetrics(gpu_id=gpu_id),
                check_results=check_results,
                execution_duration_ms=elapsed_ms,
            )

        try:
            metrics = await self.collect_metrics(
                gpu_id,
                timeout_seconds=min(per_check_timeout, max(remaining, 0.05)),
            )
        except CollectorTimeoutError as exc:
            # Mark telemetry collection timeout cleanly without hanging
            elapsed_ms = (time.perf_counter() - start_time) * 1000.0
            check_results.append(
                CheckResult(
                    check_name="telemetry_collection",
                    status=CheckResultStatus.FAILED,
                    message=str(exc),
                    duration_ms=round(elapsed_ms, 2),
                    threshold_applied={"timeout_seconds": min(per_check_timeout, overall_timeout)},
                    error=f"CollectorTimeoutError: {exc}",
                )
            )
            return self.evaluator.evaluate(
                device_info=device_info,
                metrics=GpuMetrics(gpu_id=gpu_id),
                check_results=check_results,
                execution_duration_ms=elapsed_ms,
            )

        for check in self.checks.values():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                check_results.append(
                    CheckResult(
                        check_name=check.name,
                        status=CheckResultStatus.FAILED,
                        message=f"Check skipped: overall cycle timeout ({overall_timeout:.1f}s) exceeded.",
                        duration_ms=0.0,
                        threshold_applied={"overall_timeout_seconds": overall_timeout},
                        error=f"TimeoutError: Exceeded overall {overall_timeout:.1f}s cycle budget",
                    )
                )
                continue

            result = await check.execute_safe(
                device_info=device_info,
                metrics=metrics,
                collector=collector,
                thresholds=self.thresholds,
                timeout_seconds=min(per_check_timeout, remaining),
            )
            check_results.append(result)

        elapsed_ms = (time.perf_counter() - start_time) * 1000.0

        return self.evaluator.evaluate(
            device_info=device_info,
            metrics=metrics,
            check_results=check_results,
            execution_duration_ms=elapsed_ms,
        )

    async def check_availability(self, gpu_id: str) -> AvailabilityStatus:
        """Determine whether the GPU is available for scheduling."""
        report = await self.run_all_checks(gpu_id=gpu_id)
        return report.availability_status

    async def check_deployment_readiness(
        self,
        gpu_id: str,
        requirement: DeploymentRequirement,
    ) -> ReadinessResult:
        """Evaluate if the GPU can immediately accept a specific workload deployment."""
        report = await self.run_all_checks(gpu_id=gpu_id)
        return self.readiness_checker.evaluate_readiness(report=report, requirement=requirement)
