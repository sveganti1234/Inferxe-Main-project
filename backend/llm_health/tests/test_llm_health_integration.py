"""Integration and edge-case tests for Phase 3E: LLM Health Engine."""

from __future__ import annotations

import asyncio
from typing import List

import httpx

from backend.llm_adapters.base import BaseLlmProvider
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.http_client import LlmHttpConfig
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.nvidia import DEFAULT_NVIDIA_BASE_URL, DEFAULT_NVIDIA_MODEL, NvidiaLlmProvider
from backend.llm_adapters.openai_compatible.adapter import OpenAICompatibleProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
)
from backend.llm_health import LlmHealthEngine, LlmHealthStatus, LlmHealthThresholds


class _ConcurrencyTrackingProvider(BaseLlmProvider):
    def __init__(self, pid: str, tracker: dict[str, int]) -> None:
        self._pid = pid
        self._tracker = tracker

    @property
    def provider_id(self) -> str:
        return self._pid

    @property
    def display_name(self) -> str:
        return pid_name(self._pid)

    async def list_models(self) -> List[LlmModelInfo]:
        return [LlmModelInfo(model_id=f"{self._pid}-m", provider_id=self._pid)]

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(provider_id=self._pid, model=request.model, content="ok")

    async def health_check(self) -> LlmProviderHealthCheckResult:
        self._tracker["active"] += 1
        self._tracker["peak"] = max(self._tracker["peak"], self._tracker["active"])
        try:
            await asyncio.sleep(0.02)
            return LlmProviderHealthCheckResult(
                provider_id=self._pid,
                ok=True,
                status=LlmProviderStatusEnum.ENABLED,
                latency_ms=20.0,
            )
        finally:
            self._tracker["active"] -= 1


def pid_name(pid: str) -> str:
    return f"Provider {pid}"


def test_concurrency_limit_enforced() -> None:
    tracker = {"active": 0, "peak": 0}
    pids = ["p1", "p2", "p3", "p4"]
    registry = LlmProviderRegistry(enabled=pids, discover_plugins=False)
    for pid in pids:
        registry.register(_ConcurrencyTrackingProvider(pid, tracker))

    engine = LlmHealthEngine(registry=registry, max_concurrency=2)
    report = asyncio.run(engine.check_all())
    assert report.total_providers == 4
    assert report.healthy_count == 4
    assert tracker["peak"] <= 2


def test_cancellation_of_ongoing_health_check() -> None:
    tracker = {"active": 0, "peak": 0}
    registry = LlmProviderRegistry(enabled=["p1"], discover_plugins=False)
    registry.register(_ConcurrencyTrackingProvider("p1", tracker))
    engine = LlmHealthEngine(registry=registry)

    async def _run_and_cancel() -> None:
        task = asyncio.create_task(engine.check_provider("p1"))
        await asyncio.sleep(0.005)
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass

    asyncio.run(_run_and_cancel())
    assert tracker["active"] == 0


def test_integration_with_mock_openai_compatible_and_nvidia_adapters() -> None:
    registry = LlmProviderRegistry(
        enabled=["mock", "openai_compatible", "nvidia"],
        discover_plugins=False,
    )
    registry.register(MockLlmProvider())

    # OpenAI-compatible returning empty model list -> DEGRADED
    oai_cfg = LlmHttpConfig(
        provider_id="openai_compatible",
        base_url="https://api.example.com/v1",
        api_key="sk-oai-secret",
        max_retries=0,
    )
    oai = OpenAICompatibleProvider(
        oai_cfg,
        transport=httpx.MockTransport(lambda r: httpx.Response(200, json={"data": []})),
    )
    registry.register(oai)

    # NVIDIA NIM healthy
    nv_cfg = LlmHttpConfig(
        provider_id="nvidia",
        base_url=DEFAULT_NVIDIA_BASE_URL,
        api_key="nvapi-secret-1234",
        max_retries=0,
    )
    nv = NvidiaLlmProvider(
        nv_cfg,
        transport=httpx.MockTransport(
            lambda r: httpx.Response(200, json={"data": [{"id": DEFAULT_NVIDIA_MODEL}]})
        ),
    )
    registry.register(nv)

    engine = LlmHealthEngine(
        registry=registry,
        thresholds=LlmHealthThresholds(warning_latency_ms=5000.0, critical_latency_ms=10000.0),
    )
    sys_report = asyncio.run(engine.check_all())
    assert sys_report.total_providers == 3
    assert sys_report.healthy_count == 2
    assert sys_report.degraded_count == 1
    assert sys_report.overall_status == LlmHealthStatus.DEGRADED
