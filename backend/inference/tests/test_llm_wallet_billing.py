"""Tests for LLM wallet balance enforcement and sub-paisa INR metering (inference.wallet_billing)."""

import pytest
from fastapi import HTTPException

from inference import wallet_billing as wb


@pytest.fixture(autouse=True)
def clean_billing_state(monkeypatch):
    wb.reset_pending_unbilled()
    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("LLM_WALLET_ENFORCE_BALANCE", "true")
    monkeypatch.delenv("LLM_WALLET_ENFORCE_STRICT", raising=False)
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    yield
    wb.reset_pending_unbilled()


def test_is_paid_model_distinguishes_free_and_paid():
    assert wb.is_paid_model("groq/openai/gpt-oss-20b") is True
    assert wb.is_paid_model("auto") is True
    assert wb.is_paid_model("reasoning") is True
    assert wb.is_paid_model("openrouter/nvidia/nemotron-3.5-lightning:free") is False
    assert wb.is_paid_model("nvidia/nemotron-3.5-bolt-e4b") is False


def test_balance_guard_blocks_zero_balance_for_paid_models_only():
    calls = []

    def transport(method, path, payload):
        calls.append((method, path))
        return 200, {"balance": 0.0}

    # Free models always pass without querying wallet
    wb.check_wallet_balance_for_model("user-1", "openrouter/nvidia/nemotron-3.5-lightning:free", transport=transport)
    assert calls == []

    # Paid models fail with 402 when balance <= 0
    with pytest.raises(HTTPException) as exc:
        wb.check_wallet_balance_for_model("user-1", "groq/openai/gpt-oss-20b", transport=transport)
    assert exc.value.status_code == 402
    assert len(calls) == 1

    # Paid models pass with positive balance
    wb.check_wallet_balance_for_model(
        "user-1",
        "groq/openai/gpt-oss-20b",
        transport=lambda m, p, b: (200, {"balance": 12.5}),
    )


def test_balance_guard_fails_open_unless_strict(monkeypatch):
    def down_transport(method, path, payload):
        raise ConnectionError("8002 down")

    wb.check_wallet_balance_for_model("user-1", "groq/openai/gpt-oss-20b", transport=down_transport)

    monkeypatch.setenv("LLM_WALLET_ENFORCE_STRICT", "true")
    with pytest.raises(HTTPException) as exc:
        wb.check_wallet_balance_for_model("user-1", "groq/openai/gpt-oss-20b", transport=down_transport)
    assert exc.value.status_code == 503


def test_subpaisa_accrual_settles_whole_paise_and_retains_remainder():
    debits = []

    def transport(method, path, payload):
        debits.append((method, path, payload))
        return 200, {"status": "success", "amount": payload["amount"], "remaining_balance": 99.99}

    # 0.004 + 0.004 = 0.008 (< 0.01): stays accrued, no HTTP debit yet
    r1 = wb.accrue_and_settle_llm_cost(
        user_id="user-1",
        request_id="req-1",
        model="groq/openai/gpt-oss-20b",
        provider="groq",
        cost_inr=0.004,
        input_tokens=10,
        output_tokens=10,
        transport=transport,
    )
    assert r1 == {"status": "accrued", "pending_inr": pytest.approx(0.004)}
    r2 = wb.accrue_and_settle_llm_cost(
        user_id="user-1",
        request_id="req-2",
        model="groq/openai/gpt-oss-20b",
        provider="groq",
        cost_inr=0.004,
        input_tokens=10,
        output_tokens=10,
        transport=transport,
    )
    assert r2 == {"status": "accrued", "pending_inr": pytest.approx(0.008)}
    assert debits == []

    # + 0.004 = 0.012: settles 0.01 and retains 0.002
    r3 = wb.accrue_and_settle_llm_cost(
        user_id="user-1",
        request_id="req-3",
        model="groq/openai/gpt-oss-20b",
        provider="groq",
        cost_inr=0.004,
        input_tokens=10,
        output_tokens=10,
        transport=transport,
    )
    assert r3["status"] == "success"
    assert len(debits) == 1
    assert debits[0][1] == "/wallet/internal/llm-debit"
    assert debits[0][2]["amount"] == pytest.approx(0.01)
    assert debits[0][2]["request_id"] == "req-3"
    assert wb.get_pending_unbilled_inr("user-1") == pytest.approx(0.002)


def test_failed_debit_keeps_accrued_amount_for_retry():
    def failing_transport(method, path, payload):
        return 500, {"detail": "db error"}

    res = wb.accrue_and_settle_llm_cost(
        user_id="user-2",
        request_id="req-err",
        model="groq/openai/gpt-oss-20b",
        provider="groq",
        cost_inr=0.025,
        input_tokens=50,
        output_tokens=50,
        transport=failing_transport,
    )
    assert res is None
    assert wb.get_pending_unbilled_inr("user-2") == pytest.approx(0.025)


# ── Stage 4: Reservation Estimation, Fail-Closed Client, Settlement & Release Tests ───────────────────────────


def test_stage4_estimate_max_llm_cost_conservative_and_failover_aware(monkeypatch):
    monkeypatch.setenv("LLM_RESERVATION_CHARS_PER_TOKEN", "3")
    monkeypatch.setenv("LLM_RESERVATION_COST_BUFFER_MULTIPLIER", "1.10")

    free_est = wb.estimate_max_llm_cost(
        model_id="openrouter/nvidia/nemotron-3.5-lightning:free",
        prompt_or_messages="hello world",
        max_tokens=500,
    )
    assert free_est["is_paid"] is False
    assert free_est["reserve_amount_inr"] == 0.0

    # Pinned cheap request rounds sub-paisa ceiling up to minimum INR 0.01 hold
    small_est = wb.estimate_max_llm_cost(
        model_id="groq/openai/gpt-oss-20b",
        prompt_or_messages="hi",
        max_tokens=10,
    )
    assert small_est["is_paid"] is True
    assert small_est["reserve_amount_inr"] >= 0.01

    # Failover routing ("openai/gpt-oss-20b" across openrouter + groq) uses worst-case candidate ceiling
    monkeypatch.setenv("OPENROUTER_API_KEY", "k-or")
    routed_est = wb.estimate_max_llm_cost(
        model_id="openai/gpt-oss-20b",
        prompt_or_messages="x" * 6000,
        max_tokens=4000,
        candidate_models=["openrouter/openai/gpt-oss-20b", "groq/openai/gpt-oss-20b"],
    )
    groq_only_est = wb.estimate_max_llm_cost(
        model_id="groq/openai/gpt-oss-20b",
        prompt_or_messages="x" * 6000,
        max_tokens=4000,
    )
    assert routed_est["worst_case_model"] == "groq/openai/gpt-oss-20b"
    assert routed_est["reserve_amount_inr"] == groq_only_est["reserve_amount_inr"]


def test_stage4_reserve_checks_available_balance_and_fails_closed():
    # Insufficient available_balance (balance 5.00, active holds 4.99 => available 0.01 vs need 0.05) -> 402 before reserve POST
    calls = []

    def low_avail_transport(method, path, payload):
        calls.append((method, path))
        return 200, {"balance": 5.0, "held_amount": 4.99, "available_balance": 0.01}

    with pytest.raises(HTTPException) as low_exc:
        wb.reserve_for_llm_request(
            user_id="u-1",
            request_group_id="grp-1",
            model_id="groq/openai/gpt-oss-20b",
            amount_inr=0.05,
            transport=low_avail_transport,
        )
    assert low_exc.value.status_code == 402
    assert calls == [("GET", "/wallet/internal/balance/u-1")]  # reserve endpoint never even called

    # Port 8002 unreachable -> MUST fail closed with 503 (never fail open)
    def down_transport(method, path, payload):
        raise ConnectionError("8002 down")

    with pytest.raises(HTTPException) as down_exc:
        wb.reserve_for_llm_request(
            user_id="u-1",
            request_group_id="grp-2",
            model_id="groq/openai/gpt-oss-20b",
            amount_inr=0.05,
            transport=down_transport,
        )
    assert down_exc.value.status_code == 503

    # Duplicate client_request_id where wallet_reserve reports created=False -> 409 without releasing owner's hold
    def dup_transport(method, path, payload):
        if method == "GET":
            return 200, {"balance": 10.0, "available_balance": 10.0}
        return 200, {
            "reservation_id": "11111111-1111-1111-1111-111111111111",
            "status": "held",
            "amount": 0.05,
            "available_balance": 9.95,
            "created": False,
        }

    with pytest.raises(HTTPException) as dup_exc:
        wb.reserve_for_llm_request(
            user_id="u-1",
            request_group_id="grp-3",
            model_id="groq/openai/gpt-oss-20b",
            amount_inr=0.05,
            client_request_id="client-idem-1",
            transport=dup_transport,
        )
    assert dup_exc.value.status_code == 409


def test_stage4_settle_retries_transient_errors_and_fails_closed_on_503_or_402():
    res_id = "22222222-2222-2222-2222-222222222222"
    seen_keys = []

    def flaky_settle_transport(method, path, payload):
        seen_keys.append(payload["request_key"])
        if len(seen_keys) == 1:
            raise TimeoutError("temporary timeout")
        if len(seen_keys) == 2:
            return 502, {"detail": "bad gateway"}
        return 200, {
            "status": "settled",
            "transaction_id": "33333333-3333-3333-3333-333333333333",
            "released_amount": 0.04,
            "balance": 9.99,
            "idempotent_replay": len(seen_keys) > 1,
        }

    settled = wb.settle_for_llm_request(
        user_id="u-1",
        reservation_id=res_id,
        request_key="settle:grp-1",
        actual_cost_inr=0.01,
        transport=flaky_settle_transport,
    )
    assert settled["transaction_id"] == "33333333-3333-3333-3333-333333333333"
    assert seen_keys == ["settle:grp-1", "settle:grp-1", "settle:grp-1"]

    # Migration 036 missing -> Port 8002 returns 503 -> must fail closed immediately without retries
    calls_503 = []

    def missing_036_transport(method, path, payload):
        calls_503.append(path)
        return 503, {"detail": "migration 036 missing"}

    with pytest.raises(HTTPException) as exc_503:
        wb.settle_for_llm_request(
            user_id="u-1",
            reservation_id=res_id,
            request_key="settle:grp-503",
            actual_cost_inr=0.01,
            transport=missing_036_transport,
        )
    assert exc_503.value.status_code == 503
    assert len(calls_503) == 1

    # Excess cost over unheld funds -> 402 (never silently clamped)
    with pytest.raises(HTTPException) as exc_402:
        wb.settle_for_llm_request(
            user_id="u-1",
            reservation_id=res_id,
            request_key="settle:grp-402",
            actual_cost_inr=10.0,
            transport=lambda m, p, b: (402, {"detail": "insufficient unheld"}),
        )
    assert exc_402.value.status_code == 402

    # Ownership / missing reservation -> 404 fail-closed
    with pytest.raises(HTTPException) as exc_404:
        wb.settle_for_llm_request(
            user_id="u-other",
            reservation_id=res_id,
            request_key="settle:grp-404",
            actual_cost_inr=0.01,
            transport=lambda m, p, b: (404, {"detail": "Wallet reservation not found"}),
        )
    assert exc_404.value.status_code == 404


def test_stage4_validate_client_request_id_detects_conflicts_and_ctrl_chars():
    assert wb.validate_client_request_id(body_id="abc-1", header_id="abc-1") == "abc-1"
    with pytest.raises(HTTPException) as conflict:
        wb.validate_client_request_id(body_id="abc-1", header_id="abc-2")
    assert conflict.value.status_code == 422

    with pytest.raises(HTTPException) as bad_ctrl:
        wb.validate_client_request_id(body_id="abc\n1")
    assert bad_ctrl.value.status_code == 422
