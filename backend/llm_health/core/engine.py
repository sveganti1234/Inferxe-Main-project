"""
LLM Health Check Engine Orchestrator
====================================
Connects `LlmProviderRegistry`, pluggable `BaseLlmHealthCheck` modules, and
`LlmHealthEvaluator` into a concurrent, framework-independent async engine.
"""

from __future__ import annotations

import asyncio
from typing import Dict, List, Optional

from backend.llm_adapters.base import BaseLlmProvider, LlmProviderError
from backend.llm_adapters.http_client import sanitize_secret_text
from backend.llm_adapters.registry import LlmProviderRegistry, get_llm_registry

from ..checks import get_standard_llm_checks
from .checks import BaseLlmHealthCheck
from .config import LlmHealthThresholds
from .evaluator import LlmHealthEvaluator
from .types import (
    LlmCheckResult,
    LlmCheckStatus,
    LlmHealthStatus,
    LlmProviderHealthReport,
    LlmSystemHealthReport,
)


class LlmHealthEngine:
    """Reusable, framework-independent LLM health monitoring engine."""

    def __init__(
        self,
        registry: Optional[LlmProviderRegistry] = None,
        thresholds: Optional[LlmHealthThresholds] = None,
        checks: Optional[List[BaseLlmHealthCheck]] = None,
        *,
        max_concurrency: int = 5,
    ) -> None:
        self.registry = registry or get_llm_registry()
        self.thresholds = thresholds or LlmHealthThresholds.default()
        self.checks: List[BaseLlmHealthCheck] = (
            list(checks) if checks is not None else get_standard_llm_checks()
        )
        self.evaluator = LlmHealthEvaluator(thresholds=self.thresholds)
        self.max_concurrency = max(1, max_concurrency)

    def _is_enabled(self, provider_id: str) -> bool:
        return any(p.provider_id == provider_id for p in self.registry.list_enabled())

    async def _run_single_check(
        self,
        check: BaseLlmHealthCheck,
        provider: BaseLlmProvider,
    ) -> LlmCheckResult:
        try:
            return await asyncio.wait_for(
                check.run(provider, self.thresholds),
                timeout=self.thresholds.check_timeout_seconds,
            )
        except asyncio.TimeoutError:
            msg = f"{check.name} check timed out after {self.thresholds.check_timeout_seconds:.1f}s."
            return LlmCheckResult(
                check_name=check.name,
                status=LlmCheckStatus.FAILED,
                message=msg,
                error=msg,
            )
        except Exception as exc:  # noqa: BLE001
            safe = sanitize_secret_text(str(exc) or type(exc).__name__)
            return LlmCheckResult(
                check_name=check.name,
                status=LlmCheckStatus.FAILED,
                message=f"{check.name} check failed.",
                error=safe,
            )

    async def check_provider(self, provider_id: str) -> LlmProviderHealthReport:
        """Run all configured health checks for a single registered provider."""
        try:
            provider = self.registry.get(provider_id)
        except LlmProviderError as exc:
            safe_err = sanitize_secret_text(str(exc))
            return LlmProviderHealthReport(
                provider_id=provider_id,
                display_name=provider_id,
                status=LlmHealthStatus.UNKNOWN,
                score=None,
                configured=False,
                enabled=False,
                errors=[safe_err],
            )

        enabled = self._is_enabled(provider.provider_id)
        configured = provider.is_configured()
        if not enabled or not configured:
            return self.evaluator.evaluate(
                provider_id=provider.provider_id,
                display_name=provider.display_name,
                check_results=[],
                configured=configured,
                enabled=enabled,
            )

        results: List[LlmCheckResult] = []
        for check in self.checks:
            results.append(await self._run_single_check(check, provider))

        return self.evaluator.evaluate(
            provider_id=provider.provider_id,
            display_name=provider.display_name,
            check_results=results,
            configured=configured,
            enabled=enabled,
        )

    async def check_all(
        self,
        *,
        include_disabled: bool = False,
        include_unconfigured: bool = True,
    ) -> LlmSystemHealthReport:
        """Concurrently check all matching providers and aggregate system health."""
        candidates = (
            self.registry.list_all() if include_disabled else self.registry.list_enabled()
        )
        if not include_unconfigured:
            candidates = [p for p in candidates if p.is_configured()]

        if not candidates:
            return LlmSystemHealthReport(overall_status=LlmHealthStatus.UNKNOWN)

        semaphore = asyncio.Semaphore(self.max_concurrency)

        async def _bounded_check(pid: str) -> LlmProviderHealthReport:
            async with semaphore:
                return await self.check_provider(pid)

        raw_reports = await asyncio.gather(
            *(_bounded_check(p.provider_id) for p in candidates),
            return_exceptions=True,
        )

        reports: List[LlmProviderHealthReport] = []
        for provider, outcome in zip(candidates, raw_reports):
            if isinstance(outcome, BaseException):
                safe_err = sanitize_secret_text(str(outcome) or type(outcome).__name__)
                reports.append(
                    LlmProviderHealthReport(
                        provider_id=provider.provider_id,
                        display_name=provider.display_name,
                        status=LlmHealthStatus.UNHEALTHY,
                        score=0.0,
                        configured=provider.is_configured(),
                        enabled=self._is_enabled(provider.provider_id),
                        errors=[safe_err],
                    )
                )
            else:
                reports.append(outcome)

        counts: Dict[LlmHealthStatus, int] = {
            LlmHealthStatus.HEALTHY: 0,
            LlmHealthStatus.DEGRADED: 0,
            LlmHealthStatus.UNHEALTHY: 0,
            LlmHealthStatus.UNKNOWN: 0,
        }
        for r in reports:
            counts[r.status] += 1

        if counts[LlmHealthStatus.UNHEALTHY] > 0:
            overall = LlmHealthStatus.UNHEALTHY
        elif counts[LlmHealthStatus.DEGRADED] > 0:
            overall = LlmHealthStatus.DEGRADED
        elif counts[LlmHealthStatus.HEALTHY] > 0:
            overall = LlmHealthStatus.HEALTHY
        else:
            overall = LlmHealthStatus.UNKNOWN

        return LlmSystemHealthReport(
            overall_status=overall,
            total_providers=len(reports),
            healthy_count=counts[LlmHealthStatus.HEALTHY],
            degraded_count=counts[LlmHealthStatus.DEGRADED],
            unhealthy_count=counts[LlmHealthStatus.UNHEALTHY],
            unknown_count=counts[LlmHealthStatus.UNKNOWN],
            providers=reports,
        )
