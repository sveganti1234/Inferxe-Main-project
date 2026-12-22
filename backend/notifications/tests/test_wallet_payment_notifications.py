"""
Comprehensive tests for Wallet & Payment Lifecycle Notifications (backend).
Covers:
- Successful Paytm payment initiation + verified settlement + wallet credit notifications
- Declined payment, failed payment, verification failure (invalid checksum & mismatch), pending payment
- Duplicate callback & duplicate credit prevention
- Refund initiated, refund success (reflected in wallet balance), refund failed
- Admin wallet credit notification
- Wallet debit, low balance (warning/critical), balance exhausted, wallet transaction failure
- Customer notification isolation
"""

import json
import unittest
import urllib.parse
import uuid
from decimal import Decimal
from unittest import mock

import psycopg2
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.notifications import main as notif_main
from backend.notifications import payments, service
from backend.notifications.auth import AuthenticatedUser, get_current_user, require_admin_user
from backend.notifications.service import NotificationService


CONFIG = payments.PaytmConfig(
    mid="TESTMID0001",
    merchant_key="TestMerchantKey1",
    website="WEBSTAGING",
    callback_url="https://example.test/api/wallet/payments/paytm/callback",
    host=payments.PAYTM_HOSTS["staging"],
    max_amount=Decimal("100000"),
)


class InMemoryLedgerDB:
    """Thread-safe in-memory PostgreSQL double supporting profiles, wallets, wallet_transactions,
    notifications, notification_outbox, audit_logs, and payment_orders."""

    def __init__(self):
        self.profiles = {
            "cust-a": {"user_id": "cust-a", "role": "customer", "status": "active"},
            "cust-b": {"user_id": "cust-b", "role": "customer", "status": "active"},
        }
        self.wallets = {}
        self.wallet_transactions = {}
        self.notifications = []
        self.outbox = {}
        self.audit_logs = []
        self.payment_orders = {}


class InMemoryCursor:
    def __init__(self, conn):
        self.conn = conn
        self.connection = conn
        self.db = conn.db
        self._rows = []
        self._idx = 0

    def execute(self, sql, params=None):
        s = " ".join(str(sql).split())
        self._rows = []
        self._idx = 0
        params = params or ()

        if s.startswith("SAVEPOINT ") or s.startswith("RELEASE SAVEPOINT ") or s.startswith("ROLLBACK TO SAVEPOINT "):
            return

        if s.startswith("SELECT to_regclass('public.payment_orders')"):
            self._rows = [{"exists": True}] if hasattr(self.db, "payment_orders_exists") and self.db.payment_orders_exists else [{"exists": True}]
            if not getattr(self.db, "payment_orders_exists", True):
                self._rows = [{"exists": False}]
            return

        if s.startswith("SELECT role FROM profiles WHERE user_id = %s"):
            row = self.db.profiles.get(params[0])
            self._rows = [{"role": row["role"]}] if row else []
            return

        if s.startswith("SELECT user_id, status FROM profiles WHERE user_id = %s"):
            row = self.db.profiles.get(params[0])
            self._rows = [{"user_id": row["user_id"], "status": row["status"]}] if row else []
            return

        if s.startswith("SELECT user_id FROM profiles WHERE user_id = %s"):
            row = self.db.profiles.get(params[0])
            self._rows = [{"user_id": row["user_id"]}] if row else []
            return

        if s.startswith("SELECT id, status FROM notification_outbox WHERE idempotency_key = %s"):
            key = params[0]
            if key in self.db.outbox:
                self._rows = [{"id": self.db.outbox[key]["id"], "status": self.db.outbox[key]["status"]}]
            return

        if s.startswith("INSERT INTO notification_outbox"):
            evt_id, evt_type, uid, payload, key, ts = params
            if key and key in self.db.outbox:
                raise psycopg2.IntegrityError("duplicate idempotency_key")
            rec = {"id": evt_id, "event_type": evt_type, "user_id": uid, "payload": payload, "idempotency_key": key, "status": "PROCESSED"}
            if key:
                self.db.outbox[key] = rec
            else:
                self.db.outbox[evt_id] = rec
            self._rows = [{"id": evt_id}]
            return

        if s.startswith("SELECT balance, low_balance_alert_level FROM wallets WHERE user_id = %s"):
            w = self.db.wallets.get(params[0])
            if w:
                self._rows = [{"balance": w["balance"], "low_balance_alert_level": w["low_balance_alert_level"]}]
            return

        if s.startswith("SELECT balance, currency FROM wallets WHERE user_id = %s"):
            w = self.db.wallets.get(params[0])
            if w:
                self._rows = [{"balance": w["balance"], "currency": w["currency"]}]
            return

        if s.startswith("SELECT balance FROM wallets WHERE user_id = %s"):
            w = self.db.wallets.get(params[0])
            if w:
                self._rows = [{"balance": w["balance"]}]
            return

        if s.startswith("SELECT balance, currency, low_balance_alert_level, updated_at FROM wallets WHERE user_id = %s"):
            w = self.db.wallets.get(params[0])
            if w:
                self._rows = [dict(w)]
            return

        if s.startswith("INSERT INTO wallets "):
            uid, bal, upd = params
            self.db.wallets[uid] = {"user_id": uid, "balance": Decimal(str(bal)), "currency": "INR", "low_balance_alert_level": "NORMAL", "updated_at": upd}
            return

        if s.startswith("UPDATE wallets SET balance = %s, low_balance_alert_level = %s, updated_at = %s WHERE user_id = %s"):
            bal, lvl, upd, uid = params
            self.db.wallets[uid]["balance"] = Decimal(str(bal))
            self.db.wallets[uid]["low_balance_alert_level"] = lvl
            self.db.wallets[uid]["updated_at"] = upd
            return

        if s.startswith("UPDATE wallets SET balance = %s, updated_at = %s WHERE user_id = %s"):
            bal, upd, uid = params
            self.db.wallets[uid]["balance"] = Decimal(str(bal))
            self.db.wallets[uid]["updated_at"] = upd
            return

        if s.startswith("SELECT id, user_id, amount, currency, transaction_type, direction, refunded_amount FROM wallet_transactions"):
            tx_id, uid = params
            tx = self.db.wallet_transactions.get(tx_id)
            if tx and tx["user_id"] == uid:
                self._rows = [dict(tx)]
            return

        if s.startswith("UPDATE wallet_transactions SET refunded_amount = %s, updated_at = %s WHERE id = %s"):
            amt, upd, tx_id = params
            self.db.wallet_transactions[tx_id]["refunded_amount"] = Decimal(str(amt))
            self.db.wallet_transactions[tx_id]["updated_at"] = upd
            return

        if s.startswith("INSERT INTO wallet_transactions"):
            if "VALUES (%s, %s, 'top_up', 'credit'" in s:
                tx_id, uid, amt, bal_after, idem, desc, c_at, u_at = params
                tx_type, direction, status_val, parent_id = "top_up", "credit", "completed", None
            elif "VALUES (%s, %s, 'usage_charge', 'debit'" in s:
                tx_id, uid, amt, bal_after, idem, desc, c_at, u_at = params
                tx_type, direction, status_val, parent_id = "usage_charge", "debit", "completed", None
            elif "VALUES (%s, %s, 'refund', 'credit'" in s:
                tx_id, uid, amt, bal_after, _curr, idem, desc, c_at, u_at, _source, parent_id = params[:11]
                tx_type, direction, status_val = "refund", "credit", "completed"
            elif "parent_transaction_id) VALUES (%s, %s, %s, %s, %s, %s, 'INR', 'failed'" in s:
                tx_id, uid, tx_type, direction, amt, bal_after, idem, desc, c_at, u_at, parent_id = params
                status_val = "failed"
            else:
                tx_id, uid, tx_type, direction, amt, bal_after, idem, desc, c_at, u_at = params
                status_val, parent_id = "failed", None
            self.db.wallet_transactions[tx_id] = {
                "id": tx_id,
                "user_id": uid,
                "transaction_type": tx_type,
                "direction": direction,
                "amount": Decimal(str(amt)),
                "balance_after": Decimal(str(bal_after)),
                "currency": "INR",
                "status": status_val,
                "idempotency_key": idem,
                "description": desc,
                "refunded_amount": Decimal("0.00"),
                "parent_transaction_id": parent_id,
                "created_at": c_at,
                "updated_at": u_at,
            }
            return

        if "FROM wallet_transactions WHERE user_id = %s ORDER BY created_at DESC LIMIT %s" in s:
            uid, limit = params
            rows = [dict(t) for t in self.db.wallet_transactions.values() if t["user_id"] == uid]
            rows.sort(key=lambda r: r["created_at"], reverse=True)
            self._rows = rows[:limit]
            return

        if "FROM payment_orders WHERE user_id = %s ORDER BY created_at DESC LIMIT %s" in s:
            uid, limit = params
            rows = [dict(p) for p in self.db.payment_orders.values() if p["user_id"] == uid]
            self._rows = rows[:limit]
            return

        if s.startswith("INSERT INTO audit_logs"):
            self.db.audit_logs.append({"target_id": params[0], "details": json.loads(params[1])})
            return

        if s.startswith("INSERT INTO notifications "):
            nid, uid, title, message, ntype, meta, rel, c_at = params
            rec = {
                "id": nid,
                "user_id": uid,
                "title": title,
                "message": message,
                "detail": message,
                "notification_type": ntype,
                "is_read": False,
                "metadata": meta,
                "related_entity_id": rel,
                "created_at": c_at,
                "read_at": None,
            }
            self.db.notifications.append(rec)
            self._rows = [{"id": nid}]
            return

        if s.startswith("SELECT * FROM notifications WHERE id = %s"):
            nid = params[0]
            self._rows = [dict(n) for n in self.db.notifications if n["id"] == nid]
            return

        if s.startswith("SELECT COUNT(*) FROM notifications WHERE user_id = %s"):
            uid = params[0]
            count = sum(1 for n in self.db.notifications if n["user_id"] == uid and not n["is_read"])
            self._rows = [(count,)]
            return

        if "FROM notifications" in s and "WHERE user_id = %s" in s:
            uid = params[0]
            rows = [dict(n) for n in self.db.notifications if n["user_id"] == uid]
            rows.reverse()
            self._rows = rows
            return

    def fetchone(self):
        if self._idx < len(self._rows):
            row = self._rows[self._idx]
            self._idx += 1
            return row
        return None

    def fetchall(self):
        rest = self._rows[self._idx :]
        self._idx = len(self._rows)
        return rest


class InMemoryConn:
    def __init__(self, db, autocommit=True):
        self.db = db
        self.autocommit = autocommit

    def cursor(self, *args, **kwargs):
        return InMemoryCursor(self)

    def commit(self):
        pass

    def rollback(self):
        pass


class MemoryOrderStore(payments.PaymentOrderStore):
    def __init__(self, db: InMemoryLedgerDB):
        self.db = db

    def create(self, order_id, user_id, amount):
        self.db.payment_orders[order_id] = {
            "id": order_id,
            "user_id": user_id,
            "gateway": "paytm",
            "amount": amount,
            "currency": "INR",
            "status": "created",
            "gateway_txn_id": None,
            "result_code": None,
            "result_message": None,
            "credited_at": None,
            "created_at": "2026-12-11T10:00:00Z",
            "updated_at": "2026-12-11T10:00:00Z",
        }

    def get(self, order_id):
        row = self.db.payment_orders.get(order_id)
        return dict(row) if row else None

    def update(self, order_id, **fields):
        row = self.db.payment_orders.get(order_id)
        if row and row["status"] != "success":
            row.update(fields)

    def list_for_user(self, user_id, limit=25):
        rows = [dict(r) for r in self.db.payment_orders.values() if r["user_id"] == user_id]
        return {"orders": rows[:limit], "table_ready": True}

    def table_ready(self):
        return True


class FakePaytmGateway:
    def __init__(self):
        self.initiate_ok = True
        self.amount = "500.00"
        self.status_body = {
            "mid": CONFIG.mid,
            "resultInfo": {"resultStatus": "TXN_SUCCESS", "resultCode": "01", "resultMsg": "Txn Success"},
        }

    def __call__(self, url, payload):
        body = payload["body"]
        if "initiateTransaction" in url:
            if not self.initiate_ok:
                return {"body": {"resultInfo": {"resultStatus": "F", "resultCode": "1006"}}}
            return {"body": {"resultInfo": {"resultStatus": "S", "resultCode": "0000"}, "txnToken": "tok-abc"}}
        oid = body["orderId"]
        return {
            "body": {
                "mid": CONFIG.mid,
                "orderId": oid,
                "txnId": f"PTM-{oid}",
                "txnAmount": self.amount,
                **self.status_body,
            }
        }


class WalletAndPaymentNotificationTests(unittest.TestCase):
    def setUp(self):
        self.db = InMemoryLedgerDB()
        self.store = MemoryOrderStore(self.db)
        self.gateway = FakePaytmGateway()
        self.current_user = AuthenticatedUser("cust-a", "a@example.test", ["customer"], {})

        class FakeDBConnFactory:
            db_ref = self.db

            def __init__(self, autocommit=True, timeout=None):
                self.autocommit = autocommit

            def __enter__(self):
                return InMemoryConn(self.db_ref, self.autocommit)

            def __exit__(self, *exc):
                return False

        self.patches = [
            mock.patch.object(service, "DBConnection", FakeDBConnFactory),
            mock.patch.object(
                service,
                "_get_table_columns",
                return_value={
                    "id": "uuid",
                    "direction": "text",
                    "transaction_type": "text",
                    "parent_transaction_id": "uuid",
                    "metadata": "text",
                    "related_entity_id": "text",
                    "created_at": "text",
                    "message": "text",
                },
            ),
            mock.patch.object(payments, "load_paytm_config", return_value=CONFIG),
            mock.patch.object(payments, "_http_post", side_effect=self.gateway),
        ]
        for p in self.patches:
            p.start()

        notif_main.app.dependency_overrides[get_current_user] = lambda: self.current_user
        notif_main.app.dependency_overrides[require_admin_user] = lambda: AuthenticatedUser("adm-1", "adm@example.test", ["admin"], {})
        notif_main.app.dependency_overrides[payments.get_paytm_client] = lambda: payments.PaytmClient(CONFIG, transport=self.gateway)
        notif_main.app.dependency_overrides[payments.get_order_store] = lambda: self.store
        self.client = TestClient(notif_main.app)

    def tearDown(self):
        notif_main.app.dependency_overrides.clear()
        for p in reversed(self.patches):
            p.stop()

    def _notifs_for(self, uid):
        return [n for n in self.db.notifications if n["user_id"] == uid]

    def _callback(self, order_id, key=CONFIG.merchant_key, amount="500.00"):
        form = {"ORDERID": order_id, "MID": CONFIG.mid, "TXNAMOUNT": amount, "STATUS": "TXN_SUCCESS"}
        form["CHECKSUMHASH"] = payments.generate_signature(form, key)
        return self.client.post(
            "/api/wallet/payments/paytm/callback",
            content=urllib.parse.urlencode(form),
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )

    def test_01_payment_initiated_verified_success_and_duplicate_callback_idempotency(self):
        r = self.client.post("/api/wallet/payments/paytm/orders", json={"amount": "500.00"})
        self.assertEqual(r.status_code, 201)
        oid = r.json()["order_id"]

        notifs = self._notifs_for("cust-a")
        self.assertEqual([n["notification_type"] for n in notifs], ["PAYMENT_INITIATED"])
        self.assertEqual(self.db.wallets, {})

        # Verified callback credits wallet ONCE and creates WALLET_RECHARGE_SUCCESS + PAYMENT_SUCCESS
        self.assertEqual(self._callback(oid).status_code, 200)
        self.assertEqual(self._callback(oid).status_code, 200)
        self.assertEqual(self._callback(oid).status_code, 200)

        self.assertEqual(self.db.wallets["cust-a"]["balance"], Decimal("500.00"))
        types = [n["notification_type"] for n in self._notifs_for("cust-a")]
        self.assertEqual(types, ["PAYMENT_INITIATED", "WALLET_RECHARGE_SUCCESS", "PAYMENT_SUCCESS"])
        success_notif = next(n for n in self._notifs_for("cust-a") if n["notification_type"] == "PAYMENT_SUCCESS")
        self.assertIn(oid, success_notif["message"])
        self.assertIn(f"PTM-{oid}", success_notif["message"])
        self.assertEqual(self._notifs_for("cust-b"), [])

    def test_02_declined_failed_pending_and_verification_failed_never_credit_wallet(self):
        # A. Declined payment
        oid_dec = self.client.post("/api/wallet/payments/paytm/orders", json={"amount": "500.00"}).json()["order_id"]
        self.gateway.status_body = {"resultInfo": {"resultStatus": "TXN_FAILURE", "resultCode": "227", "resultMsg": "Bank declined card"}}
        self.assertEqual(self._callback(oid_dec).status_code, 200)
        self.assertEqual(self.db.wallets, {})
        self.assertIn("PAYMENT_DECLINED", [n["notification_type"] for n in self._notifs_for("cust-a")])

        # B. Failed payment (non-decline gateway error + initiation failure)
        oid_fail = self.client.post("/api/wallet/payments/paytm/orders", json={"amount": "500.00"}).json()["order_id"]
        self.gateway.status_body = {"resultInfo": {"resultStatus": "TXN_FAILURE", "resultCode": "500", "resultMsg": "Gateway internal failure"}}
        self.assertEqual(self._callback(oid_fail).status_code, 200)
        self.assertIn("PAYMENT_FAILED", [n["notification_type"] for n in self._notifs_for("cust-a")])

        self.gateway.initiate_ok = False
        r_init_fail = self.client.post("/api/wallet/payments/paytm/orders", json={"amount": "150.00"})
        self.assertEqual(r_init_fail.status_code, 502)
        self.gateway.initiate_ok = True

        # C. Pending payment (polled twice -> only one PAYMENT_PENDING notification, no credit)
        oid_pend = self.client.post("/api/wallet/payments/paytm/orders", json={"amount": "500.00"}).json()["order_id"]
        self.gateway.status_body = {"resultInfo": {"resultStatus": "PENDING", "resultCode": "402", "resultMsg": "Pending confirmation"}}
        self._callback(oid_pend)
        self.client.get(f"/api/wallet/payments/orders/{oid_pend}")
        self.assertEqual(sum(1 for n in self._notifs_for("cust-a") if n["notification_type"] == "PAYMENT_PENDING"), 1)
        self.assertEqual(self.db.wallets, {})

        # D. Forged checksum & amount mismatch -> PAYMENT_VERIFICATION_FAILED, zero wallet credit
        oid_ver = self.client.post("/api/wallet/payments/paytm/orders", json={"amount": "500.00"}).json()["order_id"]
        self.assertEqual(self._callback(oid_ver, key="WrongMerchantKey").status_code, 400)
        self.gateway.amount = "1.00"
        self.gateway.status_body = {"resultInfo": {"resultStatus": "TXN_SUCCESS", "resultCode": "01", "resultMsg": "Txn Success"}}
        self.assertEqual(self._callback(oid_ver).status_code, 200)
        ver_notifs = [n for n in self._notifs_for("cust-a") if n["notification_type"] == "PAYMENT_VERIFICATION_FAILED"]
        self.assertEqual(len(ver_notifs), 2)
        self.assertEqual(self.db.wallets, {})

    def test_03_admin_credit_low_balance_exhausted_and_wallet_failure_notifications(self):
        # Admin credit generates WALLET_ADMIN_CREDIT for cust-a only
        self.current_user = AuthenticatedUser("adm-1", "adm@example.test", ["admin"], {})
        r_adm = self.client.post(
            "/api/wallet/transactions",
            json={"amount": 150.0, "target_user_id": "cust-a", "reason": "Manual bank transfer verified", "idempotency_key": "adm-1"},
        )
        self.assertEqual(r_adm.status_code, 200)
        # Duplicate admin credit with same idempotency_key is ignored
        r_adm_dup = self.client.post(
            "/api/wallet/transactions",
            json={"amount": 150.0, "target_user_id": "cust-a", "reason": "Manual bank transfer verified", "idempotency_key": "adm-1"},
        )
        self.assertEqual(r_adm_dup.json()["status"], "skipped")
        self.assertEqual(self.db.wallets["cust-a"]["balance"], Decimal("150.00"))
        self.assertEqual([n["notification_type"] for n in self._notifs_for("cust-a")], ["WALLET_ADMIN_CREDIT"])

        # Debit 70 -> balance 80 (<=100 WARNING)
        self.current_user = AuthenticatedUser("cust-a", "a@example.test", ["customer"], {})
        self.client.post("/api/wallet/transactions", json={"amount": -70.0, "description": "GPU usage 1", "idempotency_key": "deb-1"})
        # Debit 60 -> balance 20 (<=25 CRITICAL)
        self.client.post("/api/wallet/transactions", json={"amount": -60.0, "description": "GPU usage 2", "idempotency_key": "deb-2"})
        # Debit 20 -> balance 0 (EXHAUSTED)
        self.client.post("/api/wallet/transactions", json={"amount": -20.0, "description": "GPU usage 3", "idempotency_key": "deb-3"})

        types = [n["notification_type"] for n in self._notifs_for("cust-a")]
        self.assertIn("WALLET_DEBIT", types)
        self.assertIn("LOW_WALLET_BALANCE", types)
        self.assertIn("WALLET_EXHAUSTED", types)
        self.assertEqual(self.db.wallets["cust-a"]["balance"], Decimal("0.00"))

        # Explicit failed wallet transaction records failed row & notification without changing balance
        r_fail = self.client.post(
            "/api/wallet/transactions",
            json={"amount": -50.0, "status": "failed", "reason": "Insufficient balance for H100", "idempotency_key": "fail-1"},
        )
        self.assertEqual(r_fail.status_code, 200)
        self.assertEqual(r_fail.json()["status"], "failed")
        self.assertEqual(self.db.wallets["cust-a"]["balance"], Decimal("0.00"))
        self.assertIn("WALLET_TRANSACTION_FAILED", [n["notification_type"] for n in self._notifs_for("cust-a")])
        self.assertEqual(self._notifs_for("cust-b"), [])

    def test_04_refund_initiated_success_failed_and_admin_overview(self):
        NotificationService.process_wallet_recharge("cust-a", 500.0, idempotency_key="seed-a")
        debit = NotificationService.process_wallet_debit("cust-a", 200.0, description="H100 run", idempotency_key="deb-orig")
        orig_tx_id = debit["transaction_id"]
        # Refunds are administrator-only and name the customer (target_user_id).
        self.current_user = AuthenticatedUser("adm-1", "adm@example.test", ["admin"], {})

        # Valid refund -> REFUND_INITIATED + WALLET_REFUND, balance becomes 500 - 200 + 100 = 400
        r_ok = self.client.post(
            "/api/wallet/refund",
            json={"original_transaction_id": orig_tx_id, "amount": "100.00", "idempotency_key": "rf-1", "target_user_id": "cust-a"},
        )
        self.assertEqual(r_ok.status_code, 200)
        self.assertEqual(self.db.wallets["cust-a"]["balance"], Decimal("400.00"))
        types = [n["notification_type"] for n in self._notifs_for("cust-a")]
        self.assertIn("REFUND_INITIATED", types)
        self.assertIn("WALLET_REFUND", types)

        # Over-refund fails with 400 + emits REFUND_FAILED without increasing balance
        r_bad = self.client.post(
            "/api/wallet/refund",
            json={"original_transaction_id": orig_tx_id, "amount": "250.00", "idempotency_key": "rf-bad", "target_user_id": "cust-a"},
        )
        self.assertEqual(r_bad.status_code, 400)
        self.assertEqual(self.db.wallets["cust-a"]["balance"], Decimal("400.00"))
        self.assertIn("REFUND_FAILED", [n["notification_type"] for n in self._notifs_for("cust-a")])

        # Admin overview includes wallet, failed transactions, refunds, and payment orders
        admin_res = self.client.get("/api/wallet/admin/customers/cust-a/overview")
        self.assertEqual(admin_res.status_code, 200)
        body = admin_res.json()
        self.assertEqual(body["wallet"]["balance"], 400.0)
        self.assertTrue(any(t["status"] == "failed" for t in body["transactions"]))
        self.assertTrue(any(t["type"] == "refund" and t["status"] == "completed" for t in body["transactions"]))

        # Customer B inbox remains isolated
        self.assertEqual(self._notifs_for("cust-b"), [])


if __name__ == "__main__":
    unittest.main()
