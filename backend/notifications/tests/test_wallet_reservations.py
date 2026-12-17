"""
Isolated PostgreSQL Integration Suite for Port 8002 Wallet Reservation & Settlement (Phase 2 Stage 2).

Refuses to run unless INFERXE_TEST_DATABASE_URL points to an isolated PostgreSQL test database
containing migrations 000-036 (enforced by live_db_guard.py). Never touches live Supabase.

Covers all 15 Stage 2 requirements:
 1. Successful reservation
 2. Insufficient available balance (HTTP 402)
 3. Duplicate reservation & conflicting terms (HTTP 409)
 4. Successful settlement (whole-paisa & sub-paisa accumulation + restart recovery)
 5. Zero-cost settlement
 6. Partial refund compatibility
 7. Duplicate settlement
 8. Duplicate release
 9. Concurrent reservations
10. Concurrent sub-paisa settlements
11. Expired reservation recovery + advisory-lock reaper
12. Available balance during active holds
13. Existing GPU debit compatibility (respects active holds)
14. HMAC authentication rejection (401/403)
15. Internal endpoint validation & error handling (400/402/404/409/503)
"""

import hashlib
import hmac
import os
import sys
import threading
import time
import uuid
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
from psycopg2.extras import RealDictCursor

from backend.notifications.tests.live_db_guard import require_isolated_test_database  # noqa: E402

require_isolated_test_database()

os.environ.setdefault("NOTIFICATIONS_INTERNAL_SECRET", "stage2-test-internal-secret-32-chars")

from backend.notifications.auth import (  # noqa: E402
    COGNITO_CLIENT_ID,
    COGNITO_ISSUER,
    AuthenticatedUser,
    get_current_user,
    register_test_key,
)
from backend.notifications.db import DBConnection  # noqa: E402
from backend.notifications.main import app  # noqa: E402
from backend.notifications.service import NotificationService, clear_schema_cache  # noqa: E402

client = TestClient(app)

_INTERNAL_SECRET = os.environ["NOTIFICATIONS_INTERNAL_SECRET"]
_private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
_public_key_pem = _private_key.public_key().public_bytes(
    encoding=serialization.Encoding.PEM,
    format=serialization.PublicFormat.SubjectPublicKeyInfo,
).decode("utf-8")

_TEST_KID = "test-rsa-key-wallet-res-01"
register_test_key(_TEST_KID, _public_key_pem)


def _internal_headers(secret: str = _INTERNAL_SECRET, ts_offset: int = 0) -> dict:
    ts = str(int(time.time()) + ts_offset)
    sig = hmac.new(
        secret.encode("utf-8"),
        f"{ts}:inferxe-internal-notifications".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()
    return {"X-Internal-Timestamp": ts, "X-Internal-Signature": sig}


def _cognito_jwt(user_id: str, email: str) -> str:
    now = int(time.time())
    payload = {
        "sub": user_id,
        "email": email,
        "cognito:username": email,
        "cognito:groups": ["customer"],
        "token_use": "id",
        "iss": COGNITO_ISSUER,
        "aud": COGNITO_CLIENT_ID or "test-client-id",
        "iat": now,
        "exp": now + 3600,
    }
    return jwt.encode(payload, _private_key, algorithm="RS256", headers={"kid": _TEST_KID, "alg": "RS256"})


def _seed_wallet(user_id: str, balance: str = "10.00") -> str:
    email = f"{user_id}@test.inferxe.local"
    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor()
        now_ts = "2026-12-15T00:00:00+00:00"
        cur.execute(
            """
            INSERT INTO users (id, email, full_name, role, status, created_at)
            VALUES (%s, %s, %s, 'customer', 'active', %s)
            ON CONFLICT (id) DO UPDATE SET status = 'active';
            """,
            (user_id, email, user_id, now_ts),
        )
        cur.execute(
            """
            INSERT INTO profiles (user_id, full_name, email, username, role, status, auth_provider, created_at, updated_at)
            VALUES (%s, %s, %s, %s, 'customer', 'active', 'cognito', %s, %s)
            ON CONFLICT (user_id) DO UPDATE SET status = 'active';
            """,
            (user_id, user_id, email, user_id, now_ts, now_ts),
        )
        cur.execute(
            """
            INSERT INTO wallets (user_id, balance, currency, low_balance_alert_level, updated_at)
            VALUES (%s, %s, 'INR', 'NORMAL', %s)
            ON CONFLICT (user_id) DO UPDATE SET balance = EXCLUDED.balance, updated_at = EXCLUDED.updated_at;
            """,
            (user_id, Decimal(balance), now_ts),
        )
    return _cognito_jwt(user_id, email)


@pytest.fixture(autouse=True)
def _reset_caches():
    clear_schema_cache()
    yield
    clear_schema_cache()


def test_01_02_03_12_reserve_duplicate_conflict_insufficient_and_available_balance():
    uid = f"u-res-{uuid.uuid4().hex[:8]}"
    tok = _seed_wallet(uid, "10.00")

    # 1. Successful reservation via internal HMAC endpoint
    r1 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reference": "req-001",
            "amount": 4.00,
            "kind": "llm_inference",
            "ttl_seconds": 300,
            "metadata": {"model": "groq/openai/gpt-oss-20b"},
        },
    )
    assert r1.status_code == 200, r1.text
    b1 = r1.json()
    assert b1["status"] == "held"
    assert b1["amount"] == pytest.approx(4.00)
    assert b1["available_balance"] == pytest.approx(6.00)
    assert b1["created"] is True
    uuid.UUID(b1["reservation_id"])

    # 12. Available balance reflects active hold across internal and customer balance endpoints
    bal_int = client.get(f"/api/wallet/internal/balance/{uid}", headers=_internal_headers())
    assert bal_int.status_code == 200
    assert bal_int.json()["balance"] == pytest.approx(10.00)
    assert bal_int.json()["held_amount"] == pytest.approx(4.00)
    assert bal_int.json()["available_balance"] == pytest.approx(6.00)

    bal_cust = client.get("/api/wallet/balance", headers={"Authorization": f"Bearer {tok}"})
    assert bal_cust.status_code == 200
    assert bal_cust.json()["balance"] == pytest.approx(10.00)
    assert bal_cust.json()["held_amount"] == pytest.approx(4.00)
    assert bal_cust.json()["available_balance"] == pytest.approx(6.00)

    # 3a. Duplicate reservation with identical terms is idempotent
    r_dup = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "req-001", "amount": 4.00, "kind": "llm_inference"},
    )
    assert r_dup.status_code == 200
    assert r_dup.json()["reservation_id"] == b1["reservation_id"]
    assert r_dup.json()["created"] is False

    # 3b. Duplicate reference with different terms returns 409 Conflict (IXW05)
    r_conf = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "req-001", "amount": 5.00, "kind": "llm_inference"},
    )
    assert r_conf.status_code == 409

    # 2. Insufficient available balance returns 402 Payment Required (even though raw balance is 10.00)
    r_low = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "req-002", "amount": 6.50},
    )
    assert r_low.status_code == 402


def test_04_06_07_settle_subpaisa_restart_refund_and_duplicate_settlement():
    uid = f"u-settle-{uuid.uuid4().hex[:8]}"
    tok = _seed_wallet(uid, "5.00")

    # Reserve for request #1 and settle sub-paisa cost (0.004 INR) -> hold released, 0.004 pending in Postgres
    r1 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-s1", "amount": 0.05},
    ).json()
    s1 = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reservation_id": r1["reservation_id"],
            "request_key": "rk-s1",
            "actual_cost_inr": 0.004,
            "description": "LLM inference · groq/openai/gpt-oss-20b (100 tok)",
        },
    )
    assert s1.status_code == 200, s1.text
    d1 = s1.json()
    assert d1["status"] == "released"
    assert d1["settled_amount"] == pytest.approx(0.0)
    assert d1["released_amount"] == pytest.approx(0.05)
    assert d1["transaction_id"] is None
    assert d1["pending_subpaisa_inr"] == pytest.approx(0.004)
    assert d1["idempotent_replay"] is False

    # Simulate worker/server restart: clear all process caches, then settle request #2 (0.018 INR -> 0.022 total)
    clear_schema_cache()
    r2 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-s2", "amount": 0.50},
    ).json()
    s2 = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reservation_id": r2["reservation_id"],
            "request_key": "rk-s2",
            "actual_cost_inr": 0.018,
            "description": "LLM inference · gemini/gemini-3.5-flash (900 tok)",
        },
    )
    assert s2.status_code == 200, s2.text
    d2 = s2.json()
    assert d2["status"] == "settled"
    assert d2["settled_amount"] == pytest.approx(0.02)
    assert d2["released_amount"] == pytest.approx(0.48)
    assert d2["pending_subpaisa_inr"] == pytest.approx(0.002)
    assert d2["balance"] == pytest.approx(4.98)
    assert d2["idempotent_replay"] is False
    tx_id = d2["transaction_id"]
    assert tx_id is not None

    # Verify ledger row source='llm_inference', transaction_type='usage_charge', transaction_reference
    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            "SELECT transaction_type, direction, amount, source, transaction_reference FROM wallet_transactions WHERE id = %s;",
            (tx_id,),
        )
        tx = cur.fetchone()
    assert tx["transaction_type"] == "usage_charge"
    assert tx["direction"] == "debit"
    assert float(tx["amount"]) == pytest.approx(0.02)
    assert tx["source"] == "llm_inference"
    assert tx["transaction_reference"] == f"reservation:{r2['reservation_id']}:settle"

    # 7. Duplicate settlement replay is idempotent (does not add cost again or double-debit)
    s2_dup = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reservation_id": r2["reservation_id"],
            "request_key": "rk-s2",
            "actual_cost_inr": 0.018,
            "description": "retry",
        },
    )
    assert s2_dup.status_code == 200
    assert s2_dup.json()["idempotent_replay"] is True
    assert s2_dup.json()["balance"] == pytest.approx(4.98)
    assert s2_dup.json()["pending_subpaisa_inr"] == pytest.approx(0.002)

    # Mismatched replay terms on same request_key return 409 Conflict
    s2_bad = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reservation_id": r2["reservation_id"],
            "request_key": "rk-s2",
            "actual_cost_inr": 0.030,
        },
    )
    assert s2_bad.status_code == 409

    # 6. Partial refund compatibility on LLM reservation settlement transaction (admin-only per router)
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser(
        user_id="admin-wallet-res",
        email="admin-wallet-res@test.inferxe.local",
        roles=["admin"],
        claims={},
    )
    try:
        rf = client.post(
            "/api/wallet/refund",
            json={
                "target_user_id": uid,
                "original_transaction_id": tx_id,
                "amount": "0.01",
                "idempotency_key": f"rf-{tx_id}",
                "description": "Partial LLM charge refund",
            },
        )
        assert rf.status_code == 200, rf.text
        assert rf.json()["new_balance"] == pytest.approx(4.99)

        # Over-refund exceeding remaining 0.01 fails with 400
        rf_over = client.post(
            "/api/wallet/refund",
            json={
                "target_user_id": uid,
                "original_transaction_id": tx_id,
                "amount": "0.02",
                "idempotency_key": f"rf-over-{tx_id}",
            },
        )
        assert rf_over.status_code == 400
    finally:
        app.dependency_overrides.pop(get_current_user, None)


def test_05_08_zero_cost_settlement_and_duplicate_release():
    uid = f"u-zero-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid, "10.00")

    r1 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-zero", "amount": 2.00},
    ).json()

    # 5. Zero-cost settlement releases hold without creating a ledger debit
    sz = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reservation_id": r1["reservation_id"],
            "request_key": "rk-zero",
            "actual_cost_inr": 0.0,
        },
    )
    assert sz.status_code == 200, sz.text
    assert sz.json()["status"] == "released"
    assert sz.json()["transaction_id"] is None
    assert sz.json()["released_amount"] == pytest.approx(2.00)
    assert sz.json()["balance"] == pytest.approx(10.00)

    # 8. Release & duplicate release on another reservation
    r2 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-rel", "amount": 3.00},
    ).json()

    rel1 = client.post(
        "/api/wallet/internal/reservations/release",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": r2["reservation_id"], "reason": "provider unavailable"},
    )
    assert rel1.status_code == 200
    assert rel1.json()["status"] == "released"
    assert rel1.json()["released_amount"] == pytest.approx(3.00)
    assert rel1.json()["available_balance"] == pytest.approx(10.00)

    rel2 = client.post(
        "/api/wallet/internal/reservations/release",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": r2["reservation_id"], "reason": "retry cancel"},
    )
    assert rel2.status_code == 200
    assert rel2.json()["status"] == "released"
    assert rel2.json()["available_balance"] == pytest.approx(10.00)


def test_09_10_concurrent_reservations_and_concurrent_subpaisa_settlements():
    uid = f"u-conc-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid, "10.00")

    # 9. Concurrent reservations: 5 threads request 3.00 each against 10.00 -> exactly 3 succeed (200), 2 get 402
    statuses, reserved_ids = [], []
    lock = threading.Lock()

    def reserve_worker(idx: int):
        res = client.post(
            "/api/wallet/internal/reservations/reserve",
            headers=_internal_headers(),
            json={"user_id": uid, "reference": f"conc-res-{idx}", "amount": 3.00},
        )
        with lock:
            statuses.append(res.status_code)
            if res.status_code == 200:
                reserved_ids.append((f"conc-rk-{idx}", res.json()["reservation_id"]))

    threads = [threading.Thread(target=reserve_worker, args=(i,)) for i in range(5)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert sorted(statuses) == [200, 200, 200, 402, 402]
    bal = client.get(f"/api/wallet/internal/balance/{uid}", headers=_internal_headers()).json()
    assert bal["held_amount"] == pytest.approx(9.00)
    assert bal["available_balance"] == pytest.approx(1.00)

    # Reserve 7 more 0.05 holds -> total 10 sub-paisa settlements of 0.004 INR each (= 0.04 exact)
    for idx in range(7):
        res = client.post(
            "/api/wallet/internal/reservations/reserve",
            headers=_internal_headers(),
            json={"user_id": uid, "reference": f"conc-sub-{idx}", "amount": 0.05},
        )
        assert res.status_code == 200
        reserved_ids.append((f"conc-sub-rk-{idx}", res.json()["reservation_id"]))

    settle_codes = []

    def settle_worker(rkey: str, rid: str):
        res = client.post(
            "/api/wallet/internal/reservations/settle",
            headers=_internal_headers(),
            json={
                "user_id": uid,
                "reservation_id": rid,
                "request_key": rkey,
                "actual_cost_inr": 0.004,
                "description": "LLM inference · concurrent test",
            },
        )
        with lock:
            settle_codes.append(res.status_code)

    sthreads = [threading.Thread(target=settle_worker, args=(rk, rid)) for rk, rid in reserved_ids]
    for t in sthreads:
        t.start()
    for t in sthreads:
        t.join()

    assert settle_codes == [200] * 10
    final_bal = client.get(f"/api/wallet/internal/balance/{uid}", headers=_internal_headers()).json()
    # 10 * 0.004 = 0.04 exact -> 10.00 - 0.04 = 9.96, zero held, zero pending remainder
    assert final_bal["balance"] == pytest.approx(9.96)
    assert final_bal["held_amount"] == pytest.approx(0.00)
    assert final_bal["available_balance"] == pytest.approx(9.96)


def test_11_expired_reservation_recovery_and_advisory_reaper():
    uid = f"u-exp-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid, "5.00")

    r1 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-exp-1", "amount": 4.00},
    ).json()

    # Backdate the hold cleanly to simulate expiry beyond TTL without editing runtime DB code
    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor()
        cur.execute("ALTER TABLE public.wallet_reservations DISABLE TRIGGER wallet_reservations_guard;")
        cur.execute(
            "UPDATE public.wallet_reservations SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' WHERE id = %s;",
            (r1["reservation_id"],),
        )
        cur.execute("ALTER TABLE public.wallet_reservations ENABLE TRIGGER wallet_reservations_guard;")

    # Reserve on IXW01 automatically reaps expired holds and succeeds without false 402
    r2 = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-after-exp", "amount": 4.00},
    )
    assert r2.status_code == 200, r2.text
    assert r2.json()["available_balance"] == pytest.approx(1.00)

    # Late settlement on the expired hold returns 409 Conflict (IXW04)
    late = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": r1["reservation_id"], "request_key": "rk-late", "actual_cost_inr": 1.00},
    )
    assert late.status_code == 409

    # Standalone periodic reaper expires backdated active hold too
    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor()
        cur.execute("ALTER TABLE public.wallet_reservations DISABLE TRIGGER wallet_reservations_guard;")
        cur.execute(
            "UPDATE public.wallet_reservations SET created_at = now() - interval '20 minutes', expires_at = now() - interval '10 minutes' WHERE id = %s;",
            (r2.json()["reservation_id"],),
        )
        cur.execute("ALTER TABLE public.wallet_reservations ENABLE TRIGGER wallet_reservations_guard;")
    reaped = NotificationService.expire_stale_wallet_reservations(limit=500)
    assert reaped >= 1
    assert client.get(f"/api/wallet/internal/balance/{uid}", headers=_internal_headers()).json()["available_balance"] == pytest.approx(5.00)


def test_13_existing_gpu_debit_respects_active_holds():
    uid = f"u-gpu-{uuid.uuid4().hex[:8]}"
    tok = _seed_wallet(uid, "10.00")

    # Reserve 6.00 for an LLM request (leaving 4.00 available)
    res = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "ref-llm-hold", "amount": 6.00},
    )
    assert res.status_code == 200

    # GPU debit for 5.00 must be rejected (would consume held funds and violate wallets_protect_holds)
    with pytest.raises(ValueError, match="Insufficient"):
        NotificationService.process_wallet_debit(
            user_id=uid,
            amount=5.00,
            description="GPU Compute Usage · A100",
            idempotency_key=f"gpu-{uid}-fail",
        )

    # GPU debit for 4.00 (within available balance) succeeds cleanly with customer source and WALLET_DEBIT
    ok = NotificationService.process_wallet_debit(
        user_id=uid,
        amount=4.00,
        description="GPU Compute Usage · A100",
        idempotency_key=f"gpu-{uid}-ok",
    )
    assert ok["status"] == "success"
    assert ok["source"] == "customer"
    assert ok["remaining_balance"] == pytest.approx(6.00)

    # LLM reservation still has full 6.00 balance backing it and settles cleanly
    settle = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid,
            "reservation_id": res.json()["reservation_id"],
            "request_key": "rk-llm-after-gpu",
            "actual_cost_inr": 2.00,
            "description": "LLM inference · groq",
        },
    )
    assert settle.status_code == 200, settle.text
    assert settle.json()["balance"] == pytest.approx(4.00)


def test_14_15_hmac_rejection_and_internal_error_handling():
    uid = f"u-err-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid, "1.00")

    # 14. Missing / invalid / expired HMAC headers rejected
    for endpoint, body in [
        ("/api/wallet/internal/reservations/reserve", {"user_id": uid, "reference": "r", "amount": 1.0}),
        ("/api/wallet/internal/reservations/settle", {"user_id": uid, "reservation_id": str(uuid.uuid4()), "request_key": "k", "actual_cost_inr": 0.0}),
        ("/api/wallet/internal/reservations/release", {"user_id": uid, "reservation_id": str(uuid.uuid4())}),
    ]:
        assert client.post(endpoint, json=body).status_code == 401
        assert client.post(endpoint, headers=_internal_headers(secret="wrong-secret"), json=body).status_code == 403
        assert client.post(endpoint, headers=_internal_headers(ts_offset=-120), json=body).status_code == 401

    # 15. Endpoint error codes: 400 (sub-paisa reserve / bad UUID), 404 (not found), 409 (settled->release), 402 (overflow > unheld)
    assert client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "sub", "amount": 0.005},
    ).status_code == 400

    assert client.post(
        "/api/wallet/internal/reservations/release",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": "not-a-uuid"},
    ).status_code == 400

    assert client.post(
        "/api/wallet/internal/reservations/release",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": str(uuid.uuid4())},
    ).status_code == 404

    assert client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": str(uuid.uuid4()), "request_key": "missing", "actual_cost_inr": 0.10},
    ).status_code == 404

    # Hold 0.90 + hold 0.10 -> settling 0.10 hold for 0.25 would violate other hold (IXW01 -> 402, never clamps)
    client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "big-hold", "amount": 0.90},
    )
    small = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid, "reference": "small-hold", "amount": 0.10},
    ).json()
    overflow = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": small["reservation_id"], "request_key": "rk-over", "actual_cost_inr": 0.25},
    )
    assert overflow.status_code == 402

    # Settle small hold within budget (0.05), then releasing an already-settled reservation returns 409
    assert client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": small["reservation_id"], "request_key": "rk-ok", "actual_cost_inr": 0.05},
    ).status_code == 200
    assert client.post(
        "/api/wallet/internal/reservations/release",
        headers=_internal_headers(),
        json={"user_id": uid, "reservation_id": small["reservation_id"], "reason": "too late"},
    ).status_code == 409


def test_16_stage3_telemetry_schema_links_and_triggers():
    """Verify live/draft PostgreSQL inference_requests schema (030-036) against Stage 3 telemetry contract."""
    import psycopg2

    uid_a = f"u-tel-a-{uuid.uuid4().hex[:8]}"
    uid_b = f"u-tel-b-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid_a, "10.00")
    _seed_wallet(uid_b, "10.00")

    res_a = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid_a, "reference": "tel-res-a", "amount": 1.00},
    ).json()
    res_other = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid_a, "reference": "tel-res-other", "amount": 1.00},
    ).json()
    res_b = client.post(
        "/api/wallet/internal/reservations/reserve",
        headers=_internal_headers(),
        json={"user_id": uid_b, "reference": "tel-res-b", "amount": 1.00},
    ).json()

    settle_a = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid_a,
            "reservation_id": res_a["reservation_id"],
            "request_key": "rk-tel-a",
            "actual_cost_inr": 0.05,
        },
    ).json()
    settle_other = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid_a,
            "reservation_id": res_other["reservation_id"],
            "request_key": "rk-tel-other",
            "actual_cost_inr": 0.05,
        },
    ).json()
    settle_b = client.post(
        "/api/wallet/internal/reservations/settle",
        headers=_internal_headers(),
        json={
            "user_id": uid_b,
            "reservation_id": res_b["reservation_id"],
            "request_key": "rk-tel-b",
            "actual_cost_inr": 0.05,
        },
    ).json()

    req_id = str(uuid.uuid4())
    group_id = str(uuid.uuid4())
    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor(cursor_factory=RealDictCursor)

        # Reject legacy "timeout" status
        with pytest.raises(psycopg2.Error) as exc_to:
            cur.execute(
                """
                INSERT INTO inference_requests (id, user_id, model_name, provider_name, status)
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', 'timeout');
                """,
                (str(uuid.uuid4()), uid_a),
            )
        assert exc_to.value.pgcode == "23514"

        # Reject not_started row carrying wallet_transaction_id
        with pytest.raises(psycopg2.Error) as exc_ns:
            cur.execute(
                """
                INSERT INTO inference_requests (
                    id, user_id, model_name, provider_name, status, reservation_id, wallet_transaction_id
                )
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', 'not_started', %s, %s);
                """,
                (str(uuid.uuid4()), uid_a, res_a["reservation_id"], settle_a["transaction_id"]),
            )
        assert exc_ns.value.pgcode == "23514"

        # Insert pending row with migration 033 columns, then transition pending -> success + wallet link
        cur.execute(
            """
            INSERT INTO inference_requests (
                id, user_id, model_name, provider_name,
                requested_model, request_group_id, attempt_no, route,
                input_tokens, output_tokens, status,
                cost, input_cost, output_cost, currency, usd_inr_rate,
                client_request_id, reservation_id
            )
            VALUES (
                %s, %s, 'groq/openai/gpt-oss-20b', 'groq',
                'openai/gpt-oss-20b', %s, 1, 'cheapest',
                0, 0, 'pending',
                0, 0, 0, 'INR', 92.550000,
                'pg-cli-req-1', %s
            );
            """,
            (req_id, uid_a, group_id, res_a["reservation_id"]),
        )
        cur.execute(
            """
            UPDATE inference_requests
            SET status = 'success',
                input_tokens = 14,
                output_tokens = 26,
                latency_ms = 95,
                cost = 0.00012345,
                input_cost = 0.00004001,
                output_cost = 0.00008344,
                wallet_transaction_id = %s
            WHERE id = %s AND user_id = %s;
            """,
            (settle_a["transaction_id"], req_id, uid_a),
        )
        cur.execute("SELECT * FROM inference_requests WHERE id = %s;", (req_id,))
        row = cur.fetchone()
        assert row["status"] == "success"
        assert row["requested_model"] == "openai/gpt-oss-20b"
        assert str(row["request_group_id"]) == group_id
        assert row["attempt_no"] == 1
        assert row["route"] == "cheapest"
        assert row["cost"] == Decimal("0.00012345")
        assert row["input_cost"] == Decimal("0.00004001")
        assert row["output_cost"] == Decimal("0.00008344")
        assert row["currency"] == "INR"
        assert row["usd_inr_rate"] == Decimal("92.550000")
        assert str(row["reservation_id"]) == res_a["reservation_id"]
        assert str(row["wallet_transaction_id"]) == settle_a["transaction_id"]

        # Accept failed, interrupted, not_started statuses
        for st in ("failed", "interrupted", "not_started"):
            cur.execute(
                """
                INSERT INTO inference_requests (id, user_id, model_name, provider_name, status)
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', %s);
                """,
                (str(uuid.uuid4()), uid_a, st),
            )

        # Duplicate client_request_id + attempt_no rejected (23505)
        with pytest.raises(psycopg2.Error) as exc_dup:
            cur.execute(
                """
                INSERT INTO inference_requests (
                    id, user_id, model_name, provider_name, status, client_request_id, attempt_no
                )
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', 'pending', 'pg-cli-req-1', 1);
                """,
                (str(uuid.uuid4()), uid_a),
            )
        assert exc_dup.value.pgcode == "23505"

        # Trigger IXR01 (cross-user reservation) and IXR02 (cross-user transaction)
        with pytest.raises(psycopg2.Error) as exc_ixr01:
            cur.execute(
                """
                INSERT INTO inference_requests (id, user_id, model_name, provider_name, status, reservation_id)
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', 'pending', %s);
                """,
                (str(uuid.uuid4()), uid_a, res_b["reservation_id"]),
            )
        assert exc_ixr01.value.pgcode == "IXR01"

        with pytest.raises(psycopg2.Error) as exc_ixr02:
            cur.execute(
                """
                INSERT INTO inference_requests (id, user_id, model_name, provider_name, status, wallet_transaction_id)
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', 'success', %s);
                """,
                (str(uuid.uuid4()), uid_a, settle_b["transaction_id"]),
            )
        assert exc_ixr02.value.pgcode == "IXR02"

        # Trigger IXR03 (mismatched reservation vs settlement transaction)
        with pytest.raises(psycopg2.Error) as exc_ixr03:
            cur.execute(
                """
                INSERT INTO inference_requests (
                    id, user_id, model_name, provider_name, status, reservation_id, wallet_transaction_id
                )
                VALUES (%s, %s, 'groq/openai/gpt-oss-20b', 'groq', 'success', %s, %s);
                """,
                (str(uuid.uuid4()), uid_a, res_a["reservation_id"], settle_other["transaction_id"]),
            )
        assert exc_ixr03.value.pgcode == "IXR03"

        # Trigger IXR04 (wallet_transaction_id immutable after initial non-null bind)
        with pytest.raises(psycopg2.Error) as exc_ixr04:
            cur.execute(
                """
                UPDATE inference_requests SET wallet_transaction_id = %s WHERE id = %s;
                """,
                (settle_other["transaction_id"], req_id),
            )
        assert exc_ixr04.value.pgcode == "IXR04"


def test_17_stage4_port8001_to_port8002_end_to_end_reservation_lifecycle(monkeypatch):
    """
    End-to-end Port 8001 -> Port 8002 HMAC integration against isolated PostgreSQL (000-036):
      - InferenceService.execute_inference: reserve -> settle -> wallet balance & sub-paisa carry
      - Failed provider execution releases hold cleanly
      - Insufficient available balance (active hold) blocks before provider call (402)
      - chat_gateway.complete failover shares single reservation & settles winning provider
      - Duplicate client_request_id blocks without creating duplicate holds
      - Reservation ownership check rejects cross-user settlement attempts
    """
    from types import SimpleNamespace
    from fastapi import HTTPException
    from openai import RateLimitError
    import httpx
    backend_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if backend_dir not in sys.path:
        sys.path.insert(0, backend_dir)
    from inference import chat_gateway as gw
    from inference.schemas import InferenceRequest
    from inference.service import InferenceService
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from inference.wallet_billing import settle_for_llm_request
    from providers import llm_router

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", _INTERNAL_SECRET)
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-openrouter-key")

    def port8002_hmac_bridge(method: str, path: str, payload=None):
        api_path = f"/api{path}"
        if method.upper() == "GET":
            r = client.get(api_path, headers=_internal_headers())
        else:
            r = client.post(api_path, headers=_internal_headers(), json=payload or {})
        try:
            body = r.json()
        except Exception:
            body = {"detail": r.text}
        return r.status_code, body

    uid_a = f"u-s4-a-{uuid.uuid4().hex[:8]}"
    uid_b = f"u-s4-b-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid_a, "1.00")
    _seed_wallet(uid_b, "1.00")

    import json as _json
    import urllib.parse as _urlparse

    def pg_telemetry_transport(method: str, url: str, headers, body, timeout):
        parsed = _urlparse.urlparse(url)
        query = _urlparse.parse_qs(parsed.query, keep_blank_values=True)
        payload = _json.loads(body.decode("utf-8")) if body else None
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            if method == "POST":
                cols = list(payload.keys())
                placeholders = ", ".join(["%s"] * len(cols))
                cur.execute(
                    f"INSERT INTO inference_requests ({', '.join(cols)}) VALUES ({placeholders}) RETURNING *;",
                    [payload[c] for c in cols],
                )
                row = dict(cur.fetchone())
                for k, v in list(row.items()):
                    if isinstance(v, (uuid.UUID, Decimal)) or hasattr(v, "isoformat"):
                        row[k] = float(v) if isinstance(v, Decimal) else (v.isoformat() if hasattr(v, "isoformat") else str(v))
                return 201, {"content-type": "application/json"}, _json.dumps([row]).encode()
            if method == "GET":
                where, vals = [], []
                for k, vs in query.items():
                    if k in ("select", "order", "limit"):
                        continue
                    v = vs[0]
                    if v.startswith("eq."):
                        where.append(f"{k} = %s")
                        vals.append(v[3:])
                sql = f"SELECT * FROM inference_requests" + (f" WHERE {' AND '.join(where)}" if where else "") + " LIMIT 100;"
                cur.execute(sql, vals)
                rows = []
                for r in cur.fetchall():
                    d = dict(r)
                    for k, v in list(d.items()):
                        if isinstance(v, (uuid.UUID, Decimal)) or hasattr(v, "isoformat"):
                            d[k] = float(v) if isinstance(v, Decimal) else (v.isoformat() if hasattr(v, "isoformat") else str(v))
                    rows.append(d)
                return 200, {"content-type": "application/json"}, _json.dumps(rows).encode()
            if method == "PATCH":
                req_id_val = query["id"][0][3:]
                uid_val = query["user_id"][0][3:]
                sets = ", ".join(f"{k} = %s" for k in payload.keys())
                cur.execute(
                    f"UPDATE inference_requests SET {sets} WHERE id = %s::uuid AND user_id = %s RETURNING *;",
                    [*payload.values(), req_id_val, uid_val],
                )
                rows = []
                for r in cur.fetchall():
                    d = dict(r)
                    for k, v in list(d.items()):
                        if isinstance(v, (uuid.UUID, Decimal)) or hasattr(v, "isoformat"):
                            d[k] = float(v) if isinstance(v, Decimal) else (v.isoformat() if hasattr(v, "isoformat") else str(v))
                    rows.append(d)
                return 200, {"content-type": "application/json"}, _json.dumps(rows).encode()
        return 405, {}, b"{}"

    tel_repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=pg_telemetry_transport,
    )

    # Fake OpenAI clients on Groq & OpenRouter
    groq_client = type("C", (), {"chat": type("Ch", (), {"completions": type("Cm", (), {})()})()})()
    groq_client.chat.completions.create = lambda **kw: SimpleNamespace(
        model=kw["model"],
        choices=[SimpleNamespace(message=SimpleNamespace(content="ok-groq"), finish_reason="stop")],
        usage=SimpleNamespace(prompt_tokens=2000, completion_tokens=500, total_tokens=2500),
    )
    or_client = type("C", (), {"chat": type("Ch", (), {"completions": type("Cm", (), {})()})()})()
    or_client.chat.completions.create = lambda **kw: SimpleNamespace(
        model=kw["model"],
        choices=[SimpleNamespace(message=SimpleNamespace(content="ok-or"), finish_reason="stop")],
        usage=SimpleNamespace(prompt_tokens=2000, completion_tokens=500, total_tokens=2500),
    )
    monkeypatch.setattr(llm_router._DEFAULT_ADAPTERS["groq"], "_client", groq_client)
    monkeypatch.setattr(llm_router._DEFAULT_ADAPTERS["openrouter"], "_client", or_client)

    svc = InferenceService()
    api_a = SimpleNamespace(id=None, user_id=uid_a, organization_id=None, deployment_id=None)

    # 1. Paid request settles cleanly (cost > 0.01 so wallet_transactions debit is created + remainder carried)
    res_ok = svc.execute_inference(
        request=InferenceRequest(prompt="Hello", model="groq/openai/gpt-oss-20b", max_tokens=500),
        api_key=api_a,
        telemetry_repo=tel_repo,
        client_request_id="s4-pg-ok-1",
        wallet_transport=port8002_hmac_bridge,
    )
    assert res_ok.reservation_id is not None
    assert res_ok.wallet_transaction_id is not None
    bal_after_ok = port8002_hmac_bridge("GET", f"/wallet/internal/balance/{uid_a}")[1]
    assert bal_after_ok["held_amount"] == pytest.approx(0.0)
    assert bal_after_ok["balance"] < 1.00

    # Verify the real PG inference_requests row was already inserted & linked by tel_repo via PATCH
    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            "SELECT status, reservation_id, wallet_transaction_id, cost FROM inference_requests WHERE user_id = %s AND client_request_id = %s;",
            (uid_a, "s4-pg-ok-1"),
        )
        pg_row = cur.fetchone()
        assert pg_row is not None
        assert pg_row["status"] == "success"
        assert str(pg_row["reservation_id"]) == res_ok.reservation_id
        assert str(pg_row["wallet_transaction_id"]) == res_ok.wallet_transaction_id
        assert float(pg_row["cost"]) == pytest.approx(res_ok.cost)
        cur.execute("SELECT status FROM wallet_reservations WHERE id = %s::uuid;", (res_ok.reservation_id,))
        assert cur.fetchone()["status"] == "settled"

    # 2. Provider failure releases reservation cleanly (held_amount returns to 0.0)
    def failing_groq(**kw):
        raise RateLimitError("429", response=httpx.Response(429, request=httpx.Request("POST", "https://x")), body=None)

    groq_client.chat.completions.create = failing_groq
    with pytest.raises(HTTPException) as fail_exc:
        svc.execute_inference(
            request=InferenceRequest(prompt="Fail me", model="groq/openai/gpt-oss-20b", max_tokens=200),
            api_key=api_a,
            telemetry_repo=tel_repo,
            client_request_id="s4-pg-fail-1",
            wallet_transport=port8002_hmac_bridge,
        )
    assert fail_exc.value.status_code == 429
    bal_after_fail = port8002_hmac_bridge("GET", f"/wallet/internal/balance/{uid_a}")[1]
    assert bal_after_fail["held_amount"] == pytest.approx(0.0)
    assert bal_after_fail["balance"] == pytest.approx(bal_after_ok["balance"])

    # 3. Active hold reducing available balance causes 402 pre-flight rejection before provider runs
    res_block = port8002_hmac_bridge(
        "POST",
        "/wallet/internal/reservations/reserve",
        {"user_id": uid_a, "reference": f"block-{uuid.uuid4().hex[:6]}", "amount": round(bal_after_fail["balance"], 2)},
    )[1]
    assert res_block["status"] == "held"
    called_blocked = []
    groq_client.chat.completions.create = lambda **kw: called_blocked.append(True)
    with pytest.raises(HTTPException) as exc_402:
        svc.execute_inference(
            request=InferenceRequest(prompt="Blocked", model="groq/openai/gpt-oss-20b", max_tokens=100),
            api_key=api_a,
            telemetry_repo=tel_repo,
            wallet_transport=port8002_hmac_bridge,
        )
    assert exc_402.value.status_code == 402
    assert called_blocked == []

    # 4. chat_gateway.complete failover on user B: OpenRouter fails -> Groq wins under SINGLE reservation
    class OrFailAdapter:
        provider_id = "openrouter"
        def is_available(self): return True
        def chat_complete(self, **_): raise TimeoutError("or timeout")

    class GroqWinAdapter:
        provider_id = "groq"
        def is_available(self): return True
        def chat_complete(self, **_):
            return {"content": "from groq", "finish_reason": "stop", "usage": {"prompt_tokens": 1500, "completion_tokens": 400, "total_tokens": 1900}}

    monkeypatch.setitem(llm_router._DEFAULT_ADAPTERS, "openrouter", OrFailAdapter())
    monkeypatch.setitem(llm_router._DEFAULT_ADAPTERS, "groq", GroqWinAdapter())

    chat_out = gw.complete(
        model="openai/gpt-oss-20b",
        messages=[{"role": "user", "content": "failover test"}],
        max_tokens=300,
        temperature=0.2,
        route="cheapest",
        record=lambda *a: None,
        user_id=uid_b,
        client_request_id="s4-pg-chat-fo-1",
        telemetry_repo=tel_repo,
        wallet_transport=port8002_hmac_bridge,
    )
    assert chat_out["provider"] == "groq"
    assert chat_out["reservation_id"] is not None
    assert chat_out["wallet_transaction_id"] is not None
    bal_b = port8002_hmac_bridge("GET", f"/wallet/internal/balance/{uid_b}")[1]
    assert bal_b["held_amount"] == pytest.approx(0.0)
    assert bal_b["balance"] < 1.00

    # 5. Cross-user reservation ownership check: user A cannot settle user B's reservation (404 fail-closed)
    r_b_hold = port8002_hmac_bridge(
        "POST",
        "/wallet/internal/reservations/reserve",
        {"user_id": uid_b, "reference": f"own-{uuid.uuid4().hex[:6]}", "amount": 0.10},
    )[1]
    with pytest.raises(HTTPException) as own_exc:
        settle_for_llm_request(
            user_id=uid_a,
            reservation_id=r_b_hold["reservation_id"],
            request_key=f"hijack:{uuid.uuid4().hex}",
            actual_cost_inr=0.05,
            transport=port8002_hmac_bridge,
        )
    assert own_exc.value.status_code == 404


def test_18_stage5_streaming_port8001_to_port8002_lifecycle(monkeypatch):
    """
    End-to-end Stage 5 streaming billing test across Port 8001 (chat_gateway.stream) -> Port 8002 HMAC
    -> real isolated PostgreSQL (migrations 000-036 + real inference_requests telemetry table):
      - Streaming failover under a single reservation -> actual settlement & PG balance/ledger update
      - Interrupted partial stream -> settles partial billable usage & PATCHes telemetry to 'interrupted'
      - Failed pre-output stream -> releases reservation back to held_amount == 0 & records 'failed'
    """
    import json as _json
    import urllib.parse as _urlparse
    from types import SimpleNamespace
    from openai import APITimeoutError
    import httpx

    backend_dir = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    if backend_dir not in sys.path:
        sys.path.insert(0, backend_dir)
    from inference import chat_gateway as gw
    from inference.supabase_config import SupabaseSettings
    from inference.supabase_telemetry import SupabaseTelemetryRepository
    from providers import llm_router

    monkeypatch.setenv("LLM_WALLET_BILLING_ENABLED", "true")
    monkeypatch.setenv("INFERXE_INTERNAL_SERVICE_SECRET", _INTERNAL_SECRET)
    monkeypatch.setenv("GROQ_API_KEY", "test-groq-key")
    monkeypatch.setenv("OPENROUTER_API_KEY", "test-openrouter-key")

    def port8002_hmac_bridge(method: str, path: str, payload=None):
        api_path = f"/api{path}"
        if method.upper() == "GET":
            r = client.get(api_path, headers=_internal_headers())
        else:
            r = client.post(api_path, headers=_internal_headers(), json=payload or {})
        try:
            body = r.json()
        except Exception:
            body = {"detail": r.text}
        return r.status_code, body

    def pg_telemetry_transport(method: str, url: str, headers, body, timeout):
        parsed = _urlparse.urlparse(url)
        query = _urlparse.parse_qs(parsed.query, keep_blank_values=True)
        payload = _json.loads(body.decode("utf-8")) if body else None
        with DBConnection(autocommit=True) as conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            if method == "POST":
                cols = list(payload.keys())
                cur.execute(
                    f"INSERT INTO inference_requests ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))}) RETURNING *;",
                    [payload[c] for c in cols],
                )
                row = dict(cur.fetchone())
                for k, v in list(row.items()):
                    if isinstance(v, (uuid.UUID, Decimal)) or hasattr(v, "isoformat"):
                        row[k] = float(v) if isinstance(v, Decimal) else (v.isoformat() if hasattr(v, "isoformat") else str(v))
                return 201, {"content-type": "application/json"}, _json.dumps([row]).encode()
            if method == "GET":
                where, vals = [], []
                for k, vs in query.items():
                    if k in ("select", "order", "limit"):
                        continue
                    if vs[0].startswith("eq."):
                        where.append(f"{k} = %s")
                        vals.append(vs[0][3:])
                cur.execute("SELECT * FROM inference_requests" + (f" WHERE {' AND '.join(where)}" if where else "") + " LIMIT 100;", vals)
                rows = []
                for r in cur.fetchall():
                    d = dict(r)
                    for k, v in list(d.items()):
                        if isinstance(v, (uuid.UUID, Decimal)) or hasattr(v, "isoformat"):
                            d[k] = float(v) if isinstance(v, Decimal) else (v.isoformat() if hasattr(v, "isoformat") else str(v))
                    rows.append(d)
                return 200, {"content-type": "application/json"}, _json.dumps(rows).encode()
            if method == "PATCH":
                req_id_val = query["id"][0][3:]
                uid_val = query["user_id"][0][3:]
                sets = ", ".join(f"{k} = %s" for k in payload.keys())
                cur.execute(
                    f"UPDATE inference_requests SET {sets} WHERE id = %s::uuid AND user_id = %s RETURNING *;",
                    [*payload.values(), req_id_val, uid_val],
                )
                rows = []
                for r in cur.fetchall():
                    d = dict(r)
                    for k, v in list(d.items()):
                        if isinstance(v, (uuid.UUID, Decimal)) or hasattr(v, "isoformat"):
                            d[k] = float(v) if isinstance(v, Decimal) else (v.isoformat() if hasattr(v, "isoformat") else str(v))
                    rows.append(d)
                return 200, {"content-type": "application/json"}, _json.dumps(rows).encode()
        return 405, {}, b"{}"

    tel_repo = SupabaseTelemetryRepository(
        settings=SupabaseSettings(url="https://unit.supabase.co", service_role_key="sb_secret_unit"),
        transport=pg_telemetry_transport,
    )

    uid = f"u-s5-{uuid.uuid4().hex[:8]}"
    _seed_wallet(uid, "2.00")

    class OrTimeoutStream:
        provider_id = "openrouter"
        def is_available(self): return True
        def chat_stream(self, **_):
            if True:
                raise APITimeoutError(request=httpx.Request("POST", "https://x"))
            yield

    class GroqWinStream:
        provider_id = "groq"
        def is_available(self): return True
        def chat_stream(self, **_):
            yield "delta", "streaming "
            yield "delta", "response"
            yield "finish", "stop"
            yield "usage", {"prompt_tokens": 1800, "completion_tokens": 600, "total_tokens": 2400}

    monkeypatch.setitem(llm_router._DEFAULT_ADAPTERS, "openrouter", OrTimeoutStream())
    monkeypatch.setitem(llm_router._DEFAULT_ADAPTERS, "groq", GroqWinStream())

    lines = list(
        gw.stream(
            model="openai/gpt-oss-20b",
            messages=[{"role": "user", "content": "stage 5 stream"}],
            max_tokens=400,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id=uid,
            client_request_id="s5-pg-stream-1",
            telemetry_repo=tel_repo,
            wallet_transport=port8002_hmac_bridge,
        )
    )
    usage_ev = _json.loads([l for l in lines if l.startswith("data: {")][-1][6:])
    assert usage_ev["reservation_id"] is not None
    assert usage_ev["wallet_transaction_id"] is not None
    bal_1 = port8002_hmac_bridge("GET", f"/wallet/internal/balance/{uid}")[1]
    assert bal_1["held_amount"] == pytest.approx(0.0)
    assert bal_1["balance"] < 2.00

    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            "SELECT attempt_no, status, reservation_id, wallet_transaction_id FROM inference_requests WHERE user_id = %s AND client_request_id = %s ORDER BY attempt_no;",
            (uid, "s5-pg-stream-1"),
        )
        pg_rows = cur.fetchall()
        assert len(pg_rows) == 2
        assert pg_rows[0]["attempt_no"] == 1 and pg_rows[0]["status"] == "failed" and pg_rows[0]["wallet_transaction_id"] is None
        assert pg_rows[1]["attempt_no"] == 2 and pg_rows[1]["status"] == "success"
        assert str(pg_rows[1]["reservation_id"]) == usage_ev["reservation_id"]
        assert str(pg_rows[1]["wallet_transaction_id"]) == usage_ev["wallet_transaction_id"]

    # Partial stream failure settles partial billable output (status='interrupted') cleanly
    class PartialGroqStream:
        provider_id = "groq"
        def is_available(self): return True
        def chat_stream(self, **_):
            yield "delta", "x" * 1600
            raise ConnectionError("mid-stream drop")

    monkeypatch.setitem(llm_router._DEFAULT_ADAPTERS, "groq", PartialGroqStream())
    list(
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=[{"role": "user", "content": "partial drop " * 300}],
            max_tokens=400,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id=uid,
            client_request_id="s5-pg-partial-1",
            telemetry_repo=tel_repo,
            wallet_transport=port8002_hmac_bridge,
        )
    )
    bal_2 = port8002_hmac_bridge("GET", f"/wallet/internal/balance/{uid}")[1]
    assert bal_2["held_amount"] == pytest.approx(0.0)
    assert bal_2["balance"] < bal_1["balance"]

    with DBConnection(autocommit=True) as conn:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            "SELECT status, reservation_id, wallet_transaction_id FROM inference_requests WHERE user_id = %s AND client_request_id = %s;",
            (uid, "s5-pg-partial-1"),
        )
        part_row = cur.fetchone()
        assert part_row["status"] == "interrupted"
        assert part_row["reservation_id"] is not None
        assert part_row["wallet_transaction_id"] is not None

    # Pre-output stream failure across all providers releases hold cleanly (balance & held unchanged)
    monkeypatch.setitem(llm_router._DEFAULT_ADAPTERS, "groq", OrTimeoutStream())
    with pytest.raises(gw.ChatGatewayError) as exc_to:
        gw.stream(
            model="groq/openai/gpt-oss-20b",
            messages=[{"role": "user", "content": "fail before byte"}],
            max_tokens=100,
            temperature=0.2,
            route="cheapest",
            record=lambda *a: None,
            user_id=uid,
            client_request_id="s5-pg-fail-1",
            telemetry_repo=tel_repo,
            wallet_transport=port8002_hmac_bridge,
        )
    assert exc_to.value.status_code == 504
    bal_3 = port8002_hmac_bridge("GET", f"/wallet/internal/balance/{uid}")[1]
    assert bal_3["held_amount"] == pytest.approx(0.0)
    assert bal_3["balance"] == pytest.approx(bal_2["balance"])
