"""Unit tests for Phase 3B: individual LLM health checks."""

from __future__ import annotations

import asyncio
from typing import List

from backend.llm_adapters.base import (
    BaseLlmProvider,
    LlmAuthenticationError,
    LlmUnsupportedOperationError,
)
from backend.llm_adapters.capabilities import LlmCapability, LlmProviderStatusEnum
from backend.llm_adapters.mock import MockLlmProvider
from backend.llm_adapters.types import (
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmProviderHealthCheckResult,
)
from backend.llm_health.checks import (
    ConfigurationCheck,
    ConnectivityHealthCheck,
    LatencyThresholdCheck,
    ModelListingCheck,
    get_standard_llm_checks,
)
from backend.llm_health.core.config import LlmHealthThresholds
from backend.llm_health.core.types import LlmCheckStatus


class _CustomProvider(BaseLlmProvider):
    def __init__(
        self,
        *,
        configured: bool = True,
        supports_models: bool = True,
        models: List[LlmModelInfo] | None = None,
        health_latency_ms: float = 10.0,
        health_ok: bool = True,
        health_exc: Exception | None = None,
        delay_seconds: float = 0.0,
    ) -> None:
        self._configured = configured
        self._supports_models = supports_models
        self._models = models if models is not None else []
        self._health_latency_ms = health_latency_ms
        self._health_ok = health_ok
        self._health_exc = health_exc
        self._delay_seconds = delay_seconds

    @property
    def provider_id(self) -> str:
        return "custom"

    @property
    def display_name(self) -> str:
        return "Custom"

    def is_configured(self) -> bool:
        return self._configured

    def capabilities(self) -> List[str]:
        caps = super().capabilities()
        if not self._supports_models:
            caps = [c for c in caps if c != LlmCapability.LIST_MODELS.value]
        return caps

    async def list_models(self) -> List[LlmModelInfo]:
        if not self._supports_models:
            raise LlmUnsupportedOperationError("list_models", provider_id=self.provider_id)
        return list(self._models)

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(provider_id=self.provider_id, model=request.model, content="ok")

    async def health_check(self) -> LlmProviderHealthCheckResult:
        if self._delay_seconds > 0:
            await asyncio.sleep(self._delay_seconds)
        if self._health_exc is not None:
            raise self._health_exc
        return LlmProviderHealthCheckResult(
            provider_id=self.provider_id,
            ok=self._health_ok,
            status=LlmProviderStatusEnum.ENABLED if self._health_ok else LlmProviderStatusEnum.UNAVAILABLE,
            latency_ms=self._health_latency_ms,
            message="ok" if self._health_ok else "down",
        )


def test_configuration_check_states() -> None:
    mock = MockLlmProvider()
    assert asyncio.run(ConfigurationCheck(enabled=True).run(mock)).status == LlmCheckStatus.PASSED
    assert asyncio.run(ConfigurationCheck(enabled=False).run(mock)).status == LlmCheckStatus.UNAVAILABLE

    unconf = _CustomProvider(configured=False)
    res = asyncio.run(ConfigurationCheck(enabled=True).run(unconf))
    assert res.status == LlmCheckStatus.UNAVAILABLE
    assert "not configured" in res.message.lower()


def test_connectivity_check_pass_auth_error_and_timeout() -> None:
    mock = MockLlmProvider()
    res_ok = asyncio.run(ConnectivityHealthCheck().run(mock))
    assert res_ok.status == LlmCheckStatus.PASSED

    auth_err_provider = _CustomProvider(
        health_exc=LlmAuthenticationError("bad Bearer sk-secret-1234", provider_id="custom")
    )
    res_auth = asyncio.run(ConnectivityHealthCheck().run(auth_err_provider))
    assert res_auth.status == LlmCheckStatus.FAILED
    assert res_auth.error is not None
    assert "sk-secret-1234" not in res_auth.error

    slow_provider = _CustomProvider(delay_seconds=0.2)
    res_to = asyncio.run(
        ConnectivityHealthCheck().run(
            slow_provider,
            LlmHealthThresholds(check_timeout_seconds=0.02),
        )
    )
    assert res_to.status == LlmCheckStatus.FAILED
    assert "timed out" in res_to.message.lower()


def test_model_listing_check_supported_empty_and_unsupported() -> None:
    mock = MockLlmProvider()
    res_ok = asyncio.run(ModelListingCheck().run(mock))
    assert res_ok.status == LlmCheckStatus.PASSED
    assert res_ok.details["model_count"] == 2

    empty_provider = _CustomProvider(models=[])
    res_empty = asyncio.run(ModelListingCheck().run(empty_provider))
    assert res_empty.status == LlmCheckStatus.WARNING

    no_models_cap = _CustomProvider(supports_models=False)
    res_unsup = asyncio.run(ModelListingCheck().run(no_models_cap))
    assert res_unsup.status == LlmCheckStatus.UNSUPPORTED


def test_latency_threshold_check_passed_warning_and_critical() -> None:
    thresholds = LlmHealthThresholds(warning_latency_ms=100.0, critical_latency_ms=500.0)

    fast = _CustomProvider(health_latency_ms=50.0)
    assert asyncio.run(LatencyThresholdCheck().run(fast, thresholds)).status == LlmCheckStatus.PASSED

    warn = _CustomProvider(health_latency_ms=200.0)
    assert asyncio.run(LatencyThresholdCheck().run(warn, thresholds)).status == LlmCheckStatus.WARNING

    crit = _CustomProvider(health_latency_ms=600.0)
    assert asyncio.run(LatencyThresholdCheck().run(crit, thresholds)).status == LlmCheckStatus.FAILED


def test_get_standard_llm_checks() -> None:
    checks = get_standard_llm_checks()
    assert [c.name for c in checks] == ["configuration", "connectivity", "models", "latency"]
