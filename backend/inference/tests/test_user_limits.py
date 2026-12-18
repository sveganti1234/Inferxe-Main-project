"""Administrator-set customer limits: requests per minute (user_limits.py) and the monthly spending limit's refusals."""
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference import user_limits, wallet_billing as wb  # noqa: E402
from inference.gpu_deployment_service import GpuDeploymentService  # noqa: E402


@pytest.fixture(autouse=True)
def clean():
    user_limits.reset_rate_limits()
    yield
    user_limits.reset_rate_limits()


@pytest.mark.parametrize("text,rpm", [
    ("120 RPM (Production Microservice)", 120), ("1,200 RPM (Enterprise Dedicated)", 1200), ("0 RPM", 0),
    ("Standard", None), ("", None), (None, None),
])
def test_rpm_is_read_from_the_saved_text(text, rpm):
    assert user_limits.parse_rpm(text) == rpm


def test_requests_over_the_limit_get_429_per_customer():
    with patch.object(user_limits, "_fetch_limit", side_effect=lambda uid: {"a": 2, "b": 2}.get(uid)) as fetch:
        user_limits.enforce_rate_limit("a")
        user_limits.enforce_rate_limit("a")
        with pytest.raises(HTTPException) as exc:
            user_limits.enforce_rate_limit("a")
        user_limits.enforce_rate_limit("b")  # another customer is unaffected
        for _ in range(50):
            user_limits.enforce_rate_limit("no-limit")
    assert exc.value.status_code == 429
    assert "2 requests per minute" in exc.value.detail and int(exc.value.headers["Retry-After"]) >= 1
    assert fetch.call_count == 3  # the policy is cached, not read on every request


def test_zero_blocks_and_a_failed_policy_read_keeps_the_last_known_limit():
    with patch.object(user_limits, "_fetch_limit", return_value=0), pytest.raises(HTTPException):
        user_limits.enforce_rate_limit("a")
    user_limits._entries["a"].checked_at = None  # cache expired
    with patch.object(user_limits, "_fetch_limit", side_effect=RuntimeError("down")):
        with pytest.raises(HTTPException):
            user_limits.enforce_rate_limit("a")
        user_limits.enforce_rate_limit("unseen")


def test_policy_query_is_scoped_to_the_customer_and_takes_the_lowest_limit():
    seen = {}

    def transport(method, url, headers, body, timeout):
        seen["url"] = url
        return 200, {}, json.dumps([{"rate_limit": "300 RPM"}, {"rate_limit": "60 RPM"}, {"rate_limit": None}]).encode()

    settings = SimpleNamespace(rest_url=lambda t: f"https://x.test/rest/v1/{t}", auth_headers=lambda: {})
    with patch.object(user_limits, "get_supabase_settings", return_value=settings), \
            patch("inference.supabase_ssh_keys._default_pooled_http_transport", transport):
        assert user_limits._fetch_limit("u&1") == 60
    assert seen["url"].endswith("/user_access_policies?select=rate_limit&user_id=eq.u%261")


class Rpc:
    def __init__(self, answer):
        self.answer = answer

    def call(self, function, args):
        assert (function, args) == ("wallet_spend_limit_remaining", {"p_user_id": "a"})
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer


def launch_check(answer):
    service = GpuDeploymentService.__new__(GpuDeploymentService)
    service.wallet_checker = lambda _uid: 5000.0
    service._wallet_rpc = Rpc(answer)
    service._require_positive_wallet_balance("a")


@pytest.mark.parametrize("answer", [None, 12.5, "0.01", wb.BillingError(503, "missing", "PGRST202"), wb.BillingError(503, "missing", "42883")])
def test_pay_as_you_go_gpu_launch_is_allowed_with_headroom_no_limit_or_no_migration(answer):
    launch_check(answer)


@pytest.mark.parametrize("answer,status", [(0, 402), ("-3.00", 402), (wb.BillingError(503, "down"), 503)])
def test_pay_as_you_go_gpu_launch_is_refused_at_the_limit_or_when_it_cannot_be_checked(answer, status):
    with pytest.raises(wb.BillingError) as exc:
        launch_check(answer)
    assert exc.value.status_code == status


def test_the_port_8002_bridge_reports_the_spending_limit_not_low_credits():
    def transport(method, path, payload=None):
        if method == "GET":
            return 200, {"available_balance": 500.0, "balance": 500.0}
        return 402, {"detail": "monthly_spend_limit_reached"}

    with pytest.raises(HTTPException) as exc:
        wb.reserve_for_llm_request(user_id="a", request_group_id="g", model_id="m", amount_inr=1, transport=transport)
    assert exc.value.status_code == 402 and "Monthly spending limit" in exc.value.detail


def test_chat_completions_returns_429_before_calling_a_model():
    from fastapi.testclient import TestClient
    from inference.auth import verify_inference_caller
    from inference.main import app
    from inference import routes

    app.dependency_overrides[verify_inference_caller] = lambda: SimpleNamespace(user_id="a", id="k", organization_id=None)
    try:
        with TestClient(app) as client, patch.object(user_limits, "_fetch_limit", return_value=0), \
                patch.object(routes.chat_gateway, "complete") as complete:
            res = client.post("/api/v1/chat/completions", json={"model": "auto", "messages": [{"role": "user", "content": "hi"}]})
            plain = client.post("/api/v1/inference", json={"prompt": "hi"})
        assert (res.status_code, plain.status_code) == (429, 429) and res.headers["retry-after"] == "60"
        complete.assert_not_called()
    finally:
        app.dependency_overrides.pop(verify_inference_caller, None)
