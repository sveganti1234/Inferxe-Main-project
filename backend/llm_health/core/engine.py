"""
LLM Health Check Engine Orchestrator
====================================
Connects `LlmProviderRegistry`, pluggable `BaseLlmHealthCheck` modules, and
`LlmHealthEvaluator` into a concurrent, framework-independent async engine.
"""

from __future__ import annotations

import asyncio
import time
from typing import Dict, List, Optional, Sequence

from backend.llm_adapters.base import BaseLlmProvider, LlmProviderError, LlmUnsupportedOperationError
from backend.llm_adapters.capabilities import LlmCapability
from backend.llm_adapters.http_client import sanitize_secret_text
from backend.llm_adapters.registry import LlmProviderRegistry, get_llm_registry
from backend.llm_adapters.types import LlmChatMessage, LlmChatRequest, LlmModelInfo

from ..checks import get_standard_llm_checks
from .checks import BaseLlmHealthCheck
from .config import LlmHealthThresholds
from .evaluator import LlmHealthEvaluator
from .types import (
    LlmCheckResult,
    LlmCheckStatus,
    LlmHealthStatus,
    LlmModelHealthReport,
    LlmProviderHealthReport,
    LlmSystemHealthReport,
)

_MODEL_CRITICAL_CHECKS = frozenset({"availability"})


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

    def _model_report(
        self,
        provider: BaseLlmProvider,
        model_id: str,
        display_name: str,
        results: List[LlmCheckResult],
        *,
        configured: bool,
        enabled: bool,
    ) -> LlmModelHealthReport:
        base = self.evaluator.evaluate(
            provider_id=provider.provider_id,
            display_name=display_name,
            check_results=results,
            configured=configured,
            enabled=enabled,
            critical_checks=_MODEL_CRITICAL_CHECKS,
        )
        return LlmModelHealthReport(
            provider_id=provider.provider_id,
            model_id=model_id,
            display_name=display_name,
            status=base.status,
            score=base.score,
            configured=configured,
            enabled=enabled,
            latency_ms=base.latency_ms,
            check_results=base.check_results,
            errors=base.errors,
            checked_at=base.checked_at,
        )

    async def _probe_model(self, provider: BaseLlmProvider, model_id: str) -> LlmCheckResult:
        """One-token chat completion (paid inference: runs only when model_probe_enabled)."""
        timeout = self.thresholds.check_timeout_seconds
        start = time.perf_counter()
        try:
            response = await asyncio.wait_for(
                provider.chat(LlmChatRequest(
                    model=model_id,
                    messages=[LlmChatMessage(role="user", content="ping")],
                    max_tokens=1,
                    temperature=0.0,
                    timeout_seconds=timeout,
                    metadata={"purpose": "llm_health_probe"},
                )),
                timeout=timeout,
            )
        except asyncio.TimeoutError:
            msg = f"Chat probe timed out after {timeout:.1f}s."
            return LlmCheckResult(check_name="probe", status=LlmCheckStatus.FAILED, message=msg, error=msg,
                                  latency_ms=round((time.perf_counter() - start) * 1000.0, 2))
        except LlmUnsupportedOperationError as exc:
            return LlmCheckResult(check_name="probe", status=LlmCheckStatus.UNSUPPORTED,
                                  message=sanitize_secret_text(str(exc)))
        except Exception as exc:  # noqa: BLE001 - provider and transport errors are a failed probe
            safe = sanitize_secret_text(str(exc) or type(exc).__name__)
            return LlmCheckResult(check_name="probe", status=LlmCheckStatus.FAILED, message="Chat probe failed.",
                                  error=safe, latency_ms=round((time.perf_counter() - start) * 1000.0, 2))
        latency = response.latency_ms if response.latency_ms is not None else round((time.perf_counter() - start) * 1000.0, 2)
        status = LlmCheckStatus.PASSED
        if latency >= self.thresholds.critical_latency_ms:
            status = LlmCheckStatus.FAILED
        elif latency >= self.thresholds.warning_latency_ms:
            status = LlmCheckStatus.WARNING
        return LlmCheckResult(check_name="probe", status=status, message=f"Chat probe answered in {latency:.0f} ms.",
                              latency_ms=latency)

    async def check_models(
        self,
        provider_id: str,
        model_ids: Optional[Sequence[str]] = None,
        *,
        probe: Optional[bool] = None,
    ) -> List[LlmModelHealthReport]:
        """Model-level health for one provider.

        Each model gets an 'availability' check from the provider's list_models() (no inference). With probe
        (default: thresholds.model_probe_enabled, which is off) each available model also gets a one-token chat
        probe. At most thresholds.max_models_per_provider models are checked. Without model_ids the listed models
        are checked; an unknown, disabled or unconfigured provider, or one that cannot list models, yields no
        reports then (its provider-level report already records why). Explicit model_ids always get a report.
        """
        run_probe = self.thresholds.model_probe_enabled if probe is None else probe
        limit = self.thresholds.max_models_per_provider
        try:
            provider = self.registry.get(provider_id)
        except LlmProviderError:
            return []
        enabled = self._is_enabled(provider.provider_id)
        configured = provider.is_configured()
        requested = list(dict.fromkeys(m for m in (model_ids or []) if m))[:limit]

        if not enabled or not configured:
            return [self._model_report(provider, m, m, [], configured=configured, enabled=enabled) for m in requested]

        listed: Optional[Dict[str, LlmModelInfo]] = None
        listing_error: Optional[str] = None
        listing_unsupported = not provider.supports(LlmCapability.LIST_MODELS)
        start = time.perf_counter()
        if not listing_unsupported:
            try:
                models = await asyncio.wait_for(provider.list_models(), timeout=self.thresholds.check_timeout_seconds)
                listed = {m.model_id: m for m in (models or [])}
            except asyncio.TimeoutError:
                listing_error = f"Model listing timed out after {self.thresholds.check_timeout_seconds:.1f}s."
            except LlmUnsupportedOperationError:
                listing_unsupported = True
            except Exception as exc:  # noqa: BLE001
                listing_error = sanitize_secret_text(str(exc) or type(exc).__name__)
        listing_ms = round((time.perf_counter() - start) * 1000.0, 2)

        targets = requested or (list(listed)[:limit] if listed else [])
        reports: List[LlmModelHealthReport] = []
        for model_id in targets:
            info = (listed or {}).get(model_id)
            name = (info.display_name if info and info.display_name else None) or model_id
            if listing_unsupported:
                availability = LlmCheckResult(check_name="availability", status=LlmCheckStatus.UNSUPPORTED,
                                              message="Provider does not support model listing.")
            elif listing_error is not None:
                availability = LlmCheckResult(check_name="availability", status=LlmCheckStatus.FAILED,
                                              message="Model listing failed.", error=listing_error, latency_ms=listing_ms)
            elif info is None:
                availability = LlmCheckResult(check_name="availability", status=LlmCheckStatus.FAILED,
                                              message=f"Model '{model_id}' is not listed by the provider.",
                                              error="Model not listed by provider.", latency_ms=listing_ms)
            elif not info.enabled:
                availability = LlmCheckResult(check_name="availability", status=LlmCheckStatus.WARNING,
                                              message="Model is listed but disabled.", latency_ms=listing_ms)
            else:
                availability = LlmCheckResult(check_name="availability", status=LlmCheckStatus.PASSED,
                                              message="Model is listed and enabled.", latency_ms=listing_ms)
            results = [availability]
            if run_probe and availability.status in (LlmCheckStatus.PASSED, LlmCheckStatus.UNSUPPORTED):
                results.append(await self._probe_model(provider, model_id))
            reports.append(self._model_report(provider, model_id, name, results, configured=configured, enabled=enabled))
        return reports

    async def check_all(
        self,
        *,
        include_disabled: bool = False,
        include_unconfigured: bool = True,
        include_models: bool = False,
    ) -> LlmSystemHealthReport:
        """Concurrently check all matching providers and aggregate system health.

        include_models also runs check_models() for every enabled, configured provider (listing only unless probes
        are enabled in the thresholds); provider counts and overall status still describe providers only.
        """
        system = await self._check_providers(include_disabled=include_disabled, include_unconfigured=include_unconfigured)
        if include_models:
            semaphore = asyncio.Semaphore(self.max_concurrency)

            async def _bounded_models(pid: str) -> List[LlmModelHealthReport]:
                async with semaphore:
                    return await self.check_models(pid)

            eligible = [r.provider_id for r in system.providers if r.enabled and r.configured]
            outcomes = await asyncio.gather(*(_bounded_models(pid) for pid in eligible), return_exceptions=True)
            system.models = [m for o in outcomes if not isinstance(o, BaseException) for m in o]
        return system

    async def _check_providers(
        self,
        *,
        include_disabled: bool,
        include_unconfigured: bool,
    ) -> LlmSystemHealthReport:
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
