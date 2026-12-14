"""Unit tests for OpenAICompatibleProvider and registry discovery."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from backend.llm_adapters.base import (
    LlmAuthenticationError,
    LlmProviderError,
    LlmRateLimitError,
    LlmTimeoutError,
    LlmUnavailableError,
)
from backend.llm_adapters.http_client import REDACTED, LlmHttpConfig
from backend.llm_adapters.openai_compatible.adapter import OpenAICompatibleProvider
from backend.llm_adapters.registry import LlmProviderRegistry
from backend.llm_adapters.types import LlmChatMessage, LlmChatRequest


def _make_provider(
    handler,
    *,
    api_key: str | None = "sk-test-1234",
    base_url: str = "https://api.example.com/v1",
    custom_headers: dict[str, str] | None = None,
) -> OpenAICompatibleProvider:
    cfg = LlmHttpConfig(
        provider_id="openai_compatible",
        base_url=base_url,
        api_key=api_key,
        auth_type="bearer",
        max_retries=0,
        default_headers=custom_headers or {},
    )
    return OpenAICompatibleProvider(cfg, transport=httpx.MockTransport(handler))


def test_initialization_and_custom_base_url_and_headers() -> None:
    captured_headers: dict[str, str] = {}
    captured_url = ""

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_url
        captured_url = str(request.url)
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, json={"data": [{"id": "gpt-4o"}]})

    provider = _make_provider(
        handler,
        base_url="https://custom.llm.local/v1",
        custom_headers={"X-Custom-Header": "val-1"},
    )
    models = asyncio.run(provider.list_models())
    assert captured_url == "https://custom.llm.local/v1/models"
    assert captured_headers["x-custom-header"] == "val-1"
    assert len(models) == 1
    assert models[0].model_id == "gpt-4o"


def test_chat_completion_parameter_mapping_and_usage() -> None:
    captured_body: dict = {}

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_body
        captured_body = json.loads(request.content.decode("utf-8"))
        return httpx.Response(
            200,
            json={
                "model": "gpt-4o-2024",
                "choices": [{"message": {"content": "Hello!"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
            },
        )

    provider = _make_provider(handler)
    req = LlmChatRequest(
        model="gpt-4o",
        messages=[
            LlmChatMessage(role="system", content="Be concise."),
            LlmChatMessage(role="user", content="Hi"),
        ],
        temperature=0.3,
        max_tokens=100,
        top_p=0.9,
        stop=["END"],
        json_mode=True,
    )
    resp = asyncio.run(provider.chat(req))

    assert captured_body["model"] == "gpt-4o"
    assert captured_body["temperature"] == 0.3
    assert captured_body["max_tokens"] == 100
    assert captured_body["top_p"] == 0.9
    assert captured_body["stop"] == ["END"]
    assert captured_body["response_format"] == {"type": "json_object"}
    assert resp.content == "Hello!"
    assert resp.model == "gpt-4o-2024"
    assert resp.finish_reason == "stop"
    assert resp.usage is not None
    assert resp.usage.total_tokens == 7


def test_chat_missing_token_usage_not_fabricated() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"model": "m1", "choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]},
        )

    provider = _make_provider(handler)
    resp = asyncio.run(
        provider.chat(LlmChatRequest(model="m1", messages=[LlmChatMessage(role="user", content="hi")]))
    )
    assert resp.usage.prompt_tokens == 0
    assert resp.usage.completion_tokens == 0
    assert resp.usage.total_tokens == 0


def test_streaming_chunks_and_done_and_empty_stream() -> None:
    sse_body = (
        'data: {"model":"m1","choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n\n'
        'data: {"model":"m1","choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n'
        "data: [DONE]\n\n"
    )

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=sse_body, headers={"content-type": "text/event-stream"})

    provider = _make_provider(handler)
    req = LlmChatRequest(model="m1", messages=[LlmChatMessage(role="user", content="hi")], stream=True)

    async def _collect(p):
        return [c async for c in p.stream_chat(req)]

    chunks = asyncio.run(_collect(provider))
    assert "".join(c.delta for c in chunks) == "Hello"
    assert chunks[-1].is_final is True

    # Empty stream
    empty_provider = _make_provider(lambda r: httpx.Response(200, text=""))
    empty_chunks = asyncio.run(_collect(empty_provider))
    assert empty_chunks == []


def test_error_mappings_and_secret_sanitization() -> None:
    req = LlmChatRequest(model="m1", messages=[LlmChatMessage(role="user", content="hi")])

    # 401 -> LlmAuthenticationError with secret redacted
    p401 = _make_provider(
        lambda r: httpx.Response(401, json={"error": "bad key sk-test-1234"}),
        api_key="sk-test-1234",
    )
    with pytest.raises(LlmAuthenticationError) as exc401:
        asyncio.run(p401.chat(req))
    assert "sk-test-1234" not in str(exc401.value)
    assert REDACTED in str(exc401.value)

    # 429 -> LlmRateLimitError
    p429 = _make_provider(lambda r: httpx.Response(429, json={"error": "rate limited"}))
    with pytest.raises(LlmRateLimitError):
        asyncio.run(p429.chat(req))

    # 503 -> LlmUnavailableError
    p503 = _make_provider(lambda r: httpx.Response(503, json={"error": "overloaded"}))
    with pytest.raises(LlmUnavailableError):
        asyncio.run(p503.chat(req))

    # Timeout -> LlmTimeoutError
    def timeout_handler(r: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=r)

    p_to = _make_provider(timeout_handler)
    with pytest.raises(LlmTimeoutError):
        asyncio.run(p_to.chat(req))


def test_invalid_json_malformed_response_and_missing_api_key() -> None:
    req = LlmChatRequest(model="m1", messages=[LlmChatMessage(role="user", content="hi")])

    p_bad_json = _make_provider(lambda r: httpx.Response(200, text="not-json"))
    with pytest.raises(LlmProviderError):
        asyncio.run(p_bad_json.chat(req))

    p_malformed = _make_provider(lambda r: httpx.Response(200, json={"unexpected": True}))
    with pytest.raises(LlmProviderError):
        asyncio.run(p_malformed.chat(req))

    p_no_key = _make_provider(lambda r: httpx.Response(200, json={}), api_key=None)
    assert p_no_key.is_configured() is False
    with pytest.raises(LlmAuthenticationError):
        asyncio.run(p_no_key.chat(req))


def test_resource_cleanup_and_registry_discovery(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OPENAI_COMPATIBLE_API_KEY", raising=False)
    registry = LlmProviderRegistry(enabled=["mock", "openai_compatible"], discover_plugins=True)

    # Missing credentials must not crash registry initialization
    assert registry.get("openai_compatible").is_configured() is False
    assert registry.is_available("openai_compatible") is False

    provider = _make_provider(lambda r: httpx.Response(200, json={"data": []}))
    asyncio.run(provider.aclose())
