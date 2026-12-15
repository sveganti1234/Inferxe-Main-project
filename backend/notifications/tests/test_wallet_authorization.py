"""Wallet authorization: client idempotency keys are namespaced per caller and operation, and refunds are
administrator-only. Service calls are faked; no network, no database."""
import pytest
from fastapi.testclient import TestClient

from backend.notifications import main
from backend.notifications.auth import AuthenticatedUser, get_current_user
from backend.notifications.service import NotificationService


@pytest.fixture
def wallet(monkeypatch):
    calls = {"recharge": [], "debit": [], "refund": []}
    for name, bucket in (("process_wallet_recharge", "recharge"), ("process_wallet_debit", "debit"), ("process_wallet_refund", "refund")):
        monkeypatch.setattr(NotificationService, name, classmethod(lambda cls, _b=bucket, **kw: calls[_b].append(kw) or {"status": "success"}))
    monkeypatch.setenv("WALLET_SELF_RECHARGE_ENABLED", "true")

    def as_user(user_id, is_admin=False):
        main.app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
            user_id=user_id, email=f"{user_id}@example.test", roles=["admin" if is_admin else "customer"], claims={})
        return TestClient(main.app)

    yield as_user, calls
    main.app.dependency_overrides.clear()


def test_the_same_client_key_from_two_customers_does_not_collide(wallet):
    as_user, calls = wallet
    for uid in ("cust-a", "cust-b"):
        assert as_user(uid).post("/api/wallet/transactions", json={"amount": 10, "idempotency_key": "k-1"}).status_code == 200
    keys = [c["idempotency_key"] for c in calls["recharge"]]
    assert keys == ["user:cust-a:credit:k-1", "user:cust-b:credit:k-1"]


def test_a_customer_cannot_claim_a_server_key(wallet):
    as_user, calls = wallet
    as_user("cust-a").post("/api/wallet/transactions", json={"amount": 10, "idempotency_key": "paytm:ORDER1"})
    assert calls["recharge"][0]["idempotency_key"] == "user:cust-a:credit:paytm:ORDER1"  # never the bare "paytm:ORDER1"


def test_credit_and_debit_keys_are_separate_and_a_missing_key_stays_none(wallet):
    as_user, calls = wallet
    client = as_user("cust-a")
    client.post("/api/wallet/transactions", json={"amount": -5, "idempotency_key": "k"})
    client.post("/api/wallet/transactions", json={"amount": -5})
    assert [c["idempotency_key"] for c in calls["debit"]] == ["user:cust-a:debit:k", None]


def test_overlong_or_empty_keys_are_refused(wallet):
    as_user, calls = wallet
    client = as_user("cust-a")
    assert client.post("/api/wallet/transactions", json={"amount": 10, "idempotency_key": "x" * 101}).status_code == 422
    assert client.post("/api/wallet/transactions", json={"amount": 10, "idempotency_key": ""}).status_code == 422
    assert calls["recharge"] == []


REFUND = {"original_transaction_id": "tx-1", "amount": "5.00", "target_user_id": "cust-a", "idempotency_key": "r1"}


def test_customers_cannot_refund_their_own_usage_charges(wallet):
    as_user, calls = wallet
    assert as_user("cust-a").post("/api/wallet/refund", json=REFUND).status_code == 403
    assert calls["refund"] == []


def test_an_administrator_refunds_the_named_customer(wallet):
    as_user, calls = wallet
    assert as_user("admin-1", is_admin=True).post("/api/wallet/refund", json=REFUND).status_code == 200
    (call,) = calls["refund"]
    assert (call["user_id"], call["original_transaction_id"], call["idempotency_key"]) == ("cust-a", "tx-1", "user:admin-1:refund:r1")


def test_balance_is_the_authenticated_users_database_row_and_is_not_cacheable(wallet, monkeypatch):
    """Each caller reads only their own wallet, and the response must not be reused as a stale ₹0."""
    balances = {"cust-a": 2500.0, "cust-b": 0.0}

    def fake_balance(user_id):
        amount = balances[user_id]
        return {
            "user_id": user_id,
            "balance": amount,
            "available_balance": amount,
            "held_amount": 0.0,
            "currency": "INR",
            "low_balance_alert_level": "NORMAL",
            "updated_at": "2026-01-01T00:00:00Z",
        }

    monkeypatch.setattr(NotificationService, "get_wallet_balance", staticmethod(fake_balance))
    as_user, _calls = wallet
    first = as_user("cust-a").get("/api/wallet/balance")
    second = as_user("cust-b").get("/api/wallet/balance")
    assert first.status_code == 200 and first.json()["balance"] == 2500.0 and first.json()["user_id"] == "cust-a"
    assert second.status_code == 200 and second.json()["balance"] == 0.0 and second.json()["user_id"] == "cust-b"
    for response in (first, second):
        assert response.headers["cache-control"] == "private, no-store"
        assert response.headers["pragma"] == "no-cache"


def test_a_refund_must_name_the_customer(wallet):
    as_user, calls = wallet
    body = {k: v for k, v in REFUND.items() if k != "target_user_id"}
    assert as_user("admin-1", is_admin=True).post("/api/wallet/refund", json=body).status_code == 422
    assert calls["refund"] == []
