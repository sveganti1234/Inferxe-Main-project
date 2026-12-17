"""Unit tests for MockLlmProvider and registry discovery."""

from __future__ import annotations

import asyncio

from backend.llm_adapters.base import LlmModelNotFoundError
from backend.llm_adapters.capabilities import LlmCapability, LlmProviderStatusEnum
from backend.llm_adapters.mock.adapter import MockLlmProvider, create_provider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import LlmChatMessage, LlmChatRequest


def test_mock_provider_initialization_and_capabilities() -> None:
    provider = create_provider()
    assert isinstance(provider, MockLlmProvider)
    assert provider.provider_id == "mock"
    assert provider.display_name == "Mock LLM Provider"
    assert provider.is_mock is True
    assert provider.is_configured() is True
    assert provider.supports(LlmCapability.CHAT_COMPLETION)
    assert provider.supports(LlmCapability.STREAMING)
    assert provider.supports(LlmCapability.LIST_MODELS)


def test_mock_list_models() -> None:
    provider = MockLlmProvider()
    models = asyncio.run(provider.list_models())
    assert len(models) == 2
    assert {m.model_id for m in models} == {"mock-llm-7b", "mock-llm-70b"}
    assert all(m.provider_id == "mock" for m in models)


def test_mock_chat_deterministic_and_token_usage() -> None:
    provider = MockLlmProvider()
    req = LlmChatRequest(
        model="mock-llm-7b",
        messages=[LlmChatMessage(role="user", content="Hello Inferxe")],
    )
    resp1 = asyncio.run(provider.chat(req))
    resp2 = asyncio.run(provider.chat(req))

    assert resp1.content == "[mock:mock-llm-7b] Hello Inferxe"
    assert resp1.content == resp2.content
    assert resp1.finish_reason == "stop"
    assert resp1.usage is not None
    assert resp1.usage.prompt_tokens > 0
    assert resp1.usage.completion_tokens > 0
    assert resp1.usage.total_tokens == resp1.usage.prompt_tokens + resp1.usage.completion_tokens


def test_mock_unknown_model_raises_not_found() -> None:
    provider = MockLlmProvider()
    req = LlmChatRequest(
        model="does-not-exist",
        messages=[LlmChatMessage(role="user", content="Hi")],
    )
    try:
        asyncio.run(provider.chat(req))
        assert False, "Expected LlmModelNotFoundError"
    except LlmModelNotFoundError as exc:
        assert exc.status_code == 404


def test_mock_streaming_responses() -> None:
    provider = MockLlmProvider()
    req = LlmChatRequest(
        model="mock-llm-7b",
        messages=[LlmChatMessage(role="user", content="Stream test")],
        stream=True,
    )

    async def _collect():
        return [chunk async for chunk in provider.stream_chat(req)]

    chunks = asyncio.run(_collect())
    assert len(chunks) >= 2
    assert "".join(c.delta for c in chunks) == "[mock:mock-llm-7b] Stream test"
    assert chunks[-1].is_final is True
    assert chunks[-1].finish_reason == "stop"
    assert chunks[-1].usage is not None


def test_mock_health_check_and_registry_discovery() -> None:
    provider = MockLlmProvider()
    health = asyncio.run(provider.health_check())
    assert health.ok is True
    assert health.status == LlmProviderStatusEnum.ENABLED

    registry = LlmProviderRegistry(enabled=["mock"], discover_plugins=True)
    assert registry.is_available("mock") is True
    assert registry.get("mock").is_mock is True
