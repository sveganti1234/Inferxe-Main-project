"""
Paytm wallet top-ups (backend/notifications/payments.py), offline: Paytm is a fake transport, the order table an
in-memory store and the wallet credit a recorder. Covers the checksum scheme, server-side verification, webhook
forgery, duplicate callbacks, amount/merchant mismatches, ownership and the unconfigured state. No live payment was
made; the real gateway must still be exercised on Paytm staging with a test MID.
"""

import urllib.parse
from decimal import Decimal
from unittest import mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from backend.notifications import payments
from backend.notifications.auth import AuthenticatedUser, get_current_user

KEY = "TestMerchantKey1"  # 16 characters, as Paytm merchant keys are
CONFIG = payments.PaytmConfig(mid="TESTMID0001", merchant_key=KEY, website="WEBSTAGING",
                              callback_url="https://example.test/api/wallet/payments/paytm/callback",
                              host=payments.PAYTM_HOSTS["staging"], max_amount=Decimal("100000"))


class FakePaytm:
    def __init__(self):
        self.status = {"resultInfo": {"resultStatus": "TXN_SUCCESS", "resultCode": "01", "resultMsg": "Txn Success"}}
        self.calls, self.initiate_ok = [], True

    def __call__(self, url, payload):
        body = payload["body"]
        signature = payload["head"]["signature"]
        assert payments.verify_signature(payments.json.dumps(body, separators=(",", ":")), KEY, signature)
        self.calls.append(url.split("?")[0].rsplit("/", 1)[-1])
        if "initiateTransaction" in url:
            ok = self.initiate_ok
            return {"body": {"resultInfo": {"resultStatus": "S" if ok else "F", "resultCode": "0000" if ok else "1006"},
                             "txnToken": "token-123" if ok else None}}
        order_id = body["orderId"]
        return {"body": {"mid": CONFIG.mid, "orderId": order_id, "txnId": f"TXN-{order_id}", "txnAmount": self.amount, **self.status}}


class MemoryStore(payments.PaymentOrderStore):
    def __init__(self):
        self.rows = {}

    def create(self, order_id, user_id, amount):
        self.rows[order_id] = {"id": order_id, "user_id": user_id, "amount": amount, "currency": "INR", "status": "created"}

    def get(self, order_id):
        row = self.rows.get(order_id)
        return dict(row) if row else None

    def update(self, order_id, **fields):
        if self.rows[order_id]["status"] != "success":
            self.rows[order_id].update(fields)


@pytest.fixture
def env():
    fake, store, credits = FakePaytm(), MemoryStore(), []
    app = FastAPI()
    app.include_router(payments.router)
    current = {"user": AuthenticatedUser("cust-1", "c@example.test", [], {})}
    app.dependency_overrides[get_current_user] = lambda: current["user"]
    app.dependency_overrides[payments.get_paytm_client] = lambda: payments.PaytmClient(CONFIG, transport=fake)
    app.dependency_overrides[payments.get_order_store] = lambda: store
    with mock.patch.object(payments.NotificationService, "process_wallet_recharge",
                           side_effect=lambda **kw: credits.append(kw) or {"status": "success"}), \
            mock.patch.object(payments, "load_paytm_config", return_value=CONFIG), \
            mock.patch.object(payments, "_http_post", side_effect=fake):  # the status route builds its own client
        yield type("Env", (), {"client": TestClient(app), "fake": fake, "store": store, "credits": credits, "current": current})


def order(env, amount="499.00"):
    r = env.client.post("/api/wallet/payments/paytm/orders", json={"amount": amount})
    assert r.status_code == 201, r.text
    env.fake.amount = r.json()["amount"]
    return r.json()["order_id"]


def callback(env, order_id, key=KEY, **extra):
    form = {"ORDERID": order_id, "MID": CONFIG.mid, "TXNAMOUNT": env.fake.amount, "STATUS": "TXN_SUCCESS", **extra}
    form["CHECKSUMHASH"] = payments.generate_signature(form, key)
    return env.client.post("/api/wallet/payments/paytm/callback", content=urllib.parse.urlencode(form),
                           headers={"Content-Type": "application/x-www-form-urlencoded"})


# ── checksum ──────────────────────────────────────────────────────────────────────────────────────────────────────

def test_checksum_round_trip_and_tampering():
    params = {"MID": "M1", "ORDERID": "IXW123456789", "TXNAMOUNT": "10.00", "EMPTY": None}
    sig = payments.generate_signature(params, KEY)
    assert payments.verify_signature({**params, "CHECKSUMHASH": sig}, KEY, sig)
    assert not payments.verify_signature({**params, "TXNAMOUNT": "10000.00"}, KEY, sig)
    assert not payments.verify_signature(params, "OtherMerchantKey", sig)
    assert not payments.verify_signature(params, KEY, "not-base64!!")
    assert payments.generate_signature(params, KEY) != sig  # random salt per signature
    body = '{"mid":"M1","orderId":"IXW123456789"}'
    assert payments.verify_signature(body, KEY, payments.generate_signature(body, KEY))


# ── order creation ────────────────────────────────────────────────────────────────────────────────────────────────

def test_create_order_records_it_and_returns_only_the_checkout_token(env):
    r = env.client.post("/api/wallet/payments/paytm/orders", json={"amount": "250.50"})
    assert r.status_code == 201
    body = r.json()
    assert body["txn_token"] == "token-123" and body["mid"] == CONFIG.mid and body["amount"] == "250.50"
    assert KEY not in r.text
    assert env.store.rows[body["order_id"]]["user_id"] == "cust-1"
    assert env.credits == []


@pytest.mark.parametrize("amount", ["0", "-5", "0.5", "100000.01", "10.001", "abc"])
def test_create_order_rejects_bad_amounts(env, amount):
    assert env.client.post("/api/wallet/payments/paytm/orders", json={"amount": amount}).status_code in (400, 422)
    assert env.store.rows == {}


def test_admins_cannot_create_payment_orders(env):
    env.current["user"] = AuthenticatedUser("adm-1", "a@example.test", ["admin"], {})
    assert env.client.post("/api/wallet/payments/paytm/orders", json={"amount": "10"}).status_code == 403


def test_initiate_refusal_marks_the_order_failed(env):
    env.fake.initiate_ok = False
    r = env.client.post("/api/wallet/payments/paytm/orders", json={"amount": "10"})
    assert r.status_code == 502
    assert [row["status"] for row in env.store.rows.values()] == ["failed"]


# ── callback / webhook ────────────────────────────────────────────────────────────────────────────────────────────

def test_verified_success_credits_once_even_with_repeated_callbacks(env):
    oid = order(env)
    for _ in range(3):
        assert callback(env, oid).status_code == 200
    assert env.credits == [{"user_id": "cust-1", "amount": 499.0, "idempotency_key": f"paytm:{oid}"}]
    assert env.store.rows[oid]["status"] == "success" and env.store.rows[oid]["gateway_txn_id"] == f"TXN-{oid}"
    assert env.fake.calls.count("status") == 1  # settled orders are not re-queried


def test_forged_callbacks_are_rejected_without_crediting(env):
    oid = order(env)
    assert callback(env, oid, key="AttackerKey00001").status_code == 400
    form = {"ORDERID": oid, "STATUS": "TXN_SUCCESS"}
    assert env.client.post("/api/wallet/payments/paytm/callback", content=urllib.parse.urlencode(form),
                           headers={"Content-Type": "application/x-www-form-urlencoded"}).status_code == 400
    assert callback(env, "IXWunknownorder0001").status_code == 404
    assert env.credits == [] and "status" not in env.fake.calls


def test_a_signed_success_claim_is_not_trusted_when_paytm_reports_failure(env):
    oid = order(env)
    env.fake.status = {"resultInfo": {"resultStatus": "TXN_FAILURE", "resultCode": "227", "resultMsg": "Bank declined"}}
    assert callback(env, oid, STATUS="TXN_SUCCESS").status_code == 200
    assert env.credits == [] and env.store.rows[oid]["status"] == "failed"


def test_amount_or_merchant_mismatch_is_never_credited(env):
    oid = order(env, "499.00")
    env.fake.amount = "1.00"  # Paytm says 1.00 was paid for a 499.00 order
    assert callback(env, oid).status_code == 200
    assert env.credits == [] and env.store.rows[oid]["result_code"] == "MISMATCH"

    oid2 = order(env, "20.00")
    with mock.patch.object(env.fake, "status", {"mid": "SOMEONEELSE", "resultInfo": {"resultStatus": "TXN_SUCCESS"}}):
        assert callback(env, oid2).status_code == 200
    assert env.credits == []


def test_pending_payments_stay_pending_and_gateway_outages_do_not_fail_orders(env):
    oid = order(env)
    env.fake.status = {"resultInfo": {"resultStatus": "PENDING", "resultCode": "402"}}
    callback(env, oid)
    assert env.store.rows[oid]["status"] == "pending" and env.credits == []
    with mock.patch.object(payments, "_http_post", side_effect=RuntimeError("paytm down")):
        assert env.client.get(f"/api/wallet/payments/orders/{oid}").json()["status"] == "pending"  # outage: still pending
    env.fake.status = {"resultInfo": {"resultStatus": "TXN_SUCCESS", "resultCode": "01"}}
    assert env.client.get(f"/api/wallet/payments/orders/{oid}").json()["status"] == "success"
    assert len(env.credits) == 1


# ── order status ──────────────────────────────────────────────────────────────────────────────────────────────────

def test_order_status_is_owner_only(env):
    oid = order(env)
    env.current["user"] = AuthenticatedUser("cust-2", "x@example.test", [], {})
    assert env.client.get(f"/api/wallet/payments/orders/{oid}").status_code == 404
    assert env.client.get("/api/wallet/payments/orders/..%2F..%2Fetc").status_code == 404


def test_unconfigured_payments_answer_503():
    assert payments.load_paytm_config({}) is None
    assert payments.load_paytm_config({"PAYTM_MID": "M", "PAYTM_MERCHANT_KEY": "short", "PAYTM_WEBSITE": "W",
                                       "PAYTM_CALLBACK_URL": "https://x.test/cb"}) is None
    assert payments.load_paytm_config({"PAYTM_MID": "M", "PAYTM_MERCHANT_KEY": KEY, "PAYTM_WEBSITE": "W",
                                       "PAYTM_CALLBACK_URL": "http://x.test/cb"}) is None  # https only
    app = FastAPI()
    app.include_router(payments.router)
    app.dependency_overrides[get_current_user] = lambda: AuthenticatedUser("cust-1", "c@example.test", [], {})
    with mock.patch.dict("os.environ", {"PAYTM_MID": "", "PAYTM_MERCHANT_KEY": ""}):
        assert TestClient(app).post("/api/wallet/payments/paytm/orders", json={"amount": "10"}).status_code == 503
        assert TestClient(app).post("/api/wallet/payments/paytm/callback", content="ORDERID=x").status_code == 503
