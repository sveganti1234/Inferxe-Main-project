"""
Deployment Readiness Evaluator
==============================
Evaluates whether a specific GPU is suitable and ready to accept a requested workload deployment.
Considers current physical health, free VRAM, allocation state, and runtime environment.
"""

from typing import List, Optional
from .types import (
    HealthStatus,
    AvailabilityStatus,
    HealthReport,
    DeploymentRequirement,
    ReadinessResult,
)


class DeploymentReadinessChecker:
    """Evaluates GPU readiness for target inference or fine-tuning workloads."""

    def evaluate_readiness(
        self,
        report: HealthReport,
        requirement: DeploymentRequirement,
    ) -> ReadinessResult:
        """
        Compare current GPU state from HealthReport against DeploymentRequirement.
        """
        gpu_id = report.gpu_id
        reasons: List[str] = []
        missing_requirements: List[str] = []

        # 1. Health Status Check
        if report.overall_status in (HealthStatus.CRITICAL, HealthStatus.UNAVAILABLE):
            missing_requirements.append("hardware_health")
            reasons.append(
                f"GPU health is {report.overall_status.value}. Unhealthy hardware cannot accept workloads."
            )
        elif report.health_score is not None and report.health_score < requirement.min_health_score:
            missing_requirements.append("health_score")
            reasons.append(
                f"GPU health score ({report.health_score:.1f}) is below minimum requirement ({requirement.min_health_score:.1f})."
            )

        # 2. Availability Check
        if not requirement.allow_shared:
            if report.availability_status in (AvailabilityStatus.ALLOCATED, AvailabilityStatus.BUSY):
                missing_requirements.append("availability")
                reasons.append(
                    f"GPU is currently {report.availability_status.value} and shared workload allocation is not enabled."
                )

        # 3. VRAM Capacity Check
        # Derive available free VRAM strictly from captured memory telemetry (never fabricate total VRAM as free).
        free_vram: Optional[int] = None
        used_vram: Optional[int] = None
        current_temp: Optional[float] = None

        for check in report.individual_checks:
            if check.metrics.get("vram_free_bytes") is not None:
                free_vram = check.metrics["vram_free_bytes"]
            if check.metrics.get("vram_used_bytes") is not None:
                used_vram = check.metrics["vram_used_bytes"]
            if check.metrics.get("temperature_celsius") is not None:
                current_temp = check.metrics["temperature_celsius"]

        if free_vram is None and used_vram is not None and report.device_info.total_vram_bytes > 0:
            free_vram = max(report.device_info.total_vram_bytes - used_vram, 0)

        if free_vram is None:
            if requirement.required_vram_bytes > 0:
                missing_requirements.append("vram_capacity")
                req_gb = requirement.required_vram_bytes / (1024 ** 3)
                reasons.append(
                    f"Free VRAM telemetry is unavailable; cannot verify minimum {req_gb:.1f} GB VRAM requirement."
                )
        elif free_vram < requirement.required_vram_bytes:
            missing_requirements.append("vram_capacity")
            req_gb = requirement.required_vram_bytes / (1024 ** 3)
            avail_gb = free_vram / (1024 ** 3)
            reasons.append(
                f"Insufficient free VRAM: requested {req_gb:.1f} GB, but only {avail_gb:.1f} GB available."
            )

        # 4. Temperature Check
        if current_temp is not None:
            if current_temp > requirement.max_acceptable_temp_celsius:
                missing_requirements.append("temperature")
                reasons.append(
                    f"Current GPU temperature ({current_temp:.1f}°C) exceeds workload threshold ({requirement.max_acceptable_temp_celsius:.1f}°C)."
                )

        # 5. Runtime Environment Check
        if requirement.required_runtime:
            import re
            req_rt = requirement.required_runtime.strip().lower()
            device_rt = (report.device_info.runtime_version or "").strip().lower()
            vendor = (report.device_info.vendor or "").strip().lower()

            def _parse_ver(text: str):
                m = re.search(r"([0-9]+(?:\.[0-9]+)*)", text)
                if not m:
                    return None
                return tuple(int(p) for p in m.group(1).split("."))

            matched = False
            if req_rt in device_rt or req_rt in vendor:
                matched = True
            elif req_rt.startswith("cuda") and "cuda" in device_rt:
                req_ver = _parse_ver(req_rt)
                dev_ver = _parse_ver(device_rt)
                if req_ver is None:
                    matched = True
                elif dev_ver is not None:
                    matched = dev_ver >= req_ver

            if not matched:
                missing_requirements.append("runtime_compatibility")
                reasons.append(
                    f"Required runtime '{requirement.required_runtime}' not matched by device runtime '{report.device_info.runtime_version}'."
                )

        # 6. Compute Capability Check
        if requirement.min_compute_capability:
            import re as _re
            def _parse_cc(val: Optional[str]):
                if not val:
                    return None
                m = _re.search(r"([0-9]+(?:\.[0-9]+)*)", str(val))
                if not m:
                    return None
                return tuple(int(p) for p in m.group(1).split("."))

            req_cc = _parse_cc(requirement.min_compute_capability)
            dev_cc = _parse_cc(report.device_info.compute_capability)
            if req_cc is not None:
                if dev_cc is None:
                    missing_requirements.append("compute_capability")
                    reasons.append(
                        f"Minimum compute capability '{requirement.min_compute_capability}' required, "
                        f"but device '{gpu_id}' does not report compute capability."
                    )
                elif dev_cc < req_cc:
                    missing_requirements.append("compute_capability")
                    reasons.append(
                        f"Compute capability {report.device_info.compute_capability} is below minimum required {requirement.min_compute_capability}."
                    )

        # 7. Conclusion
        is_ready = len(missing_requirements) == 0
        is_mock = (report.source or "").lower() == "mock"

        if is_ready:
            ready_prefix = "[Mock Readiness] " if is_mock else ""
            vram_note = f"{free_vram / (1024 ** 3):.1f} GB free VRAM available" if free_vram is not None else "0.0 GB required"
            reasons.append(
                f"{ready_prefix}GPU {gpu_id} is healthy and satisfies all resource requirements ({vram_note})."
            )
        elif is_mock:
            reasons = [r if r.startswith("[Mock Readiness]") else f"[Mock Readiness] {r}" for r in reasons]

        return ReadinessResult(
            gpu_id=gpu_id,
            is_ready=is_ready,
            is_mock=is_mock,
            source=report.source,
            overall_status=report.overall_status,
            availability_status=report.availability_status,
            reasons=reasons,
            missing_requirements=missing_requirements,
            current_vram_available_bytes=free_vram,
            current_temp_celsius=current_temp,
        )
