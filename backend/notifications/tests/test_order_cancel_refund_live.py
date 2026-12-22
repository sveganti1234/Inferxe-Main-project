"""
Order cancellation refunds against an ISOLATED local PostgreSQL (never production, never the shared dev project).
Only collected when INFERXE_TEST_DATABASE_URL is set; see live_db_guard.py. Covers what the fake cannot: real row
locks under concurrent cancellations, a concurrent support refund, and a real rollback when the refund fails.

Run from the repo root:
    INFERXE_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/inferxe_staging_test?sslmode=disable \
        python -m pytest backend/notifications/tests/test_order_cancel_refund_live.py -v
"""

from backend.notifications.tests.live_db_guard import require_isolated_test_database  # noqa: E402
require_isolated_test_database()  # refuses to run without an isolated test DB (never production)

import json  # noqa: E402
import threading  # noqa: E402
import uuid  # noqa: E402
from datetime import datetime, timedelta, timezone  # noqa: E402
from decimal import Decimal  # noqa: E402
from pathlib import Path  # noqa: E402

import pytest  # noqa: E402

from backend.notifications import db  # noqa: E402
from backend.notifications import service  # noqa: E402
from backend.notifications.service import NotificationService  # noqa: E402

FIXTURES = Path(__file__).parent / "fixtures"


def _sql(statement, params=None, fetch=False):
    with db.DBConnection(autocommit=True) as conn:
        cur = conn.cursor()
        cur.execute(statement, params)
        return cur.fetchall() if fetch else None


@pytest.fixture(scope="module", autouse=True)
def schema():
    db.init_db()
    _sql((FIXTURES / "supabase_profiles_stub.sql").read_text(encoding="utf-8"))
    # The Supabase orders table and the ledger's order link (migration 009 / baseline), reduced to what is used here.
    _sql("""CREATE TABLE IF NOT EXISTS orders (
                id uuid PRIMARY KEY, user_id text NOT NULL, order_number text, status text NOT NULL,
                details text, updated_at timestamptz DEFAULT now())""")
    _sql("ALTER TABLE wallet_transactions ADD COLUMN IF NOT EXISTS order_id uuid")
    service.clear_schema_cache()
    yield
    db.close_pool()


def _paid_order(starts_in=timedelta(minutes=10)):
    """A customer with a 1000 wallet and a 118 wallet order charged through the real debit path."""
    user = f"ord_{uuid.uuid4().hex[:8]}"
    oid = str(uuid.uuid4())
    _sql("INSERT INTO profiles (user_id) VALUES (%s) ON CONFLICT DO NOTHING", (user,))
    NotificationService.process_wallet_recharge(user, 1000.0, idempotency_key=f"seed_{user}")
    details = {"payment_method": "wallet", "reservation_starts_at": (datetime.now(timezone.utc) + starts_in).isoformat()}
    _sql("INSERT INTO orders (id, user_id, order_number, status, details) VALUES (%s, %s, %s, 'running', %s)",
         (oid, user, f"ORD-{oid[:6]}", json.dumps(details)))
    charge = NotificationService.process_wallet_debit(
        user_id=user, amount=118.0, description="GPU reservation", idempotency_key=f"order:{oid}:charge",
        transaction_type="usage_charge", source="order", transaction_reference=f"order:{oid}", order_id=oid)
    assert charge["status"] == "success"
    return user, oid, charge["transaction_id"]


def _state(user, oid, charge_id):
    balance = _sql("SELECT balance FROM wallets WHERE user_id = %s", (user,), fetch=True)[0][0]
    refunded = _sql("SELECT refunded_amount FROM wallet_transactions WHERE id = %s", (charge_id,), fetch=True)[0][0]
    refunds = _sql("SELECT amount FROM wallet_transactions WHERE user_id = %s AND transaction_type = 'refund'", (user,), fetch=True)
    status = _sql("SELECT status FROM orders WHERE id = %s", (oid,), fetch=True)[0][0]
    outbox = _sql("SELECT COUNT(*) FROM notification_outbox WHERE idempotency_key = %s", (f"order:{oid}:refund",), fetch=True)[0][0]
    return Decimal(balance), Decimal(refunded), [Decimal(r[0]) for r in refunds], status, outbox


def _together(fns):
    """Start every function at the same moment; return (results, errors)."""
    barrier = threading.Barrier(len(fns))
    results, errors, lock = [], [], threading.Lock()

    def run(fn):
        barrier.wait()
        try:
            r = fn()
            with lock:
                results.append(r)
        except Exception as exc:  # noqa: BLE001 (collected and asserted on)
            with lock:
                errors.append(exc)

    threads = [threading.Thread(target=run, args=(fn,)) for fn in fns]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    return results, errors


def test_concurrent_cancellations_refund_exactly_once():
    user, oid, charge_id = _paid_order()
    results, errors = _together([lambda: NotificationService.process_order_cancel_refund(user, oid)] * 8)
    assert errors == []
    assert sorted(r["status"] for r in results) == ["already_cancelled"] * 7 + ["cancelled"]
    assert sum(1 for r in results if r["status"] == "cancelled" and r["refunded"]) == 1
    assert len({r["refund_transaction_id"] for r in results}) == 1  # every caller reports the same refund
    balance, refunded, refunds, status, outbox = _state(user, oid, charge_id)
    assert (balance, refunded, refunds, status, outbox) == (Decimal("1000.00"), Decimal("118.00"), [Decimal("118.00")], "cancelled", 1)


def test_a_concurrent_support_refund_and_cancellation_never_credit_more_than_the_charge():
    user, oid, charge_id = _paid_order()
    results, errors = _together([
        lambda: NotificationService.process_order_cancel_refund(user, oid),
        lambda: NotificationService.process_wallet_refund(user, charge_id, Decimal("118.00"), idempotency_key=f"adm_{oid}"),
    ])
    # One of them refunds; the other finds nothing left (cancel: already_refunded, support: ValueError over the remainder).
    # The cancellation itself always succeeds; only the support refund may be refused.
    assert all(isinstance(e, ValueError) and "exceeds remaining" in str(e) for e in errors), errors
    assert [r["status"] for r in results if "refunded" in r] == ["cancelled"]
    balance, refunded, refunds, status, _ = _state(user, oid, charge_id)
    assert balance == Decimal("1000.00") and refunded == Decimal("118.00") and sum(refunds) == Decimal("118.00")
    assert status == "cancelled"


def test_a_failed_refund_rolls_back_the_cancellation_on_real_postgres(monkeypatch):
    user, oid, charge_id = _paid_order()

    def boom(cls, cur, **kw):
        cur.execute("SELECT 1/0")  # a real database error inside the refund transaction

    monkeypatch.setattr(service.NotificationService, "_notify_owner", classmethod(boom))
    with pytest.raises(Exception):
        NotificationService.process_order_cancel_refund(user, oid)
    assert _state(user, oid, charge_id) == (Decimal("882.00"), Decimal("0.00"), [], "running", 0)
    monkeypatch.undo()
    assert NotificationService.process_order_cancel_refund(user, oid)["refunded"] is True
    assert _state(user, oid, charge_id)[:2] == (Decimal("1000.00"), Decimal("118.00"))


def test_after_the_start_the_order_is_cancelled_without_a_refund_on_real_postgres():
    user, oid, charge_id = _paid_order(starts_in=timedelta(minutes=-1))
    res = NotificationService.process_order_cancel_refund(user, oid)
    assert (res["refunded"], res["reason"]) == (False, "reservation_started")
    assert _state(user, oid, charge_id) == (Decimal("882.00"), Decimal("0.00"), [], "cancelled", 0)
