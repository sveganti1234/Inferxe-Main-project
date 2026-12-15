"""Unit tests for Phase 3A: LLM Health Check Engine core types, config, and base check."""

from __future__ import annotations

import asyncio
from typing import Optional

import pytest
from pydantic import ValidationError

from backend.llm_adapters.base import BaseLlmProvider
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_health import (
    BaseLlmHealthCheck,
    LlmCheckResult,
    LlmCheckStatus,
    LlmHealthStatus,
    LlmHealthThresholds,
    LlmProviderHealthReport,
    LlmSystemHealthReport,
)


def test_health_status_and_check_status_enums() -> None:
    assert {s.value for s in LlmHealthStatus} == {"healthy", "degraded", "unhealthy", "unknown"}
    assert {s.value for s in LlmCheckStatus} == {
        "passed",
        "warning",
        "failed",
        "unsupported",
        "unavailable",
    }


def test_thresholds_defaults_and_validation() -> None:
    defaults = LlmHealthThresholds.default()
    assert defaults.check_timeout_seconds == 10.0
    assert defaults.warning_latency_ms < defaults.critical_latency_ms

    with pytest.raises(ValidationError):
        LlmHealthThresholds(check_timeout_seconds=0)

    with pytest.raises(ValidationError):
        LlmHealthThresholds(warning_latency_ms=5000.0, critical_latency_ms=1000.0)

    with pytest.raises(ValidationError):
        LlmHealthThresholds(warning_penalty=-1.0)


def test_report_models_and_base_check_contract() -> None:
    with pytest.raises(TypeError):
        BaseLlmHealthCheck()  # type: ignore[abstract]

    class _DummyCheck(BaseLlmHealthCheck):
        @property
        def name(self) -> str:
            return "dummy"

        async def run(
            self,
            provider: BaseLlmProvider,
            thresholds: Optional[LlmHealthThresholds] = None,
        ) -> LlmCheckResult:
            return LlmCheckResult(
                check_name=self.name,
                status=LlmCheckStatus.PASSED,
                message=f"ok:{provider.provider_id}",
            )

    chk = _DummyCheck()
    res = asyncio.run(chk.run(MockLlmProvider()))
    assert res.check_name == "dummy"
    assert res.status == LlmCheckStatus.PASSED

    report = LlmProviderHealthReport(
        provider_id="mock",
        display_name="Mock LLM Provider",
        status=LlmHealthStatus.HEALTHY,
        score=100.0,
        configured=True,
        check_results=[res],
    )
    sys_report = LlmSystemHealthReport(
        overall_status=LlmHealthStatus.HEALTHY,
        total_providers=1,
        healthy_count=1,
        providers=[report],
    )
    assert sys_report.overall_status == LlmHealthStatus.HEALTHY
    assert sys_report.providers[0].score == 100.0
