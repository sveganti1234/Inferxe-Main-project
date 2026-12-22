"""Order cancellation with the automatic full wallet refund (approved policy, 2026-12-16).

A full refund of the remaining wallet charge (GST included) is given only before details.reservation_starts_at;
the cancel and the refund are one transaction. This fake keeps the state per transaction (snapshot on connect,
restored on rollback), so a failed refund can be shown to change nothing. Real locking and concurrent requests
are covered against PostgreSQL in test_order_cancel_refund_live.py.
"""

import copy
import json
import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import psycopg2
import pytest
from fastapi import HTTPException

from backend.notifications import router as router_mod
from backend.notifications import service
from backend.notifications.service import NotificationService

USER = "cust-1"
ORDER = "6afba895-2987-4fbe-a1ae-9de67777edb9"
CHARGE = "tx-charge-1"
NOW = datetime(2026, 12, 16, 12, 0, tzinfo=timezone.utc)


class State:
    def __init__(self):
        self.wallets = {USER: {"balance": Decimal("882.00"), "currency": "INR"}}
        self.tx = {}
        self.outbox = {}
        self.orders = {}
        self.notifications = []
        self.db_now = NOW  # what SELECT now() returns


def _insert_row(sql, params):
    m = re.match(r"INSERT INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)", sql.rstrip(";"))
    cols = [c.strip() for c in m.group(2).split(",")]
    vals = [v.strip() for v in m.group(3).split(",")]
    row, i = {}, 0
    for col, raw in zip(cols, vals):
        if raw == "%s":
            row[col] = params[i]
            i += 1
        else:
            row[col] = raw.strip("'")
    return row


class Cursor:
    def __init__(self, conn):
        self.conn = conn
        self.connection = conn
        self._row, self._rows = None, []

    def execute(self, sql, params=None):
        db = self.conn.state
        s = " ".join(sql.split())
        self._row, self._rows = None, []
        if "information_schema.columns" in s:
            self._rows = [{"column_name": c, "data_type": t} for c, t in
                          [("id", "text"), ("direction", "text"), ("transaction_type", "text"), ("source", "text"), ("order_id", "uuid")]]
        elif s.startswith("SAVEPOINT") or s.startswith("RELEASE") or s.startswith("ROLLBACK TO"):
            pass
        elif s.startswith("SELECT 1 FROM wallets WHERE user_id = %s FOR UPDATE"):
            self._row = {"?column?": 1} if params[0] in db.wallets else None
        elif s.startswith("SELECT id, status, details, order_number, deployment_id FROM orders"):
            o = db.orders.get(params[0])
            self._row = {"deployment_id": None, **o} if o and o["user_id"] == params[1] else None
        elif s == "SELECT now() AS now;":
            self._row = {"now": db.db_now}
        elif s.startswith("SELECT id, amount, refunded_amount FROM wallet_transactions WHERE idempotency_key = %s"):
            key, uid = params
            for t in db.tx.values():
                if t.get("idempotency_key") == key and t["user_id"] == uid and ("usage_charge" not in s or t["transaction_type"] == "usage_charge"):
                    self._row = {"id": t["id"], "amount": t["amount"], "refunded_amount": t.get("refunded_amount", Decimal("0"))}
        elif s.startswith("SELECT id, status FROM notification_outbox"):
            if params[0] in db.outbox:
                self._row = {"id": db.outbox[params[0]], "status": "PROCESSED"}
        elif s.startswith("INSERT INTO notification_outbox"):
            evt_id, _, _, _, key, _ = params
            if key in db.outbox:
                raise psycopg2.IntegrityError("duplicate key")
            db.outbox[key] = evt_id
        elif s.startswith("SELECT balance, currency FROM wallets"):
            w = db.wallets.get(params[0])
            self._row = dict(w) if w else None
        elif s.startswith("SELECT id, user_id, amount, currency, transaction_type, direction, refunded_amount FROM wallet_transactions"):
            t = db.tx.get(params[0])
            self._row = dict(t) if t and t["user_id"] == params[1] else None
        elif s.startswith("UPDATE wallets SET balance = %s, updated_at = %s WHERE user_id = %s"):
            db.wallets[params[2]]["balance"] = params[0]
        elif s.startswith("UPDATE wallet_transactions SET refunded_amount = %s"):
            db.tx[params[2]]["refunded_amount"] = params[0]
        elif s.startswith("INSERT INTO wallet_transactions"):
            row = _insert_row(s, params)
            row.setdefault("refunded_amount", Decimal("0"))
            db.tx[row["id"]] = row
        elif s.startswith("UPDATE orders SET status = 'cancelled'"):
            details, updated_at, oid, uid = params
            db.orders[oid].update({"status": "cancelled", "details": details, "updated_at": updated_at})
        else:
            raise AssertionError(f"unexpected SQL in fake: {s[:120]}")

    def fetchone(self):
        return self._row

    def fetchall(self):
        return self._rows


class Conn:
    def __init__(self, holder, autocommit):
        self.holder = holder
        self.autocommit = autocommit
        self.state = holder.state if autocommit else copy.deepcopy(holder.state)

    def cursor(self, *a, **k):
        return Cursor(self)

    def commit(self):
        self.holder.state = copy.deepcopy(self.state)

    def rollback(self):
        self.state = copy.deepcopy(self.holder.state)


class Holder:
    def __init__(self):
        self.state = State()


@pytest.fixture
def db(monkeypatch):
    holder = Holder()
    service.clear_schema_cache()

    class FakeDBConnection:
        def __init__(self, autocommit=True, **_):
            self.autocommit = autocommit

        def __enter__(self):
            self.conn = Conn(holder, self.autocommit)
            return self.conn

        def __exit__(self, exc_type, *_):
            if exc_type is not None and not self.autocommit:
                self.conn.rollback()
            return False

    monkeypatch.setattr(service, "DBConnection", FakeDBConnection)
    monkeypatch.setattr(service.NotificationService, "_notify_owner",
                        classmethod(lambda cls, cur, **kw: cur.connection.state.notifications.append(kw["notification_type"])))
    yield holder
    service.clear_schema_cache()


def seed(holder, *, status="running", starts_in=timedelta(minutes=10), method="wallet", charged=Decimal("118.00"), refunded=Decimal("0")):
    st = holder.state
    details = {"payment_method": method, "quote": {"total": 118}}
    if starts_in is not None:
        details["reservation_starts_at"] = (NOW + starts_in).isoformat()
    st.orders[ORDER] = {"id": ORDER, "user_id": USER, "status": status, "details": json.dumps(details), "order_number": "ORD-T1"}
    if charged:
        st.tx[CHARGE] = {"id": CHARGE, "user_id": USER, "amount": charged, "currency": "INR", "transaction_type": "usage_charge",
                         "direction": "debit", "refunded_amount": refunded, "idempotency_key": f"order:{ORDER}:charge"}


def cancel(now=NOW):
    return NotificationService.process_order_cancel_refund(user_id=USER, order_id=ORDER, now=now)


def refund_rows(holder):
    return [t for t in holder.state.tx.values() if t.get("transaction_type") == "refund"]


def test_cancel_before_start_refunds_the_full_charge_in_one_transaction(db):
    seed(db)
    res = cancel()
    assert res["status"] == "cancelled" and res["refunded"] is True
    assert res["refund_amount"] == pytest.approx(118.0)
    st = db.state
    assert st.wallets[USER]["balance"] == Decimal("1000.00")  # 882 + 118: the GST-inclusive total comes back
    assert st.tx[CHARGE]["refunded_amount"] == Decimal("118.00")
    [rf] = refund_rows(db)
    assert (rf["direction"], rf["amount"], rf["source"], rf["order_id"], rf["parent_transaction_id"], rf["idempotency_key"]) == \
        ("credit", Decimal("118.00"), "order", ORDER, CHARGE, f"order:{ORDER}:refund")
    order = st.orders[ORDER]
    details = json.loads(order["details"])
    assert order["status"] == "cancelled"
    assert details["payment_status"] == "Refunded (wallet)" and details["refund_status"] == "refunded"
    assert details["refund_transaction_id"] == rf["id"] == res["refund_transaction_id"]
    assert st.notifications == ["REFUND_INITIATED", "WALLET_REFUND"]


def test_a_repeated_cancellation_reports_the_first_refund_and_credits_nothing(db):
    seed(db)
    first = cancel()
    again = cancel(NOW + timedelta(minutes=1))
    assert again == {"status": "already_cancelled", "refunded": True, "refund_amount": pytest.approx(118.0),
                     "refund_transaction_id": first["refund_transaction_id"], "reason": "already_refunded"}
    assert db.state.wallets[USER]["balance"] == Decimal("1000.00")
    assert len(refund_rows(db)) == 1


def test_an_archived_cancelled_order_is_already_cancelled_and_left_unchanged(db):
    seed(db)
    first = cancel()
    db.state.orders[ORDER]["status"] = "archived"  # archived after the cancellation
    stored = db.state.orders[ORDER]["details"]
    again = cancel(NOW + timedelta(minutes=1))
    assert (again["status"], again["refund_transaction_id"]) == ("already_cancelled", first["refund_transaction_id"])
    assert db.state.orders[ORDER]["details"] == stored and db.state.orders[ORDER]["status"] == "archived"
    assert len(refund_rows(db)) == 1


def test_cancel_after_the_reservation_started_cancels_without_a_refund(db):
    seed(db, starts_in=timedelta(minutes=-1))
    res = cancel()
    assert (res["status"], res["refunded"], res["reason"]) == ("cancelled", False, "reservation_started")
    assert db.state.wallets[USER]["balance"] == Decimal("882.00")
    assert refund_rows(db) == []
    assert json.loads(db.state.orders[ORDER]["details"])["refund_status"] == "reservation_started"


def test_exactly_at_the_start_time_is_already_started(db):
    seed(db, starts_in=timedelta(0))
    assert cancel()["reason"] == "reservation_started"


def test_an_order_without_a_server_start_time_is_treated_as_started(db):
    seed(db, starts_in=None)  # older orders: details.start_date is client-editable and never trusted
    assert cancel()["reason"] == "reservation_started"
    assert refund_rows(db) == []


def test_a_simulated_card_order_is_cancelled_without_a_refund(db):
    seed(db, method="card", charged=None)
    res = cancel()
    assert (res["refunded"], res["reason"]) == (False, "no_wallet_charge")
    assert db.state.orders[ORDER]["status"] == "cancelled"


def test_a_pending_order_is_not_cancelled_while_its_payment_may_be_in_flight(db):
    seed(db, status="pending", charged=None)
    with pytest.raises(ValueError, match="still being confirmed"):
        cancel()
    assert db.state.orders[ORDER]["status"] == "pending"


def test_a_failed_refund_rolls_everything_back(db, monkeypatch):
    seed(db)

    def boom(cls, cur, **kw):
        raise psycopg2.OperationalError("notification insert failed")

    monkeypatch.setattr(service.NotificationService, "_notify_owner", classmethod(boom))
    with pytest.raises(psycopg2.OperationalError):
        cancel()
    st = db.state
    assert st.orders[ORDER]["status"] == "running"
    assert st.wallets[USER]["balance"] == Decimal("882.00")
    assert st.tx[CHARGE]["refunded_amount"] == Decimal("0")
    assert refund_rows(db) == [] and st.outbox == {}
    # and the customer can retry once the problem is gone
    monkeypatch.setattr(service.NotificationService, "_notify_owner", classmethod(lambda cls, cur, **kw: None))
    assert cancel()["refunded"] is True
    assert db.state.wallets[USER]["balance"] == Decimal("1000.00")


def test_a_refund_refused_by_the_wallet_rules_changes_nothing(db):
    seed(db)
    del db.state.wallets[USER]
    with pytest.raises(ValueError, match="Wallet not found"):
        cancel()
    assert db.state.orders[ORDER]["status"] == "running"
    assert refund_rows(db) == []


def test_an_already_fully_refunded_charge_is_not_refunded_again(db):
    seed(db, refunded=Decimal("118.00"))  # e.g. support refunded it through the admin route
    res = cancel()
    assert (res["status"], res["refunded"], res["reason"]) == ("cancelled", False, "already_refunded")
    assert db.state.wallets[USER]["balance"] == Decimal("882.00")
    assert db.state.tx[CHARGE]["refunded_amount"] == Decimal("118.00")


def test_a_partially_refunded_charge_gets_only_the_remainder(db):
    seed(db, refunded=Decimal("18.00"))
    res = cancel()
    assert res["refund_amount"] == pytest.approx(100.0)
    assert db.state.tx[CHARGE]["refunded_amount"] == Decimal("118.00")  # never more than was charged
    assert db.state.wallets[USER]["balance"] == Decimal("982.00")


def test_an_unknown_or_foreign_order_is_not_found(db):
    seed(db)
    with pytest.raises(LookupError):
        NotificationService.process_order_cancel_refund(user_id="someone-else", order_id=ORDER, now=NOW)
    assert db.state.orders[ORDER]["status"] == "running"


def test_internal_route_maps_not_found_to_404_and_refusals_to_409(db):
    seed(db, status="pending", charged=None)
    with pytest.raises(HTTPException) as e409:
        router_mod.internal_order_cancel(router_mod.InternalOrderCancelRequest(user_id=USER, order_id=ORDER))
    assert e409.value.status_code == 409
    with pytest.raises(HTTPException) as e404:
        router_mod.internal_order_cancel(router_mod.InternalOrderCancelRequest(user_id="nobody", order_id=ORDER))
    assert e404.value.status_code == 404
    with pytest.raises(Exception):
        router_mod.InternalOrderCancelRequest(user_id=USER, order_id="not-a-uuid")


def test_admin_refund_behaviour_is_unchanged_source_customer_no_order_link(db):
    seed(db)
    res = NotificationService.process_wallet_refund(USER, CHARGE, Decimal("10.00"), idempotency_key="adm-rf-1")
    assert res["status"] == "success"
    [rf] = refund_rows(db)
    assert rf["source"] == "customer" and "order_id" not in rf
    assert NotificationService.process_wallet_refund(USER, CHARGE, Decimal("10.00"), idempotency_key="adm-rf-1")["status"] == "skipped"
    assert db.state.wallets[USER]["balance"] == Decimal("892.00")


# ── Deployment-managed and completed orders (reconciliation 2026-12-17) ───────────────────────────────────────────
DEPLOYMENT = "0b9a1f0e-3c41-4f7a-9d55-1c2b3a4d5e6f"


def test_a_deployment_linked_order_is_refused_and_left_untouched(db):
    # A prepaid deployment order (created by the deployment service): cancelling only the order would leave the GPU
    # running and its wallet hold unsettled. Before this guard it was marked cancelled with reason no_wallet_charge.
    seed(db, method="Prepaid Wallet", charged=None)
    db.state.orders[ORDER]["deployment_id"] = DEPLOYMENT
    before = copy.deepcopy(db.state.orders[ORDER])
    with pytest.raises(service.OrderStateConflict) as exc:
        cancel()
    assert exc.value.code == "deployment_managed"
    assert db.state.orders[ORDER] == before
    assert db.state.wallets[USER]["balance"] == Decimal("882.00") and refund_rows(db) == []


def test_a_deployment_linked_wallet_order_is_refused_even_before_its_start_time(db):
    seed(db)  # a wallet charge exists and the refund window is open: still the deployment's to settle
    db.state.orders[ORDER]["deployment_id"] = DEPLOYMENT
    with pytest.raises(service.OrderStateConflict, match="Deployments page"):
        cancel()
    assert refund_rows(db) == [] and db.state.orders[ORDER]["status"] == "running"


def test_an_already_cancelled_deployment_order_reports_already_cancelled(db):
    seed(db, status="cancelled", method="Prepaid Wallet", charged=None)  # released by the deployment service
    db.state.orders[ORDER]["deployment_id"] = DEPLOYMENT
    assert cancel()["status"] == "already_cancelled"


@pytest.mark.parametrize("status", ["completed", "archived"])
def test_a_completed_or_archived_order_cannot_be_cancelled(db, status):
    seed(db, status=status)
    with pytest.raises(service.OrderStateConflict) as exc:
        cancel()
    assert exc.value.code == "order_completed"
    assert db.state.orders[ORDER]["status"] == status and refund_rows(db) == []


def test_without_an_explicit_time_the_database_clock_decides_the_refund_window(db):
    seed(db, starts_in=timedelta(minutes=10))
    db.state.db_now = NOW + timedelta(minutes=10)  # the database says the reservation has just started
    res = NotificationService.process_order_cancel_refund(user_id=USER, order_id=ORDER)
    assert res["reason"] == "reservation_started" and refund_rows(db) == []


def test_internal_route_returns_409_with_a_code_for_deployment_managed_orders(db):
    seed(db, method="Prepaid Wallet", charged=None)
    db.state.orders[ORDER]["deployment_id"] = DEPLOYMENT
    with pytest.raises(HTTPException) as exc:
        router_mod.internal_order_cancel(router_mod.InternalOrderCancelRequest(user_id=USER, order_id=ORDER))
    assert exc.value.status_code == 409
    assert exc.value.detail["code"] == "deployment_managed"
