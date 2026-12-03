"""
Migration 018 and the wallet, on a real PostgreSQL (isolated test database only; see live_db_guard.py).

The payment-order store and settlement run against public.payment_orders as created by 018, and the credit goes
through the real wallet recharge (wallets, wallet_transactions, notification_outbox). Paytm itself is a stub: this
checks the database contract, not the gateway. Run with INFERXE_TEST_DATABASE_URL set to a database built from
database/migrations (000 -> 018); without it the module is not collected.
"""

import os
import sys
import uuid
from decimal import Decimal

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

from backend.notifications.tests.live_db_guard import require_isolated_test_database  # noqa: E402
require_isolated_test_database()  # refuses to run without an isolated test DB (never production)

import psycopg2  # noqa: E402
import pytest  # noqa: E402

from backend.notifications import payments  # noqa: E402
from backend.notifications.db import DBConnection, init_db  # noqa: E402

CONFIG = payments.PaytmConfig(mid="TESTMID0001", merchant_key="TestMerchantKey1", website="WEBSTAGING",
                              callback_url="https://example.test/cb", host=payments.PAYTM_HOSTS["staging"],
                              max_amount=Decimal("100000"))


class StubPaytm(payments.PaytmClient):
    def __init__(self, amount, status="TXN_SUCCESS"):
        super().__init__(CONFIG)
        self.amount, self.outcome, self.calls = amount, status, 0

    def order_status(self, order_id):
        self.calls += 1
        return {"mid": CONFIG.mid, "orderId": order_id, "txnId": f"T-{order_id}", "txnAmount": self.amount,
                "resultInfo": {"resultStatus": self.outcome, "resultCode": "01", "resultMsg": "stub"}}


@pytest.fixture(scope="module", autouse=True)
def schema():
    init_db()  # the notifications service's own startup step; 018 must already be applied
    with DBConnection() as conn:
        cur = conn.cursor()
        cur.execute("SELECT to_regclass('public.payment_orders') IS NOT NULL;")
        if not cur.fetchone()[0]:
            pytest.skip("public.payment_orders is missing: build the test database from database/migrations (018)")


def customer():
    """A customer with a profile, as every signed-in payer has (wallet_transactions.user_id references profiles)."""
    user_id = f"pay-live-{uuid.uuid4().hex[:8]}"
    with DBConnection() as conn:
        conn.cursor().execute("INSERT INTO profiles (user_id, email, full_name) VALUES (%s, %s, %s);",
                              (user_id, f"{user_id}@example.test", "Payment Test"))
    return user_id


def balance(user_id):
    with DBConnection() as conn:
        cur = conn.cursor()
        cur.execute("SELECT balance FROM wallets WHERE user_id = %s;", (user_id,))
        row = cur.fetchone()
        return Decimal(row[0]) if row else Decimal("0")


def test_order_lifecycle_and_single_credit_on_postgres():
    store, user = payments.PaymentOrderStore(), customer()
    order_id = f"IXW{uuid.uuid4().hex[:24]}"
    store.create(order_id, user, Decimal("499.00"))
    order = store.get(order_id)
    assert order["status"] == "created" and order["amount"] == Decimal("499.00") and order["currency"] == "INR"

    paytm = StubPaytm("499.00")
    assert payments.settle(order, paytm, store) == "success"
    settled = store.get(order_id)
    assert settled["status"] == "success" and settled["gateway_txn_id"] == f"T-{order_id}" and settled["credited_at"]
    assert balance(user) == Decimal("499.00")

    # A repeated settlement (duplicate callback) neither re-queries nor credits again.
    assert payments.settle(settled, paytm, store) == "success"
    assert payments.credit_wallet(user, Decimal("499.00"), order_id)["status"] == "skipped"  # outbox key paytm:<id>
    assert balance(user) == Decimal("499.00") and paytm.calls == 1


def test_failed_and_mismatched_payments_never_credit():
    store, user = payments.PaymentOrderStore(), customer()
    failed, mismatch = f"IXW{uuid.uuid4().hex[:24]}", f"IXW{uuid.uuid4().hex[:24]}"
    store.create(failed, user, Decimal("10.00"))
    store.create(mismatch, user, Decimal("10.00"))
    assert payments.settle(store.get(failed), StubPaytm("10.00", "TXN_FAILURE"), store) == "failed"
    assert payments.settle(store.get(mismatch), StubPaytm("1.00"), store) == "failed"
    assert store.get(mismatch)["result_code"] == "MISMATCH"
    assert balance(user) == Decimal("0")


def test_018_constraints_hold_for_the_application_queries():
    store, user = payments.PaymentOrderStore(), customer()
    order_id = f"IXW{uuid.uuid4().hex[:24]}"
    store.create(order_id, user, Decimal("5.00"))
    with pytest.raises(psycopg2.IntegrityError):  # a paid order needs a gateway transaction and a credit time
        store.update(order_id, status="success")
    with pytest.raises(ValueError):  # only known columns are ever interpolated
        store.update(order_id, user_id="someone-else")
    with pytest.raises(psycopg2.IntegrityError):
        store.create("bad id;", user, Decimal("5.00"))
