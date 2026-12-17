"""Unit tests for Phase 3D: LlmHealthEngine orchestration."""

from __future__ import annotations

import asyncio
from typing import List

from backend.llm_adapters.base import BaseLlmProvider, LlmAuthenticationError
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
)
from backend.llm_health import (
    LlmHealthEngine,
    LlmHealthStatus,
    LlmHealthThresholds,
)


class _StubLlmProvider(BaseLlmProvider):
    def __init__(
        self,
        pid: str,
        *,
        configured: bool = True,
        health_ok: bool = True,
        health_exc: Exception | None = None,
        delay_seconds: float = 0.0,
        latency_ms: float = 10.0,
    ) -> None:
        self._pid = pid
        self._configured = configured
        self._health_ok = health_ok
        self._health_exc = health_exc
        self._delay_seconds = delay_seconds
        self._latency_ms = latency_ms

    @property
    def provider_id(self) -> str:
        return self._pid

    @property
    def display_name(self) -> str:
        return f"Stub {self._pid}"

    def is_configured(self) -> bool:
        return self._configured

    async def list_models(self) -> List[LlmModelInfo]:
        return [LlmModelInfo(model_id=f"{self._pid}-1", provider_id=self._pid)]

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(provider_id=self._pid, model=request.model, content="ok")

    async def health_check(self) -> LlmProviderHealthCheckResult:
        if self._delay_seconds > 0:
            await asyncio.sleep(self._delay_seconds)
        if self._health_exc is not None:
            raise self._health_exc
        return LlmProviderHealthCheckResult(
            provider_id=self._pid,
            ok=self._health_ok,
            status=LlmProviderStatusEnum.ENABLED if self._health_ok else LlmProviderStatusEnum.UNAVAILABLE,
            latency_ms=self._latency_ms,
        )


def test_check_provider_healthy_and_unknown() -> None:
    registry = LlmProviderRegistry(enabled=["mock"], discover_plugins=False)
    registry.register(MockLlmProvider())
    engine = LlmHealthEngine(registry=registry)

    ok_report = asyncio.run(engine.check_provider("mock"))
    assert ok_report.status == LlmHealthStatus.HEALTHY
    assert ok_report.score == 100.0
    assert ok_report.provider_id == "mock"

    unknown_report = asyncio.run(engine.check_provider("missing"))
    assert unknown_report.status == LlmHealthStatus.UNKNOWN
    assert unknown_report.score is None
    assert len(unknown_report.errors) == 1


def test_check_all_concurrent_and_isolated_failures() -> None:
    registry = LlmProviderRegistry(
        enabled=["mock", "broken", "unconf", "disabled"],
        discover_plugins=False,
    )
    registry.register(MockLlmProvider())
    registry.register(
        _StubLlmProvider(
            "broken",
            health_exc=LlmAuthenticationError("401 Bearer sk-secret-9999", provider_id="broken"),
        )
    )
    registry.register(_StubLlmProvider("unconf", configured=False))
    registry.register(_StubLlmProvider("disabled", configured=True))
    registry.disable_provider("disabled")

    engine = LlmHealthEngine(registry=registry, max_concurrency=2)
    sys_report = asyncio.run(engine.check_all(include_disabled=True, include_unconfigured=True))

    assert sys_report.total_providers == 4
    assert sys_report.healthy_count == 1
    assert sys_report.unhealthy_count == 1
    assert sys_report.unknown_count == 2
    assert sys_report.overall_status == LlmHealthStatus.UNHEALTHY

    by_id = {r.provider_id: r for r in sys_report.providers}
    assert by_id["mock"].status == LlmHealthStatus.HEALTHY
    assert by_id["broken"].status == LlmHealthStatus.UNHEALTHY
    assert "sk-secret-9999" not in " ".join(by_id["broken"].errors)
    assert by_id["unconf"].status == LlmHealthStatus.UNKNOWN
    assert by_id["disabled"].status == LlmHealthStatus.UNKNOWN


def test_check_all_empty_registry() -> None:
    registry = LlmProviderRegistry(enabled=[], discover_plugins=False)
    engine = LlmHealthEngine(registry=registry)
    sys_report = asyncio.run(engine.check_all())
    assert sys_report.total_providers == 0
    assert sys_report.overall_status == LlmHealthStatus.UNKNOWN


def test_engine_timeout_handling() -> None:
    registry = LlmProviderRegistry(enabled=["slow"], discover_plugins=False)
    registry.register(_StubLlmProvider("slow", delay_seconds=0.2))
    engine = LlmHealthEngine(
        registry=registry,
        thresholds=LlmHealthThresholds(check_timeout_seconds=0.02),
    )
    report = asyncio.run(engine.check_provider("slow"))
    assert report.status == LlmHealthStatus.UNHEALTHY
    assert any("timed out" in e.lower() for e in report.errors)
