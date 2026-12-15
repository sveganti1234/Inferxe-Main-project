"""Unit tests for Phase 1 of the reusable LLM Adapter core (`backend/llm_adapters/`)."""

from __future__ import annotations

import asyncio
import pytest
from pydantic import ValidationError

from backend.llm_adapters import (
    BaseLlmProvider,
    LlmAuthenticationError,
    LlmCapability,
    LlmChatMessage,
    LlmChatRequest,
    LlmChatResponse,
    LlmModelInfo,
    LlmModelNotFoundError,
    LlmProviderError,
    LlmProviderHealthCheckResult,
    LlmProviderRegistryStatus,
    LlmProviderStatusEnum,
    LlmQuotaExceededError,
    LlmRateLimitError,
    LlmStreamChunk,
    LlmTimeoutError,
    LlmTokenUsage,
    LlmUnavailableError,
    LlmUnsupportedOperationError,
)


class DummyLlmProvider(BaseLlmProvider):
    supports_streaming = False
    supports_json_mode = True

    @property
    def provider_id(self) -> str:
        return "dummy"

    @property
    def display_name(self) -> str:
        return "Dummy LLM"

    async def list_models(self):
        return [
            LlmModelInfo(
                model_id="dummy-7b",
                canonical_name="dummy/7b",
                provider_id=self.provider_id,
                context_window=8192,
                input_usd_per_1m=0.1,
                output_usd_per_1m=0.2,
                capabilities=self.capabilities(),
            )
        ]

    async def chat(self, request: LlmChatRequest) -> LlmChatResponse:
        return LlmChatResponse(
            provider_id=self.provider_id,
            model=request.model,
            content="ok",
            finish_reason="stop",
            usage=LlmTokenUsage(prompt_tokens=4, completion_tokens=1, total_tokens=5),
            latency_ms=12.5,
        )

    async def health_check(self) -> LlmProviderHealthCheckResult:
        return LlmProviderHealthCheckResult(
            provider_id=self.provider_id,
            status=LlmProviderStatusEnum.CONNECTED.value,
            ok=True,
            latency_ms=8.0,
            message="reachable",
        )


def test_base_provider_is_abstract():
    with pytest.raises(TypeError):
        BaseLlmProvider()  # type: ignore[abstract]


def test_capabilities_and_unsupported_operation():
    provider = DummyLlmProvider()
    caps = provider.capabilities()
    assert LlmCapability.CHAT_COMPLETION.value in caps
    assert LlmCapability.JSON_MODE.value in caps
    assert LlmCapability.STREAMING.value not in caps
    assert provider.supports(LlmCapability.JSON_MODE) is True
    assert provider.supports(LlmCapability.STREAMING) is False

    with pytest.raises(LlmUnsupportedOperationError) as exc_info:
        provider.require_capability(LlmCapability.STREAMING, "stream_chat")
    payload = exc_info.value.to_response()
    assert payload["supported"] is False
    assert payload["status"] == "not_supported"
    assert payload["provider_id"] == "dummy"
    assert payload["capability"] == "streaming"


def test_async_provider_operations():
    provider = DummyLlmProvider()
    models = asyncio.run(provider.list_models())
    assert len(models) == 1
    assert models[0].model_id == "dummy-7b"

    req = LlmChatRequest(
        model="dummy-7b",
        messages=[LlmChatMessage(role="user", content="Hello")],
    )
    resp = asyncio.run(provider.chat(req))
    assert resp.content == "ok"
    assert resp.usage.total_tokens == 5

    health = asyncio.run(provider.health_check())
    assert health.ok is True
    assert health.status == "connected"


def test_pydantic_schemas_and_validation():
    with pytest.raises(ValidationError):
        LlmChatRequest(model="", messages=[])

    chunk = LlmStreamChunk(provider_id="dummy", model="dummy-7b", delta="hi", is_final=True)
    assert chunk.delta == "hi"
    assert chunk.is_final is True

    reg_status = LlmProviderRegistryStatus(
        provider_id="dummy",
        display_name="Dummy LLM",
        status=LlmProviderStatusEnum.ENABLED.value,
        enabled=True,
        configured=True,
        capabilities=[LlmCapability.CHAT_COMPLETION.value],
    )
    assert reg_status.is_mock is False


def test_typed_exception_hierarchy():
    cases = [
        (LlmAuthenticationError("bad key", provider_id="openai"), 401),
        (LlmRateLimitError("slow down", provider_id="openai"), 429),
        (LlmQuotaExceededError("no credits", provider_id="openai"), 402),
        (LlmModelNotFoundError("missing", provider_id="openai"), 404),
        (LlmTimeoutError("timed out", provider_id="openai"), 504),
        (LlmUnavailableError("down", provider_id="openai"), 503),
        (LlmUnsupportedOperationError("embeddings", provider_id="openai"), 501),
    ]
    for err, expected_code in cases:
        assert isinstance(err, LlmProviderError)
        assert err.status_code == expected_code
        assert err.provider_id == "openai"
