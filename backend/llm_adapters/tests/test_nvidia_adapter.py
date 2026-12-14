"""Unit tests for NvidiaLlmProvider and LlmProviderRegistry discovery."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from backend.llm_adapters.base import (
    LlmAuthenticationError,
    LlmTimeoutError,
    LlmUnavailableError,
)
from backend.llm_adapters.capabilities import LlmProviderStatusEnum
from backend.llm_adapters.http_client import REDACTED, LlmHttpConfig
from backend.llm_adapters.nvidia import (
    DEFAULT_NVIDIA_BASE_URL,
    DEFAULT_NVIDIA_MODEL,
    NvidiaLlmProvider,
    create_provider,
)
from backend.llm_adapters.openai_compatible.adapter import OpenAICompatibleProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import LlmChatMessage, LlmChatRequest


def _make_nvidia(
    handler,
    *,
    api_key: str | None = "nvapi-test-secret-1234",
    base_url: str = DEFAULT_NVIDIA_BASE_URL,
) -> NvidiaLlmProvider:
    cfg = LlmHttpConfig(
        provider_id="nvidia",
        base_url=base_url,
        api_key=api_key,
        auth_type="bearer",
        max_retries=0,
    )
    return NvidiaLlmProvider(config=cfg, transport=httpx.MockTransport(handler))


def test_nvidia_initialization_inheritance_and_factory(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NVIDIA_API_KEY", "nvapi-env-secret")
    monkeypatch.delenv("NVIDIA_BASE_URL", raising=False)
    monkeypatch.delenv("NVIDIA_MODEL", raising=False)

    provider = create_provider()
    assert isinstance(provider, NvidiaLlmProvider)
    assert isinstance(provider, OpenAICompatibleProvider)
    assert provider.provider_id == "nvidia"
    assert provider.display_name == "NVIDIA NIM"
    assert provider._config.base_url == DEFAULT_NVIDIA_BASE_URL
    assert provider.default_model == DEFAULT_NVIDIA_MODEL
    assert provider.is_configured() is True


def test_nvidia_missing_credentials_handled_safely(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
    provider = NvidiaLlmProvider()
    assert provider.is_configured() is False

    health = asyncio.run(provider.health_check())
    assert health.ok is False
    assert health.status == LlmProviderStatusEnum.MISSING_CREDENTIALS

    req = LlmChatRequest(
        model=DEFAULT_NVIDIA_MODEL,
        messages=[LlmChatMessage(role="user", content="hello")],
    )
    with pytest.raises(LlmAuthenticationError):
        asyncio.run(provider.chat(req))


def test_nvidia_endpoint_auth_header_and_models() -> None:
    captured_url = ""
    captured_headers: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_url
        captured_url = str(request.url)
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, json={"data": [{"id": DEFAULT_NVIDIA_MODEL}]})

    provider = _make_nvidia(handler)
    models = asyncio.run(provider.list_models())
    assert captured_url == f"{DEFAULT_NVIDIA_BASE_URL}/models"
    assert captured_headers["authorization"] == "Bearer nvapi-test-secret-1234"
    assert len(models) == 1
    assert models[0].model_id == DEFAULT_NVIDIA_MODEL
    assert models[0].provider_id == "nvidia"


def test_nvidia_chat_completion_and_streaming() -> None:
    def chat_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "model": DEFAULT_NVIDIA_MODEL,
                "choices": [{"message": {"content": "NIM reply"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
            },
        )

    provider = _make_nvidia(chat_handler)
    req = LlmChatRequest(
        model=DEFAULT_NVIDIA_MODEL,
        messages=[LlmChatMessage(role="user", content="hi")],
    )
    resp = asyncio.run(provider.chat(req))
    assert resp.provider_id == "nvidia"
    assert resp.content == "NIM reply"
    assert resp.usage.total_tokens == 6

    sse_body = (
        f'data: {{"model":"{DEFAULT_NVIDIA_MODEL}","choices":[{{"delta":{{"content":"NIM "}},"finish_reason":null}}]}}\n\n'
        f'data: {{"model":"{DEFAULT_NVIDIA_MODEL}","choices":[{{"delta":{{"content":"stream"}},"finish_reason":"stop"}}]}}\n\n'
        "data: [DONE]\n\n"
    )
    stream_provider = _make_nvidia(
        lambda r: httpx.Response(200, text=sse_body, headers={"content-type": "text/event-stream"})
    )

    async def _collect():
        return [c async for c in stream_provider.stream_chat(req)]

    chunks = asyncio.run(_collect())
    assert "".join(c.delta for c in chunks) == "NIM stream"
    assert chunks[-1].is_final is True


def test_nvidia_health_check_errors_timeouts_and_secret_redaction() -> None:
    ok_provider = _make_nvidia(lambda r: httpx.Response(200, json={"data": []}))
    health = asyncio.run(ok_provider.health_check())
    assert health.ok is True
    assert health.status == LlmProviderStatusEnum.ENABLED

    req = LlmChatRequest(
        model=DEFAULT_NVIDIA_MODEL,
        messages=[LlmChatMessage(role="user", content="hi")],
    )

    p401 = _make_nvidia(
        lambda r: httpx.Response(401, json={"error": "invalid nvapi-test-secret-1234"}),
        api_key="nvapi-test-secret-1234",
    )
    with pytest.raises(LlmAuthenticationError) as exc401:
        asyncio.run(p401.chat(req))
    assert "nvapi-test-secret-1234" not in str(exc401.value)
    assert REDACTED in str(exc401.value)

    p503 = _make_nvidia(lambda r: httpx.Response(503, json={"error": "unavailable"}))
    with pytest.raises(LlmUnavailableError):
        asyncio.run(p503.chat(req))

    def timeout_handler(r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=r)

    p_to = _make_nvidia(timeout_handler)
    with pytest.raises(LlmTimeoutError):
        asyncio.run(p_to.chat(req))


def test_nvidia_registry_discovery_and_enable_disable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("NVIDIA_API_KEY", raising=False)
    registry = LlmProviderRegistry(enabled=["mock", "nvidia"], discover_plugins=True)

    # Discovered without crashing even when NVIDIA_API_KEY is absent
    assert registry.get("nvidia").provider_id == "nvidia"
    assert registry.is_available("nvidia") is False

    registry.disable_provider("nvidia")
    assert "nvidia" not in [p.provider_id for p in registry.list_enabled()]
    registry.enable_provider("nvidia")
    assert "nvidia" in [p.provider_id for p in registry.list_enabled()]
