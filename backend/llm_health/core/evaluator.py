"""
LLM Health Evaluator & Scoring Engine
=====================================
Synthesizes individual LLM health-check results into a standardized
`LlmProviderHealthReport` with deterministic scoring (0-100) and status
classification (`HEALTHY`, `DEGRADED`, `UNHEALTHY`, `UNKNOWN`).
"""

from __future__ import annotations

from typing import Dict, List, Optional

from backend.llm_adapters.http_client import sanitize_secret_text

from .config import LlmHealthThresholds
from .types import (
    LlmCheckResult,
    LlmCheckStatus,
    LlmHealthStatus,
    LlmProviderHealthReport,
)

_CRITICAL_CHECKS = frozenset({"configuration", "connectivity"})


class LlmHealthEvaluator:
    """Evaluates individual LLM health checks into a unified provider report."""

    def __init__(self, thresholds: Optional[LlmHealthThresholds] = None) -> None:
        self.thresholds = thresholds or LlmHealthThresholds.default()

    def evaluate(
        self,
        *,
        provider_id: str,
        display_name: str,
        check_results: List[LlmCheckResult],
        configured: bool = True,
        enabled: bool = True,
        critical_checks: Optional[frozenset] = None,
    ) -> LlmProviderHealthReport:
        """Compute status, 0-100 score, and sanitized errors from check results.

        critical_checks: checks whose failure means UNHEALTHY (default: configuration, connectivity;
        model reports pass their own, e.g. availability).
        """
        critical = _CRITICAL_CHECKS if critical_checks is None else critical_checks
        supported_checks: List[str] = []
        unsupported_checks: List[str] = []
        errors: List[str] = []
        latency_ms: Optional[float] = None

        # Deduplicate by check_name so repeated checks for the same dimension
        # are not double-penalized.
        unique_checks: Dict[str, LlmCheckResult] = {}
        for res in check_results:
            unique_checks[res.check_name] = res

        for res in unique_checks.values():
            if res.status in (LlmCheckStatus.UNSUPPORTED, LlmCheckStatus.UNAVAILABLE):
                unsupported_checks.append(res.check_name)
            else:
                supported_checks.append(res.check_name)

            if res.error:
                errors.append(f"{res.check_name}: {sanitize_secret_text(res.error)}")
            elif res.status == LlmCheckStatus.FAILED and res.message:
                errors.append(f"{res.check_name}: {sanitize_secret_text(res.message)}")

        # Prefer connectivity or latency check for overall provider latency (a model's chat probe for a model).
        for preferred in ("connectivity", "latency", "probe"):
            if preferred in unique_checks and unique_checks[preferred].latency_ms is not None:
                latency_ms = unique_checks[preferred].latency_ms
                break
        if latency_ms is None:
            for res in unique_checks.values():
                if res.latency_ms is not None:
                    latency_ms = res.latency_ms
                    break

        if not enabled or not configured or not unique_checks:
            return LlmProviderHealthReport(
                provider_id=provider_id,
                display_name=display_name,
                status=LlmHealthStatus.UNKNOWN,
                score=None,
                configured=configured,
                enabled=enabled,
                latency_ms=latency_ms,
                check_results=list(check_results),
                supported_checks=supported_checks,
                unsupported_checks=unsupported_checks,
                errors=errors,
            )

        has_critical_failure = any(
            res.status == LlmCheckStatus.FAILED and res.check_name in critical
            for res in unique_checks.values()
        )
        has_any_failure = any(
            res.status == LlmCheckStatus.FAILED for res in unique_checks.values()
        )
        has_warning = any(
            res.status == LlmCheckStatus.WARNING for res in unique_checks.values()
        )

        # Deterministic scoring: start at 100, penalize only supported WARNING/FAILED checks.
        score = 100.0
        for res in unique_checks.values():
            if res.status == LlmCheckStatus.WARNING:
                score -= self.thresholds.warning_penalty
            elif res.status == LlmCheckStatus.FAILED:
                score -= self.thresholds.failure_penalty
        score = max(0.0, min(100.0, round(score, 2)))

        if has_critical_failure:
            status = LlmHealthStatus.UNHEALTHY
        elif has_any_failure or has_warning:
            status = LlmHealthStatus.DEGRADED
        else:
            status = LlmHealthStatus.HEALTHY

        return LlmProviderHealthReport(
            provider_id=provider_id,
            display_name=display_name,
            status=status,
            score=score,
            configured=configured,
            enabled=enabled,
            latency_ms=latency_ms,
            check_results=list(check_results),
            supported_checks=supported_checks,
            unsupported_checks=unsupported_checks,
            errors=errors,
        )
