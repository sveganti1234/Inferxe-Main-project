"""Unit tests for the reusable LLM provider template."""

from __future__ import annotations

import asyncio

import pytest

from backend.llm_adapters.base import BaseLlmProvider, LlmAuthenticationError
from backend.llm_adapters.capabilities import LlmCapability, LlmProviderStatusEnum
from backend.llm_adapters.http_client import LlmHttpConfig
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.template import TemplateLlmProvider, create_provider
from backend.llm_adapters.types import LlmChatMessage, LlmChatRequest


def test_template_import_and_factory() -> None:
    provider = create_provider()
    assert isinstance(provider, BaseLlmProvider)
    assert isinstance(provider, TemplateLlmProvider)
    assert provider.provider_id == "template"
    assert provider.display_name == "Template LLM Provider"


def test_template_capabilities() -> None:
    provider = TemplateLlmProvider()
    assert provider.supports(LlmCapability.CHAT_COMPLETION)
    assert provider.supports(LlmCapability.LIST_MODELS)
    assert provider.supports(LlmCapability.STREAMING)
    assert provider.supports(LlmCapability.JSON_MODE)
    assert provider.supports(LlmCapability.SYSTEM_PROMPT)


def test_template_missing_credentials_handled_safely(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("TEMPLATE_LLM_API_KEY", raising=False)
    provider = TemplateLlmProvider()
    assert provider.is_configured() is False

    health = asyncio.run(provider.health_check())
    assert health.ok is False
    assert health.status == LlmProviderStatusEnum.MISSING_CREDENTIALS

    req = LlmChatRequest(
        model="template-chat-1",
        messages=[LlmChatMessage(role="user", content="hello")],
    )
    with pytest.raises(LlmAuthenticationError):
        asyncio.run(provider.chat(req))


def test_template_chat_stream_models_and_health_no_network() -> None:
    cfg = LlmHttpConfig(
        provider_id="template",
        base_url="https://api.example.com/v1",
        api_key="tmpl-secret-9999",
    )
    provider = TemplateLlmProvider(config=cfg)
    assert provider.is_configured() is True
    assert "tmpl-secret-9999" not in repr(cfg)

    models = asyncio.run(provider.list_models())
    assert len(models) == 1
    assert models[0].model_id == "template-chat-1"

    req = LlmChatRequest(
        model="template-chat-1",
        messages=[LlmChatMessage(role="user", content="hello")],
    )
    resp = asyncio.run(provider.chat(req))
    assert resp.content == "[template:template-chat-1] hello"
    assert "tmpl-secret-9999" not in resp.content

    async def _collect():
        return [c async for c in provider.stream_chat(req)]

    chunks = asyncio.run(_collect())
    assert "".join(c.delta for c in chunks) == "[template:template-chat-1] stream-ok"
    assert chunks[-1].is_final is True

    health = asyncio.run(provider.health_check())
    assert health.ok is True
    assert health.status == LlmProviderStatusEnum.ENABLED


def test_template_not_discovered_by_registry() -> None:
    registry = LlmProviderRegistry(enabled=["mock", "template"], discover_plugins=True)
    registered_ids = [p.provider_id for p in registry.list_all()]
    assert "mock" in registered_ids
    assert "template" not in registered_ids
    assert registry.is_available("template") is False
