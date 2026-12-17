"""One-time welcome credit on a real PostgreSQL (isolated test database only; see live_db_guard.py)."""

import os
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))))

from backend.notifications.tests.live_db_guard import require_isolated_test_database  # noqa: E402
require_isolated_test_database()  # refuses to run without an isolated test DB (never production)

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from backend.notifications.auth import AuthenticatedUser, get_verified_cognito_identity  # noqa: E402
from backend.notifications.db import DBConnection, init_db  # noqa: E402
from backend.notifications.main import app  # noqa: E402
from backend.notifications.service import NotificationService  # noqa: E402


@pytest.fixture(scope="module", autouse=True)
def schema():
    init_db()


def granted_count():
    with DBConnection() as conn:
        cur = conn.cursor()
        cur.execute("SELECT count(*) FROM wallet_transactions WHERE idempotency_key LIKE 'welcome_credit:%';")
        return cur.fetchone()[0]


@pytest.fixture(autouse=True)
def offer_on(monkeypatch):
    monkeypatch.setenv("WELCOME_CREDIT_INR", "500")
    monkeypatch.setenv("WELCOME_CREDIT_STARTS_AT", "2026-12-01T00:00:00+05:30")
    monkeypatch.setenv("WELCOME_CREDIT_MAX_CUSTOMERS", str(granted_count() + 50))


def customer(created_at="2026-12-10T00:00:00Z", status="active"):
    uid = f"welcome-{uuid.uuid4().hex[:10]}"
    with DBConnection() as conn:
        conn.cursor().execute(
            "INSERT INTO profiles (user_id, email, full_name, status, created_at) VALUES (%s, %s, 'Welcome Test', %s, %s);",
            (uid, f"{uid}@example.test", status, created_at))
    return uid


def balance(uid):
    return NotificationService.get_wallet_balance(uid)["balance"]


def test_new_customer_is_credited_once_even_with_simultaneous_sign_ins():
    uid = customer()
    with ThreadPoolExecutor(4) as pool:
        list(pool.map(NotificationService.grant_welcome_credit_safe, [uid] * 4))
    NotificationService.grant_welcome_credit_safe(uid)
    assert balance(uid) == 500.0
    history = NotificationService.fetch_wallet_transaction_history(user_id=uid, limit=10, offset=0)
    assert str(history).count("Welcome credit") >= 1


@pytest.mark.parametrize("profile", [{"created_at": "2026-11-01T00:00:00Z"}, {"status": "suspended"}])
def test_existing_and_suspended_customers_get_nothing(profile):
    uid = customer(**profile)
    NotificationService.grant_welcome_credit_safe(uid)
    assert balance(uid) == 0.0


def test_simultaneous_signups_cannot_exceed_the_customer_limit(monkeypatch):
    monkeypatch.setenv("WELCOME_CREDIT_MAX_CUSTOMERS", str(granted_count() + 2))
    uids = [customer() for _ in range(6)]
    with ThreadPoolExecutor(6) as pool:
        list(pool.map(NotificationService.grant_welcome_credit_safe, uids))
    assert sorted(balance(u) for u in uids) == [0.0] * 4 + [500.0] * 2


@pytest.mark.parametrize("name, value", [("WELCOME_CREDIT_INR", "0"), ("WELCOME_CREDIT_INR", "abc"),
                                         ("WELCOME_CREDIT_STARTS_AT", "")])
def test_off_or_misconfigured_gives_nothing(monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    uid = customer()
    NotificationService.grant_welcome_credit_safe(uid)
    assert balance(uid) == 0.0


@pytest.mark.parametrize("verified, expected", [(True, 500.0), ("true", 500.0), (False, 0.0), (None, 0.0)])
def test_sign_in_credits_only_a_verified_email(verified, expected):
    uid = f"welcome-{uuid.uuid4().hex[:10]}"
    user = AuthenticatedUser(user_id=uid, email=f"{uid}@example.test", roles=["customer"], claims={"email_verified": verified})
    app.dependency_overrides[get_verified_cognito_identity] = lambda: user
    try:
        assert TestClient(app).post("/api/profiles/sync", json={}).status_code == 200
    finally:
        app.dependency_overrides.pop(get_verified_cognito_identity)
    assert balance(uid) == expected
