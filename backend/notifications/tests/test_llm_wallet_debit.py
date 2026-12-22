"""Tests for internal LLM wallet debit endpoints, refunds, and transaction history classification."""

import hashlib
import hmac
import re
import time
from decimal import Decimal
from types import SimpleNamespace

import psycopg2
import pytest
from fastapi import HTTPException

from backend.notifications import auth as wallet_auth
from backend.notifications import router as wallet_router_mod
from backend.notifications import service
from backend.notifications.service import NotificationService


ALLOWED_DB_TX_TYPES = {"top_up", "usage_charge", "refund", "adjustment"}


def _parse_insert(sql: str, params):
    """Parse an INSERT INTO tbl (cols) VALUES (...) statement into a dict."""
    m = re.match(r"INSERT INTO\s+(\w+)\s*\(([^)]+)\)\s*VALUES\s*\(([^)]+)\)", sql.rstrip(";"))
    if not m:
        return None, None
    table = m.group(1)
    cols = [c.strip() for c in m.group(2).split(",")]
    # Split VALUES tokens outside quotes cleanly (literals here are single tokens without commas)
    raw_vals = [v.strip() for v in m.group(3).split(",")]
    row = {}
    p_idx = 0
    for col, raw in zip(cols, raw_vals):
        if raw == "%s":
            row[col] = params[p_idx]
            p_idx += 1
        elif raw.startswith("'") and raw.endswith("'"):
            row[col] = raw[1:-1]
        else:
            row[col] = raw
    return table, row


class FakeLlmWalletDB:
    def __init__(self, balance=Decimal("150.00")):
        self.balance = balance
        self.currency = "INR"
        self.alert = "NORMAL"
        self.outbox_keys = {}
        self.transactions = []
        self.transaction_rows = {}
        self.notifications = []


class FakeCursor:
    def __init__(self, conn):
        self.conn = conn
        self.connection = conn
        self.db = conn.db
        self._row = None
        self._rows = []

    def execute(self, sql, params=None):
        s = " ".join(sql.split())
        self._row = None
        self._rows = []
        if "FROM information_schema.columns" in s:
            self._rows = [
                {"column_name": "id", "data_type": "text"},
                {"column_name": "direction", "data_type": "text"},
                {"column_name": "transaction_type", "data_type": "text"},
                {"column_name": "source", "data_type": "character varying"},
                {"column_name": "transaction_reference", "data_type": "text"},
                {"column_name": "order_id", "data_type": "uuid"},
            ]
        elif s.startswith("SELECT id, status FROM notification_outbox"):
            key = params[0]
            if key in self.db.outbox_keys:
                self._row = {"id": self.db.outbox_keys[key], "status": "PROCESSED"}
        elif s.startswith("INSERT INTO notification_outbox"):
            evt_id, _, _, _, key, _ = params
            if key in self.db.outbox_keys:
                raise psycopg2.IntegrityError("duplicate key")
            self.db.outbox_keys[key] = evt_id
            self._row = {"id": evt_id}
        elif s.startswith("SELECT balance, low_balance_alert_level FROM wallets"):
            if self.db.balance is not None:
                self._row = {"balance": self.db.balance, "low_balance_alert_level": self.db.alert}
        elif s.startswith("SELECT balance, currency FROM wallets"):
            if self.db.balance is not None:
                self._row = {"balance": self.db.balance, "currency": self.db.currency}
        elif s.startswith("SELECT balance, currency, low_balance_alert_level, updated_at FROM wallets"):
            if self.db.balance is not None:
                self._row = {
                    "balance": self.db.balance,
                    "currency": self.db.currency,
                    "low_balance_alert_level": self.db.alert,
                    "updated_at": "2026-12-12T00:00:00Z",
                }
        elif s.startswith("UPDATE wallets SET balance = %s, low_balance_alert_level = %s"):
            self.db.balance, self.db.alert = params[0], params[1]
        elif s.startswith("UPDATE wallets SET balance = %s, updated_at = %s"):
            self.db.balance = params[0]
        elif s.startswith("SELECT id, user_id, amount, currency, transaction_type, direction, refunded_amount FROM wallet_transactions"):
            tx_id, uid = params
            tx = self.db.transaction_rows.get(tx_id)
            if tx and tx["user_id"] == uid:
                self._row = dict(tx)
        elif s.startswith("UPDATE wallet_transactions SET refunded_amount = %s"):
            amt, upd, tx_id = params
            self.db.transaction_rows[tx_id]["refunded_amount"] = amt
            self.db.transaction_rows[tx_id]["updated_at"] = upd
        elif s.startswith("SELECT ") and "FROM wallet_transactions WHERE user_id = %s ORDER BY created_at DESC" in s:
            uid, limit, offset = params
            rows = [dict(r) for r in self.db.transaction_rows.values() if r["user_id"] == uid]
            rows.sort(key=lambda r: r.get("created_at") or "", reverse=True)
            self._rows = rows[offset : offset + limit]
        elif s.startswith("INSERT INTO wallet_transactions"):
            _, row = _parse_insert(s, params)
            if row:
                if row.get("transaction_type") not in ALLOWED_DB_TX_TYPES:
                    raise psycopg2.IntegrityError("violates check constraint wallet_transactions_transaction_type_check")
                tx_ref = row.get("transaction_reference")
                if tx_ref and any(existing.get("transaction_reference") == tx_ref for existing in self.db.transaction_rows.values()):
                    raise psycopg2.IntegrityError("duplicate key value violates unique constraint wallet_transactions_transaction_reference_key")
                row.setdefault("refunded_amount", Decimal("0.00"))
                self.db.transaction_rows[row["id"]] = row
            self.db.transactions.append(params)
        elif s.startswith("INSERT INTO notifications"):
            self.db.notifications.append(params)

    def fetchone(self):
        return self._row

    def fetchall(self):
        return self._rows


class FakeConn:
    def __init__(self, db, autocommit=False):
        self.db = db
        self.autocommit = autocommit

    def cursor(self, *args, **kwargs):
        return FakeCursor(self)

    def commit(self):
        pass

    def rollback(self):
        pass


@pytest.fixture
def fake_wallet_db(monkeypatch):
    db = FakeLlmWalletDB()
    service.clear_schema_cache()

    class FakeDBConnection:
        def __init__(self, autocommit=True):
            self.autocommit = autocommit

        def __enter__(self):
            return FakeConn(db, self.autocommit)

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(service, "DBConnection", FakeDBConnection)
    monkeypatch.setattr(service.NotificationService, "_notify_owner", classmethod(lambda cls, cur, **kw: db.notifications.append(kw)))
    yield db
    service.clear_schema_cache()


def _internal_headers(secret: str) -> dict:
    ts = str(int(time.time()))
    sig = hmac.new(secret.encode("utf-8"), f"{ts}:inferxe-internal-notifications".encode("utf-8"), hashlib.sha256).hexdigest()
    return {"X-Internal-Timestamp": ts, "X-Internal-Signature": sig}


def test_llm_usage_debit_skips_spam_notif_but_triggers_threshold_alert(fake_wallet_db):
    res = NotificationService.process_wallet_debit(
        user_id="u1",
        amount=60.0,
        description="LLM inference · groq/openai/gpt-oss-20b",
        idempotency_key="llm_debit:req-1",
        transaction_type="usage_charge",
        source="llm_inference",
        transaction_reference="llm_debit:req-1",
        allow_partial_clamp=True,
        emit_debit_notification=False,
    )
    assert res["status"] == "success"
    assert res["transaction_type"] == "usage_charge"
    assert res["source"] == "llm_inference"
    assert res["transaction_reference"] == "llm_debit:req-1"
    assert res["amount"] == pytest.approx(60.0)
    assert res["remaining_balance"] == pytest.approx(90.0)
    assert res["low_balance_alert"] is True
    # Only the threshold alert (no routine WALLET_DEBIT spam)
    assert len(fake_wallet_db.notifications) == 1
    assert fake_wallet_db.notifications[0]["notification_type"] == "LOW_WALLET_BALANCE"
    # Transaction recorded with valid usage_charge type and LLM source/reference metadata
    tx = fake_wallet_db.transaction_rows[res["transaction_id"]]
    assert tx["transaction_type"] == "usage_charge"
    assert tx["direction"] == "debit"
    assert tx["source"] == "llm_inference"
    assert tx["transaction_reference"] == "llm_debit:req-1"

    # Duplicate request_id is skipped idempotently
    dup = NotificationService.process_wallet_debit(
        user_id="u1",
        amount=60.0,
        description="LLM inference · groq/openai/gpt-oss-20b",
        idempotency_key="llm_debit:req-1",
        transaction_type="usage_charge",
        source="llm_inference",
        transaction_reference="llm_debit:req-1",
        allow_partial_clamp=True,
        emit_debit_notification=False,
    )
    assert dup["status"] == "skipped"
    assert fake_wallet_db.balance == Decimal("90.00")


def test_llm_usage_debit_clamps_to_remaining_balance(fake_wallet_db):
    fake_wallet_db.balance = Decimal("0.05")
    res = NotificationService.process_wallet_debit(
        user_id="u1",
        amount=0.12,
        description="LLM inference · gemini/gemini-3.5-flash",
        idempotency_key="llm_debit:req-clamp",
        transaction_type="usage_charge",
        source="llm_inference",
        transaction_reference="llm_debit:req-clamp",
        allow_partial_clamp=True,
        emit_debit_notification=False,
    )
    assert res["amount"] == pytest.approx(0.05)
    assert res["remaining_balance"] == pytest.approx(0.0)
    assert fake_wallet_db.alert == "EXHAUSTED"


@pytest.mark.parametrize("bad_type", ["llm_usage", "gpu_usage", "top_up", "refund", "", "bogus"])
def test_invalid_debit_transaction_type_rejected(fake_wallet_db, bad_type):
    with pytest.raises(ValueError, match="Unsupported debit transaction_type"):
        NotificationService.process_wallet_debit(
            user_id="u1",
            amount=10.0,
            description="Bad debit type",
            idempotency_key=f"bad-{bad_type}",
            transaction_type=bad_type,
        )
    assert fake_wallet_db.balance == Decimal("150.00")
    assert fake_wallet_db.transactions == []
    assert fake_wallet_db.outbox_keys == {}


def test_internal_wallet_routes_require_hmac_and_debit(fake_wallet_db, monkeypatch):
    monkeypatch.setenv("NOTIFICATIONS_INTERNAL_SECRET", "test-internal-secret-32-chars-minimum")

    # Missing HMAC signature is rejected with 401
    bad_req = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"), headers={})
    with pytest.raises(HTTPException) as unauth:
        wallet_auth.require_internal_service(bad_req)
    assert unauth.value.status_code == 401

    # Valid HMAC signature passes and internal wallet endpoints return balance and debit
    headers = _internal_headers("test-internal-secret-32-chars-minimum")
    good_req = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"), headers={k.lower(): v for k, v in headers.items()})
    wallet_auth.require_internal_service(good_req)

    bal = wallet_router_mod.internal_get_wallet_balance("u1")
    assert bal["balance"] == pytest.approx(150.0)

    req_payload = wallet_router_mod.InternalLlmWalletDebitRequest(
        user_id="u1",
        amount=1.25,
        model="groq/openai/gpt-oss-20b",
        provider="groq",
        request_id="req-http-1",
        input_tokens=1200,
        output_tokens=800,
    )
    debit = wallet_router_mod.internal_llm_wallet_debit(req_payload)
    assert debit["status"] == "success"
    assert debit["transaction_type"] == "usage_charge"
    assert debit["source"] == "llm_inference"
    assert debit["transaction_reference"] == "llm_debit:req-http-1"
    assert debit["remaining_balance"] == pytest.approx(148.75)

    tx = fake_wallet_db.transaction_rows[debit["transaction_id"]]
    assert tx["transaction_type"] == "usage_charge"
    assert tx["source"] == "llm_inference"
    assert tx["transaction_reference"] == "llm_debit:req-http-1"

    # Replaying the exact same internal debit request_id is idempotently skipped
    dup = wallet_router_mod.internal_llm_wallet_debit(req_payload)
    assert dup["status"] == "skipped"
    assert fake_wallet_db.balance == Decimal("148.75")


def test_llm_usage_debit_is_refundable_and_prevents_duplicate_or_over_refund(fake_wallet_db):
    debit = wallet_router_mod.internal_llm_wallet_debit(
        wallet_router_mod.InternalLlmWalletDebitRequest(
            user_id="u1",
            amount=25.0,
            model="openrouter/meta-llama/llama-3.3-70b-instruct",
            provider="openrouter",
            request_id="req-refund-1",
            input_tokens=5000,
            output_tokens=2000,
        )
    )
    assert fake_wallet_db.balance == Decimal("125.00")

    # Partial refund succeeds through process_wallet_refund
    rf1 = NotificationService.process_wallet_refund(
        user_id="u1",
        original_transaction_id=debit["transaction_id"],
        amount=Decimal("10.00"),
        idempotency_key="rf-llm-1",
        description="LLM timeout refund",
    )
    assert rf1["status"] == "success"
    assert rf1["new_balance"] == pytest.approx(135.00)
    assert fake_wallet_db.balance == Decimal("135.00")
    assert fake_wallet_db.transaction_rows[debit["transaction_id"]]["refunded_amount"] == Decimal("10.00")

    # Duplicate refund with same idempotency_key is skipped cleanly
    rf1_dup = NotificationService.process_wallet_refund(
        user_id="u1",
        original_transaction_id=debit["transaction_id"],
        amount=Decimal("10.00"),
        idempotency_key="rf-llm-1",
        description="LLM timeout refund",
    )
    assert rf1_dup["status"] == "skipped"
    assert fake_wallet_db.balance == Decimal("135.00")

    # Over-refund exceeding remaining refundable (25 - 10 = 15) is rejected
    with pytest.raises(ValueError, match="exceeds remaining refundable amount"):
        NotificationService.process_wallet_refund(
            user_id="u1",
            original_transaction_id=debit["transaction_id"],
            amount=Decimal("16.00"),
            idempotency_key="rf-llm-over",
        )
    assert fake_wallet_db.balance == Decimal("135.00")

    # Remaining exact refundable amount (15.00) succeeds
    rf2 = NotificationService.process_wallet_refund(
        user_id="u1",
        original_transaction_id=debit["transaction_id"],
        amount=Decimal("15.00"),
        idempotency_key="rf-llm-2",
    )
    assert rf2["status"] == "success"
    assert rf2["new_balance"] == pytest.approx(150.00)
    assert fake_wallet_db.transaction_rows[debit["transaction_id"]]["refunded_amount"] == Decimal("25.00")


def test_gpu_debit_refund_unchanged_and_history_distinguishes_llm_vs_gpu(fake_wallet_db):
    # Existing GPU compute debit path (default source="customer", emits WALLET_DEBIT)
    gpu_debit = NotificationService.process_wallet_debit(
        user_id="u1",
        amount=40.0,
        description="GPU compute usage · H100",
        idempotency_key="gpu-debit-1",
    )
    assert gpu_debit["status"] == "success"
    assert gpu_debit["transaction_type"] == "usage_charge"
    assert gpu_debit["source"] == "customer"
    assert fake_wallet_db.notifications[-1]["notification_type"] == "WALLET_DEBIT"

    # LLM debit path uses usage_charge + source="llm_inference" + transaction_reference
    llm_debit = wallet_router_mod.internal_llm_wallet_debit(
        wallet_router_mod.InternalLlmWalletDebitRequest(
            user_id="u1",
            amount=10.0,
            model="groq/openai/gpt-oss-20b",
            provider="groq",
            request_id="req-hist-1",
            input_tokens=100,
            output_tokens=50,
        )
    )
    fake_wallet_db.transaction_rows[gpu_debit["transaction_id"]]["created_at"] = "2026-12-14T10:00:00Z"
    fake_wallet_db.transaction_rows[llm_debit["transaction_id"]]["created_at"] = "2026-12-14T10:05:00Z"

    # GPU debit still refunds identically
    gpu_refund = NotificationService.process_wallet_refund(
        user_id="u1",
        original_transaction_id=gpu_debit["transaction_id"],
        amount=Decimal("40.00"),
        idempotency_key="rf-gpu-1",
        description="GPU node terminated early",
    )
    assert gpu_refund["status"] == "success"
    assert gpu_refund["new_balance"] == pytest.approx(140.00)
    fake_wallet_db.transaction_rows[gpu_refund["transaction_id"]]["created_at"] = "2026-12-14T10:06:00Z"

    history = NotificationService.fetch_wallet_transaction_history(user_id="u1", limit=10, offset=0)
    by_id = {tx["id"]: tx for tx in history["transactions"]}

    assert by_id[llm_debit["transaction_id"]]["type"] == "usage_charge"
    assert by_id[llm_debit["transaction_id"]]["source"] == "llm_inference"
    assert by_id[llm_debit["transaction_id"]]["transaction_reference"] == "llm_debit:req-hist-1"
    assert by_id[llm_debit["transaction_id"]]["usage_category"] == "llm_inference"

    assert by_id[gpu_debit["transaction_id"]]["type"] == "usage_charge"
    assert by_id[gpu_debit["transaction_id"]]["source"] == "customer"
    assert "transaction_reference" not in by_id[gpu_debit["transaction_id"]]
    assert by_id[gpu_debit["transaction_id"]]["usage_category"] == "gpu_compute"

    assert by_id[gpu_refund["transaction_id"]]["type"] == "refund"
    assert "usage_category" not in by_id[gpu_refund["transaction_id"]]


def test_reservation_endpoints_fail_closed_with_503_when_migrations_absent(fake_wallet_db, monkeypatch):
    # FakeLlmWalletDB does not install 032/036 SQL functions, so both reserve/release and settle must fail closed (503).
    with pytest.raises(HTTPException) as res_err:
        wallet_router_mod.internal_wallet_reserve(
            wallet_router_mod.InternalWalletReserveRequest(
                user_id="u1", reference="ref-no-032", amount=1.00
            )
        )
    assert res_err.value.status_code == 503

    with pytest.raises(HTTPException) as set_err:
        wallet_router_mod.internal_wallet_settle(
            wallet_router_mod.InternalWalletSettleRequest(
                user_id="u1",
                reservation_id="11111111-1111-1111-1111-111111111111",
                request_key="rk-no-036",
                actual_cost_inr=0.004,
            )
        )
    assert set_err.value.status_code == 503

    # Even if 036 env flag is explicitly turned off, settlement refuses (503) regardless of DB state
    monkeypatch.setenv("WALLET_RESERVATION_SETTLEMENT_ENABLED", "false")
    with pytest.raises(HTTPException) as disabled_err:
        wallet_router_mod.internal_wallet_settle(
            wallet_router_mod.InternalWalletSettleRequest(
                user_id="u1",
                reservation_id="11111111-1111-1111-1111-111111111111",
                request_key="rk-disabled",
                actual_cost_inr=0.004,
            )
        )
    assert disabled_err.value.status_code == 503


def test_reservation_endpoints_validate_inputs_and_map_errors(fake_wallet_db, monkeypatch):
    # Sub-paisa reserve amounts and NaN costs are rejected with 400
    monkeypatch.setattr(service, "_has_reservation_functions", lambda cur: True)
    with pytest.raises(HTTPException) as sub_err:
        wallet_router_mod.internal_wallet_reserve(
            wallet_router_mod.InternalWalletReserveRequest(
                user_id="u1", reference="ref-sub", amount=0.004
            )
        )
    assert sub_err.value.status_code == 400

    with pytest.raises(HTTPException) as inf_err:
        wallet_router_mod.internal_wallet_settle(
            wallet_router_mod.InternalWalletSettleRequest(
                user_id="u1",
                reservation_id="11111111-1111-1111-1111-111111111111",
                request_key="rk-inf",
                actual_cost_inr=float("inf"),
            )
        )
    assert inf_err.value.status_code == 400

    with pytest.raises(ValueError, match="Settlement cost must be zero or greater"):
        NotificationService.settle_llm_reservation(
            user_id="u1",
            reservation_id="11111111-1111-1111-1111-111111111111",
            request_key="rk-nan",
            actual_cost_inr=float("nan"),
        )

    with pytest.raises(HTTPException) as bad_uuid:
        wallet_router_mod.internal_wallet_release(
            wallet_router_mod.InternalWalletReleaseRequest(
                user_id="u1", reservation_id="not-a-uuid", reason="cancel"
            )
        )
    assert bad_uuid.value.status_code == 400


ORDER_ID = "6f9619ff-8b86-4d01-b42d-00cf4fc964ff"


def _order_debit_lookup(monkeypatch, db):
    """The router's own DBConnection (duplicate lookup) reads the same fake ledger."""
    class Cur:
        def execute(self, sql, params):
            key, uid = params
            self._row = next(((r["id"],) for r in db.transaction_rows.values()
                              if r.get("idempotency_key") == key and r["user_id"] == uid), None)

        def fetchone(self):
            return self._row

    class Conn:
        def __enter__(self):
            return SimpleNamespace(cursor=lambda *a, **k: Cur())

        def __exit__(self, *exc):
            return False

    monkeypatch.setattr(wallet_router_mod, "DBConnection", lambda *a, **k: Conn())


def test_order_debit_charges_once_and_links_the_order(fake_wallet_db, monkeypatch):
    _order_debit_lookup(monkeypatch, fake_wallet_db)
    req = wallet_router_mod.InternalOrderWalletDebitRequest(user_id="u1", order_id=ORDER_ID, amount=100.0, description="GPU reservation ORD-1")
    res = wallet_router_mod.internal_order_wallet_debit(req)
    assert res["status"] == "success"
    tx = fake_wallet_db.transaction_rows[res["transaction_id"]]
    assert (tx["transaction_type"], tx["direction"], tx["source"]) == ("usage_charge", "debit", "order")
    assert tx["transaction_reference"] == f"order:{ORDER_ID}"
    assert tx["order_id"] == ORDER_ID
    assert tx["idempotency_key"] == f"order:{ORDER_ID}:charge"
    assert fake_wallet_db.balance == Decimal("50.00")
    # a retry of the same order is not charged again and reports the original charge
    again = wallet_router_mod.internal_order_wallet_debit(req)
    assert again == {"status": "success", "transaction_id": res["transaction_id"], "duplicate": True}
    assert fake_wallet_db.balance == Decimal("50.00")
    assert len(fake_wallet_db.transaction_rows) == 1


def test_order_debit_refuses_more_than_the_balance_with_402(fake_wallet_db, monkeypatch):
    _order_debit_lookup(monkeypatch, fake_wallet_db)
    req = wallet_router_mod.InternalOrderWalletDebitRequest(user_id="u1", order_id=ORDER_ID, amount=150.01)
    with pytest.raises(HTTPException) as exc:
        wallet_router_mod.internal_order_wallet_debit(req)
    assert exc.value.status_code == 402
    assert fake_wallet_db.balance == Decimal("150.00")
    assert fake_wallet_db.transaction_rows == {}


def test_order_debit_validates_the_order_id_and_amount():
    for bad in ({"order_id": "not-a-uuid", "amount": 1}, {"order_id": ORDER_ID, "amount": 0}, {"order_id": ORDER_ID, "amount": -5}):
        with pytest.raises(Exception):
            wallet_router_mod.InternalOrderWalletDebitRequest(user_id="u1", **bad)
