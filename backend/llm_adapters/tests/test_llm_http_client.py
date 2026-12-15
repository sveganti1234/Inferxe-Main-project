"""Unit tests for LlmHttpClient and LlmHttpConfig."""

from __future__ import annotations

import asyncio
from typing import List

import httpx
import pytest

from backend.llm_adapters.base import (
    LlmAuthenticationError,
    LlmModelNotFoundError,
    LlmProviderError,
    LlmRateLimitError,
    LlmTimeoutError,
    LlmUnavailableError,
)
from backend.llm_adapters.http_client import REDACTED, LlmHttpClient, LlmHttpConfig


def test_bearer_token_auth_and_get_request() -> None:
    captured_headers: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, json={"models": ["gpt-4o"]})

    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com/v1",
        api_key="sk-test-secret-1234",
        auth_type="bearer",
        organization_id="org-123",
        project_id="proj-456",
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    result = asyncio.run(client.get_json("/models"))

    assert result == {"models": ["gpt-4o"]}
    assert captured_headers["authorization"] == "Bearer sk-test-secret-1234"
    assert captured_headers["openai-organization"] == "org-123"
    assert captured_headers["openai-project"] == "proj-456"


def test_custom_api_key_header_auth() -> None:
    captured_headers: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, json={"ok": True})

    cfg = LlmHttpConfig(
        provider_id="anthropic",
        base_url="https://api.anthropic.com",
        api_key="ant-secret-9999",
        auth_type="api_key_header",
        auth_header_name="x-api-key",
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    result = asyncio.run(client.get_json("/v1/models"))

    assert result == {"ok": True}
    assert captured_headers["x-api-key"] == "ant-secret-9999"


def test_custom_auth_headers_and_post_request() -> None:
    captured_headers: dict[str, str] = {}
    captured_method = ""

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_method
        captured_method = request.method
        captured_headers.update(dict(request.headers))
        return httpx.Response(200, json={"id": "resp-1"})

    cfg = LlmHttpConfig(
        provider_id="custom",
        base_url="https://llm.internal.local",
        auth_type="custom_headers",
        custom_headers={"X-Custom-Auth": "custom-tok-5555", "X-Tenant": "t-1"},
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    result = asyncio.run(client.post_json("/chat", json_body={"prompt": "hi"}))

    assert captured_method == "POST"
    assert result == {"id": "resp-1"}
    assert captured_headers["x-custom-auth"] == "custom-tok-5555"
    assert captured_headers["x-tenant"] == "t-1"


def test_timeout_handling() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out", request=request)

    cfg = LlmHttpConfig(
        provider_id="slow",
        base_url="https://api.example.com",
        api_key="sk-1234",
        max_retries=0,
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    with pytest.raises(LlmTimeoutError) as exc_info:
        asyncio.run(client.get_json("/models"))
    assert exc_info.value.status_code == 504


def test_network_failure_handling() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("connection refused", request=request)

    cfg = LlmHttpConfig(
        provider_id="down",
        base_url="https://api.example.com",
        api_key="sk-1234",
        max_retries=0,
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    with pytest.raises(LlmUnavailableError) as exc_info:
        asyncio.run(client.get_json("/models"))
    assert exc_info.value.status_code == 503


def test_http_401_authentication_failure_not_retried() -> None:
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        return httpx.Response(401, json={"error": "bad key sk-secret-abc"})

    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-secret-abc",
        max_retries=2,
        retry_backoff_seconds=(0.0,),
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    with pytest.raises(LlmAuthenticationError) as exc_info:
        asyncio.run(client.get_json("/models"))
    assert attempts == 1
    assert exc_info.value.status_code == 401
    assert "sk-secret-abc" not in str(exc_info.value)
    assert REDACTED in str(exc_info.value)


def test_http_429_rate_limit_and_retry_after(monkeypatch: pytest.MonkeyPatch) -> None:
    attempts = 0
    slept: List[float] = []

    async def fake_sleep(seconds: float) -> None:
        slept.append(seconds)

    monkeypatch.setattr(asyncio, "sleep", fake_sleep)

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            return httpx.Response(429, headers={"Retry-After": "2"}, json={"error": "rate limit"})
        return httpx.Response(200, json={"ok": True})

    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-1234",
        max_retries=1,
        retry_backoff_seconds=(0.01,),
        max_retry_after_seconds=5.0,
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    result = asyncio.run(client.get_json("/models"))

    assert result == {"ok": True}
    assert attempts == 2
    assert slept == [2.0]

    # When retries are exhausted, 429 raises LlmRateLimitError
    attempts = 0
    cfg_no_retry = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-1234",
        max_retries=0,
    )
    client_no_retry = LlmHttpClient(cfg_no_retry, transport=httpx.MockTransport(handler))
    with pytest.raises(LlmRateLimitError) as exc_info:
        asyncio.run(client_no_retry.get_json("/models"))
    assert exc_info.value.status_code == 429


def test_http_5xx_retry_behavior(monkeypatch: pytest.MonkeyPatch) -> None:
    attempts = 0

    async def fake_sleep(seconds: float) -> None:
        return None

    monkeypatch.setattr(asyncio, "sleep", fake_sleep)

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        if attempts < 3:
            return httpx.Response(503, json={"error": "temporarily unavailable"})
        return httpx.Response(200, json={"recovered": True})

    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-1234",
        max_retries=2,
        retry_backoff_seconds=(0.01, 0.02),
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    result = asyncio.run(client.get_json("/models"))

    assert result == {"recovered": True}
    assert attempts == 3


def test_post_retry_protection() -> None:
    attempts = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal attempts
        attempts += 1
        return httpx.Response(503, json={"error": "busy"})

    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-1234",
        max_retries=2,
        retry_backoff_seconds=(0.0,),
    )
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler))
    with pytest.raises(LlmUnavailableError):
        asyncio.run(client.post_json("/chat/completions", json_body={"model": "gpt-4o"}))
    assert attempts == 1


def test_secret_redaction_and_repr_safety() -> None:
    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-super-secret-value",
        custom_headers={"X-Secret": "hdr-secret-value"},
    )
    assert "sk-super-secret-value" not in repr(cfg)
    assert "hdr-secret-value" not in repr(cfg)

    client = LlmHttpClient(cfg)
    sanitized = client.sanitize(
        "Failed calling https://api.example.com?api_key=sk-super-secret-value with Bearer tok123"
    )
    assert "sk-super-secret-value" not in sanitized
    assert "tok123" not in sanitized
    assert REDACTED in sanitized


def test_connection_cleanup_via_async_context_manager() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"ok": True})

    cfg = LlmHttpConfig(
        provider_id="openai",
        base_url="https://api.example.com",
        api_key="sk-1234",
    )

    async def _run() -> None:
        async with LlmHttpClient(cfg, transport=httpx.MockTransport(handler)) as client:
            assert client._client_instance is not None
            assert client._client_instance.is_closed is False
            res = await client.get_json("/health")
            assert res == {"ok": True}
        assert client._client_instance is None

    asyncio.run(_run())


def test_invalid_configuration_and_404_mapping() -> None:
    with pytest.raises(LlmProviderError):
        LlmHttpConfig(provider_id="", base_url="https://api.example.com")

    with pytest.raises(LlmProviderError):
        LlmHttpConfig(provider_id="openai", base_url="not-a-url")

    with pytest.raises(LlmProviderError):
        LlmHttpConfig(provider_id="openai", base_url="https://api.example.com", timeout_seconds=0)

    with pytest.raises(LlmProviderError):
        LlmHttpConfig(provider_id="openai", base_url="https://api.example.com", max_retries=-1)

    def handler_404(request: httpx.Request) -> httpx.Response:
        return httpx.Response(404, json={"error": "model not found"})

    cfg = LlmHttpConfig(provider_id="openai", base_url="https://api.example.com", api_key="sk-1234")
    client = LlmHttpClient(cfg, transport=httpx.MockTransport(handler_404))
    with pytest.raises(LlmModelNotFoundError):
        asyncio.run(client.get_json("/models/unknown"))
