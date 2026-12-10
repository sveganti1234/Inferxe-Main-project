"""JarvisLabs adapter: read-only calls retry transient failures (bounded); create/lifecycle calls never retry."""

import asyncio
import sys
from pathlib import Path
from unittest import mock

import httpx
import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from providers import http_client as http_client_module  # noqa: E402
from providers.base import ProviderAuthenticationError, ProviderError  # noqa: E402
from providers.types import ProvisionRequest  # noqa: E402

adapter_mod = pytest.importorskip("providers.jarvislabs.adapter")
config_mod = pytest.importorskip("providers.jarvislabs.config")
JarvisLabsGpuProvider = adapter_mod.JarvisLabsGpuProvider
JarvisLabsConfig = config_mod.JarvisLabsConfig


def run(coro):
    with mock.patch.object(http_client_module.asyncio, "sleep", new=mock.AsyncMock()):
        return asyncio.run(coro)


def provider_with(responses):
    calls = []

    def handler(request):
        calls.append((request.method, request.url.path, request.headers.get("authorization")))
        item = responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return httpx.Response(item[0], json=item[1])

    cfg = JarvisLabsConfig(enabled=True, api_key="test-key", api_url="https://jl.example/v1")
    return JarvisLabsGpuProvider(config=cfg, transport=httpx.MockTransport(handler)), calls


def test_get_retries_5xx_and_429_then_succeeds():
    p, calls = provider_with([(503, {}), (429, {}), (200, {"gpus": ["a100"]})])
    assert run(p.http.get("/gpu_types")) == {"gpus": ["a100"]}
    assert len(calls) == 3 and all(call[2] == "Bearer test-key" for call in calls)


def test_get_retries_connection_errors_and_gives_up_after_three_attempts():
    p, calls = provider_with([httpx.ConnectError("down"), httpx.ReadTimeout("slow"), httpx.ConnectError("down")])
    with pytest.raises(ProviderError):
        run(p.get_instance_status("i-1"))
    assert len(calls) == 3


def test_get_does_not_retry_client_errors():
    p, calls = provider_with([(401, {"error": "bad key"})])
    with pytest.raises(ProviderAuthenticationError):
        run(p.get_instance_status("i-1"))
    assert len(calls) == 1


def test_create_and_lifecycle_calls_are_never_retried():
    req = ProvisionRequest(deployment_id="d1", customer_id="c1", gpu_id="a100-80gb", model_name="m1")
    for call in (
        lambda p: p.provision_instance(req),
        lambda p: p.pause_instance("i-1"),
        lambda p: p.resume_instance("i-1"),
        lambda p: p.terminate_instance("i-1"),
    ):
        p, calls = provider_with([(503, {})])
        with pytest.raises(ProviderError):
            run(call(p))
        assert len(calls) == 1


def test_unconfigured_client_refuses_before_any_request():
    called = False

    def handler(_request):
        nonlocal called
        called = True
        return httpx.Response(200)

    p = JarvisLabsGpuProvider(
        config=JarvisLabsConfig(enabled=True, api_key="", api_url="https://jl.example/v1"),
        transport=httpx.MockTransport(handler),
    )
    with pytest.raises(ProviderAuthenticationError):
        run(p.get_instance_status("i-1"))
    assert not called
