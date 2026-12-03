"""JarvisLabs client: read-only calls retry transient failures (bounded); create/lifecycle calls never retry."""

import asyncio
import sys
from pathlib import Path
from unittest import mock

import httpx
import pytest

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from providers.jarvislabs import client as client_module  # noqa: E402
from providers.jarvislabs.client import JarvisLabsClient  # noqa: E402


def run(coro):
    with mock.patch.object(client_module.asyncio, "sleep", new=mock.AsyncMock()):
        return asyncio.run(coro)


def client_with(responses):
    calls = []

    def handler(request):
        calls.append((request.method, request.url.path, request.headers.get("authorization")))
        item = responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return httpx.Response(item[0], json=item[1])

    return JarvisLabsClient(api_key="test-key", base_url="https://jl.example/v1", transport=httpx.MockTransport(handler)), calls


def test_get_retries_5xx_and_429_then_succeeds():
    c, calls = client_with([(503, {}), (429, {}), (200, {"gpus": ["a100"]})])
    assert run(c.get_gpu_types()) == {"gpus": ["a100"]}
    assert len(calls) == 3 and all(call[2] == "Bearer test-key" for call in calls)


def test_get_retries_connection_errors_and_gives_up_after_three_attempts():
    c, calls = client_with([httpx.ConnectError("down"), httpx.ReadTimeout("slow"), httpx.ConnectError("down")])
    with pytest.raises(httpx.ConnectError):
        run(c.get_instance("i-1"))
    assert len(calls) == 3


def test_get_does_not_retry_client_errors():
    c, calls = client_with([(401, {"error": "bad key"})])
    with pytest.raises(httpx.HTTPStatusError):
        run(c.get_templates())
    assert len(calls) == 1


def test_create_and_lifecycle_calls_are_never_retried():
    for call in (lambda c: c.create_instance({"gpu": "a100"}), lambda c: c.pause_instance("i-1"),
                 lambda c: c.resume_instance("i-1"), lambda c: c.destroy_instance("i-1")):
        c, calls = client_with([(503, {})])
        with pytest.raises(httpx.HTTPStatusError):
            run(call(c))
        assert len(calls) == 1


def test_unconfigured_client_refuses_before_any_request():
    c = JarvisLabsClient(api_key="", base_url="https://jl.example/v1", transport=httpx.MockTransport(lambda r: httpx.Response(200)))
    with mock.patch.dict("os.environ", {"JARVISLABS_API_KEY": ""}):
        c.api_key = ""
        with pytest.raises(ValueError):
            run(c.get_gpu_types())
