"""
Phase 2 tests for GPU Marketplace prepaid holds, quotes, coupons, settlement, and expiry reconciliation.
Uses TestClient + in-memory fake wallet/repo (no network, no remote database).
"""

import json
import os
import sys
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from unittest.mock import AsyncMock, patch

os.environ["INFERXE_TEST_MODE"] = "1"
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")
BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from fastapi.testclient import TestClient  # noqa: E402

from inference.deployment_reconciler import DeploymentReconciler  # noqa: E402
from inference.gpu_deployment_service import (  # noqa: E402
    DeploymentRequestError,
    DeploymentStateError,
    GpuDeploymentService,
)
from inference.main import app  # noqa: E402
from inference.routes import get_gpu_deployment_service  # noqa: E402
from inference.supabase_notebooks import SupabaseNotebookRepository  # noqa: E402
from inference.tests.test_gpu_deployments import (  # noqa: E402
    FakeSshRepo,
    InMemoryDeploymentRepo,
    _jwt,
    _mock,
    make_service,
)
from inference.wallet_billing import BillingError, PostgresWalletRpc  # noqa: E402
from providers.base import ProviderError, ProviderTimeoutError  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.types import GpuOffering, PricingTypeEnum  # noqa: E402


class InMemoryPrepaidRepo(InMemoryDeploymentRepo):
    """Extends InMemoryDeploymentRepo with usage, coupon, and linked order storage."""

    def __init__(self):
        super().__init__()
        self.usage = {}
        self.orders = {}
        self.redemptions = {}
        self.coupons = {
            "INFERXE10": {
                "code": "INFERXE10",
                "discount_type": "percent",
                "discount_value": 10.0,
                "min_subtotal_inr": 0.0,
                "max_discount_inr": None,
                "max_uses": None,
                "per_user_limit": None,
                "valid_from": "2026-01-01T00:00:00+00:00",
                "valid_until": None,
                "is_active": True,
                "portal_scope": "gpu",
                "description": "10% off",
            },
            "FRIEND15": {
                "code": "FRIEND15",
                "discount_type": "percent",
                "discount_value": 15.0,
                "min_subtotal_inr": 0.0,
                "max_discount_inr": None,
                "max_uses": None,
                "per_user_limit": None,
                "valid_from": "2026-01-01T00:00:00+00:00",
                "valid_until": None,
                "is_active": True,
                "portal_scope": "gpu",
                "description": "15% off",
            },
            "LAUNCH50": {
                "code": "LAUNCH50",
                "discount_type": "flat_inr",
                "discount_value": 500.0,
                "min_subtotal_inr": 0.0,
                "max_discount_inr": None,
                "max_uses": None,
                "per_user_limit": None,
                "valid_from": "2026-01-01T00:00:00+00:00",
                "valid_until": None,
                "is_active": True,
                "portal_scope": "gpu",
                "description": "Flat 500 INR off",
            },
        }

    def record_usage(self, row):
        self.usage.setdefault(row["id"], row)

    def list_reconcilable(self, limit=200):
        return [
            dict(r) for r in self.rows.values()
            if r.get("provider_id") and r.get("status") in ("provisioning", "running", "stopped", "failed")
        ][:limit]

    def get_coupon(self, code):
        return self.coupons.get(str(code or "").strip().upper())

    def count_coupon_redemptions(self, code, user_id=None):
        clean = str(code or "").strip().upper()
        active = [
            r for r in self.redemptions.values()
            if r["coupon_code"] == clean and r["status"] in ("reserved", "applied")
        ]
        return {
            "total": len(active),
            "user": sum(1 for r in active if user_id and r["user_id"] == user_id),
        }

    def record_coupon_redemption(self, redemption):
        dep_id = redemption.get("deployment_id")
        if dep_id and dep_id in self.redemptions:
            return None
        row = {**redemption, "id": str(uuid.uuid4())}
        self.redemptions[dep_id or row["id"]] = row
        return row

    def update_coupon_redemption_status(self, *, user_id, deployment_id, status, order_id=None):
        row = self.redemptions.get(deployment_id)
        if row and row["user_id"] == user_id:
            row["status"] = status
            if order_id is not None:
                row["order_id"] = order_id

    def upsert_linked_order(self, order):
        dep_id = order.get("deployment_id")
        if dep_id and dep_id in self.orders:
            return dict(self.orders[dep_id])
        row = {**order, "id": str(uuid.uuid4())}
        self.orders[dep_id or row["id"]] = row
        return dict(row)

    def update_linked_order(self, user_id, deployment_id, *, status=None, total_cost=None, details_patch=None):
        row = self.orders.get(deployment_id)
        if not row or row["user_id"] != user_id:
            return None
        if status is not None:
            row["status"] = status
        if total_cost is not None:
            row["total_cost"] = float(total_cost)
        if details_patch:
            cur = row.get("details") if isinstance(row.get("details"), dict) else {}
            row["details"] = {**cur, **details_patch}
        return dict(row)


class FakeWalletRpc:
    """In-memory atomic wallet hold/settle/release ledger matching 025/037 semantics."""

    def __init__(self, balances=None):
        self.balances = {k: Decimal(str(v)) for k, v in (balances or {"alice": "5000.00"}).items()}
        self.reservations = {}
        self.by_ref = {}
        self.calls = []
        self.fail_missing_037 = False

    def balance_summary(self, user_id):
        bal = self.balances.get(user_id, Decimal("0.00"))
        held = sum(
            (r["amount"] for r in self.reservations.values() if r["user_id"] == user_id and r["status"] == "held"),
            Decimal("0.00"),
        )
        avail = max(Decimal("0.00"), bal - held)
        return {"balance_inr": bal, "available_balance_inr": avail, "held_amount_inr": held}

    def call(self, function, args):
        self.calls.append((function, dict(args)))
        if self.fail_missing_037 and function in ("gpu_settle_reservation", "gpu_release_reservation"):
            raise BillingError(503, f"function public.{function} does not exist", "42883")

        if function == "wallet_reserve":
            uid = args["p_user_id"]
            ref = args["p_reference"]
            amt = Decimal(str(args["p_amount"]))
            ttl = int(args["p_ttl_seconds"])
            max_ttl = 691200 if args.get("p_kind") == "gpu_runtime" else 86400
            if not 30 <= ttl <= max_ttl:
                raise BillingError(400, f"ttl_seconds must be 30..{max_ttl}", "22023")
            if (uid, ref) in self.by_ref:
                ex = self.reservations[self.by_ref[(uid, ref)]]
                if ex["amount"] != amt:
                    raise BillingError(409, "reference already used with different amount", "IXW05")
                return {
                    "reservation_id": ex["id"],
                    "status": ex["status"],
                    "amount": str(ex["amount"]),
                    "created": False,
                }
            avail = self.balance_summary(uid)["available_balance_inr"]
            if avail < amt:
                raise BillingError(402, "Insufficient available wallet balance for this request. Add funds and retry.", "IXW01")
            res_id = str(uuid.uuid4())
            self.reservations[res_id] = {
                "id": res_id,
                "user_id": uid,
                "reference": ref,
                "amount": amt,
                "status": "held",
                "settled_amount": None,
                "released_amount": None,
                "transaction_id": None,
            }
            self.by_ref[(uid, ref)] = res_id
            return {
                "reservation_id": res_id,
                "status": "held",
                "amount": str(amt),
                "available_after": str(avail - amt),
                "created": True,
            }

        if function in ("gpu_settle_reservation", "wallet_settle"):
            uid = args["p_user_id"]
            res_id = args["p_reservation_id"]
            actual = Decimal(str(args["p_actual_amount"]))
            res = self.reservations.get(res_id)
            if not res or res["user_id"] != uid:
                raise BillingError(409, "reservation not found", "IXW02")
            if res["status"] == "settled":
                if res["settled_amount"] == actual:
                    return {
                        "reservation_id": res_id,
                        "status": "settled",
                        "settled_amount": str(res["settled_amount"]),
                        "released_amount": str(res["released_amount"]),
                        "transaction_id": res["transaction_id"],
                        "balance_after": str(self.balances.get(uid, Decimal("0.00"))),
                    }
                raise BillingError(409, "already settled for different amount", "IXW03")
            bal = self.balances.get(uid, Decimal("0.00"))
            other_held = sum(
                (r["amount"] for r in self.reservations.values() if r["user_id"] == uid and r["status"] == "held" and r["id"] != res_id),
                Decimal("0.00"),
            )
            if bal < actual or (actual > res["amount"] and bal - other_held < actual):
                raise BillingError(402, "Insufficient available wallet balance.", "IXW01")
            new_bal = bal - actual
            self.balances[uid] = new_bal
            released = max(Decimal("0.00"), res["amount"] - actual)
            tx_id = str(uuid.uuid4())
            res.update({
                "status": "settled",
                "settled_amount": actual,
                "released_amount": released,
                "transaction_id": tx_id,
            })
            return {
                "reservation_id": res_id,
                "status": "settled",
                "settled_amount": str(actual),
                "released_amount": str(released),
                "transaction_id": tx_id,
                "balance_after": str(new_bal),
            }

        if function in ("gpu_release_reservation", "wallet_release"):
            uid = args["p_user_id"]
            res_id = args["p_reservation_id"]
            res = self.reservations.get(res_id)
            if not res or res["user_id"] != uid:
                raise BillingError(409, "reservation not found", "IXW02")
            if res["status"] == "released":
                return {"reservation_id": res_id, "status": "released", "released_amount": str(res["released_amount"])}
            if res["status"] != "held":
                raise BillingError(409, "already settled", "IXW03")
            res["status"] = "released"
            res["released_amount"] = res["amount"]
            return {"reservation_id": res_id, "status": "released", "released_amount": str(res["amount"])}

        raise BillingError(503, f"Unexpected function {function}")


class TestGpuPrepaidBillingFlow(unittest.TestCase):
    def setUp(self):
        self.repo = InMemoryPrepaidRepo()
        self.ssh_repo = FakeSshRepo()
        self.registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        self.wallet = FakeWalletRpc({"alice": "10000.00"})
        self.service = GpuDeploymentService(
            repo=self.repo,
            ssh_repo=self.ssh_repo,
            registry=self.registry,
            wallet_rpc=self.wallet,
        )
        app.dependency_overrides[get_gpu_deployment_service] = lambda: self.service
        self.client = TestClient(app)
        self.auth = {"Authorization": f"Bearer {_jwt('alice')}"}

    def tearDown(self):
        app.dependency_overrides.clear()

    def test_quote_computes_server_duration_coupon_gst_and_wallet_availability(self):
        # L4 mock price is 41 INR/hr -> 24h = 984.00 base -> 10% off = 98.40 -> taxable = 885.60 -> 18% GST = 159.41 -> total = 1045.01
        resp = self.client.post(
            "/api/v1/gpu/deployments/quote",
            headers=self.auth,
            json={"gpu_id": "l4", "provider_id": "mock", "region": "in-south-1", "duration_hours": 24, "coupon_code": "inferxe10"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        data = resp.json()
        self.assertEqual(data["hourly_rate_inr"], 41.0)
        self.assertEqual(data["base_cost_inr"], 984.0)
        self.assertEqual(data["discount_inr"], 98.4)
        self.assertEqual(data["taxable_inr"], 885.6)
        self.assertEqual(data["tax_inr"], 159.41)
        self.assertEqual(data["total_inr"], 1045.01)
        self.assertEqual(data["coupon"]["code"], "INFERXE10")
        self.assertEqual(data["available_balance_inr"], 10000.0)
        self.assertTrue(data["sufficient_balance"])

        # Custom duration + flat coupon capped cleanly
        resp_72 = self.client.post(
            "/api/v1/gpu/deployments/quote",
            headers=self.auth,
            json={"gpu_id": "l4", "duration_hours": 72, "coupon_code": "LAUNCH50"},
        )
        self.assertEqual(resp_72.status_code, 200)
        d72 = resp_72.json()
        # 41 * 72 = 2952.00; -500 = 2452.00; * 1.18 = 2893.36
        self.assertEqual(d72["base_cost_inr"], 2952.0)
        self.assertEqual(d72["discount_inr"], 500.0)
        self.assertEqual(d72["tax_inr"], 441.36)
        self.assertEqual(d72["total_inr"], 2893.36)

    def test_quote_rejects_invalid_coupon_expired_coupon_and_usage_limits(self):
        bad = self.client.post("/api/v1/gpu/deployments/quote", headers=self.auth, json={"gpu_id": "l4", "duration_hours": 4, "coupon_code": "NOPE99"})
        self.assertEqual(bad.status_code, 400)

        self.repo.coupons["ONEUSE"] = {
            "code": "ONEUSE", "discount_type": "percent", "discount_value": 20.0,
            "min_subtotal_inr": 0.0, "max_uses": 1, "per_user_limit": 1,
            "valid_from": "2026-01-01T00:00:00+00:00", "valid_until": None,
            "is_active": True, "portal_scope": "gpu", "description": "Single use",
        }
        self.repo.record_coupon_redemption({
            "user_id": "alice", "coupon_code": "ONEUSE", "deployment_id": str(uuid.uuid4()),
            "discount_amount_inr": 100.0, "status": "applied",
        })
        over = self.client.post("/api/v1/gpu/deployments/quote", headers=self.auth, json={"gpu_id": "l4", "duration_hours": 12, "coupon_code": "ONEUSE"})
        self.assertEqual(over.status_code, 400)

    def test_insufficient_balance_returns_402_and_never_calls_provider(self):
        self.wallet.balances["alice"] = Decimal("50.00")
        prov_spy = AsyncMock(wraps=_mock(self.registry).provision_instance)
        _mock(self.registry).provision_instance = prov_spy

        resp = self.client.post(
            "/api/v1/gpu/deployments",
            headers=self.auth,
            json={"name": "too-expensive", "model_name": "m", "gpu_id": "l4", "duration_hours": 72, "idempotency_key": "k-lowbal-1"},
        )
        self.assertEqual(resp.status_code, 402, resp.text)
        prov_spy.assert_not_called()
        self.assertEqual(self.repo.rows, {})
        self.assertEqual(self.repo.orders, {})

    def test_prepaid_launch_holds_72h_links_order_and_settles_with_unused_release_on_stop(self):
        billing_events = []
        with patch("inference.gpu_deployment_service.emit_gpu_billing_notification", side_effect=lambda ev, **kw: billing_events.append((ev, kw))):
            resp = self.client.post(
                "/api/v1/gpu/deployments",
                headers=self.auth,
                json={
                    "name": "l4-prepaid-72",
                    "model_name": "Llama-3.1-8B-Instruct",
                    "gpu_id": "l4",
                    "offer_id": "mock:l4:in-south-1:on_demand",
                    "provider_id": "mock",
                    "region": "in-south-1",
                    "pricing_type": "on_demand",
                    "duration_hours": 72,
                    "coupon_code": "INFERXE10",
                    "idempotency_key": "k-prepaid-72h",
                },
            )
            self.assertEqual(resp.status_code, 201, resp.text)
            dep = resp.json()
            self.assertEqual(dep["duration_hours"], 72)
            self.assertEqual(dep["billing_mode"], "prepaid_hold")
            self.assertEqual(dep["coupon_code"], "INFERXE10")
            self.assertIsNotNone(dep["wallet_reservation_id"])
            self.assertIsNotNone(dep["order_id"])

            # Verify ttl_seconds > 86400 was used (72h + 24h buffer = 345600)
            reserve_call = [c for c in self.wallet.calls if c[0] == "wallet_reserve"][0]
            self.assertEqual(reserve_call[1]["p_kind"], "gpu_runtime")
            self.assertEqual(reserve_call[1]["p_ttl_seconds"], 72 * 3600 + 86400)

            # Retry with same idempotency_key returns existing deployment without second hold
            retry = self.client.post(
                "/api/v1/gpu/deployments",
                headers=self.auth,
                json={
                    "name": "l4-prepaid-72",
                    "model_name": "Llama-3.1-8B-Instruct",
                    "gpu_id": "l4",
                    "offer_id": "mock:l4:in-south-1:on_demand",
                    "provider_id": "mock",
                    "region": "in-south-1",
                    "pricing_type": "on_demand",
                    "duration_hours": 72,
                    "coupon_code": "INFERXE10",
                    "idempotency_key": "k-prepaid-72h",
                },
            )
            self.assertEqual(retry.status_code, 201)
            self.assertEqual(len([c for c in self.wallet.calls if c[0] == "wallet_reserve"]), 1)

            # Changing duration on same idempotency_key is refused
            mismatch = self.client.post(
                "/api/v1/gpu/deployments",
                headers=self.auth,
                json={
                    "name": "l4-prepaid-72",
                    "model_name": "Llama-3.1-8B-Instruct",
                    "gpu_id": "l4",
                    "gpu_model": "L4",
                    "duration_hours": 24,
                    "idempotency_key": "k-prepaid-72h",
                },
            )
            self.assertEqual(mismatch.status_code, 400)

            # Wallet shows available reduced by held total (41 * 72 * 0.9 * 1.18 = 3135.02)
            summary = self.wallet.balance_summary("alice")
            self.assertEqual(summary["held_amount_inr"], Decimal("3135.02"))
            self.assertEqual(summary["available_balance_inr"], Decimal("6864.98"))

            # Stop quickly (<1 hour -> 1h minimum policy: 41.00 * 0.9 * 1.18 = 43.54 debited, rest released!)
            stop_resp = self.client.post(f"/api/v1/gpu/deployments/{dep['id']}/stop", headers=self.auth)
            self.assertEqual(stop_resp.status_code, 200)

            after_summary = self.wallet.balance_summary("alice")
            self.assertEqual(after_summary["held_amount_inr"], Decimal("0.00"))
            self.assertEqual(after_summary["balance_inr"], Decimal("9956.46"))  # 10000 - 43.54
            self.assertEqual(self.repo.orders[dep["id"]]["status"], "completed")
            self.assertEqual(self.repo.orders[dep["id"]]["details"]["payment_status"], "Paid & Settled")
            self.assertEqual(self.repo.redemptions[dep["id"]]["status"], "reserved")  # updated by DB proc in PG; order updated in repo

            # Resuming a settled prepaid hold is refused
            resume_resp = self.client.post(f"/api/v1/gpu/deployments/{dep['id']}/resume", headers=self.auth)
            self.assertEqual(resume_resp.status_code, 409)

            self.assertEqual([ev for ev, _ in billing_events], ["held", "settled"])

    def test_provider_failure_releases_hold_and_restores_coupon(self):
        _mock(self.registry).provision_instance = AsyncMock(side_effect=ProviderError("upstream error"))
        resp = self.client.post(
            "/api/v1/gpu/deployments",
            headers=self.auth,
            json={"name": "fail-launch", "model_name": "m", "gpu_id": "l4", "duration_hours": 4, "coupon_code": "INFERXE10", "idempotency_key": "k-fail-1"},
        )
        self.assertEqual(resp.status_code, 502)
        self.assertEqual(self.wallet.balance_summary("alice")["held_amount_inr"], Decimal("0.00"))
        self.assertEqual(self.wallet.balance_summary("alice")["balance_inr"], Decimal("10000.00"))
        self.assertEqual(self.repo.count_coupon_redemptions("INFERXE10", "alice"), {"total": 0, "user": 0})

    def test_reconciler_expires_reserved_deployment_and_settles_capped_duration(self):
        created = self.service.create(
            user_id="alice",
            name="auto-expire-4h",
            model_name="Llama-3.1-8B-Instruct",
            gpu_id="l4",
            provider_id="mock",
            region="in-south-1",
            duration_hours=4,
            idempotency_key="k-expire-4h",
        )
        dep_id = created["id"]
        # Backdate started_at by 5 hours and reserved_until by 1 hour
        past_start = (datetime.now(timezone.utc) - timedelta(hours=5)).isoformat()
        past_until = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        self.repo.rows[dep_id]["started_at"] = past_start
        self.repo.rows[dep_id]["reserved_until"] = past_until

        reconciler = DeploymentReconciler(self.service, SupabaseNotebookRepository())
        report = reconciler.run_once(now=datetime.now(timezone.utc))
        self.assertEqual(report.cleanups_succeeded, 1)
        self.assertEqual(self.repo.rows[dep_id]["status"], "terminated")
        # Capped at 4h: 41 * 4 * 1.18 = 193.52 (not 5h!)
        self.assertEqual(self.wallet.balance_summary("alice")["held_amount_inr"], Decimal("0.00"))
        self.assertEqual(self.wallet.balance_summary("alice")["balance_inr"], Decimal("9806.48"))  # 10000 - 193.52

    def test_timeout_cleanup_in_reconciler_releases_hold(self):
        _mock(self.registry).provision_instance = AsyncMock(side_effect=ProviderTimeoutError("slow"))
        # Simulate timeout where instance lookup returned nothing -> reconciliation_required=True
        with self.assertRaises(Exception):
            self.service.create(
                user_id="alice", name="timeout-hold", model_name="m", gpu_id="l4",
                duration_hours=4, idempotency_key="k-timeout-1",
            )
        dep = next(iter(self.repo.rows.values()))
        # Hold remains held while reconciliation_required=True
        self.assertGreater(self.wallet.balance_summary("alice")["held_amount_inr"], Decimal("0.00"))

        # Now provider lookup finds an instance and reconciler cleans it up
        _mock(self.registry).find_instance_by_deployment = lambda _dep_id: "i-orphan"
        _mock(self.registry).terminate_instance = AsyncMock(return_value=True)
        reconciler = DeploymentReconciler(self.service, SupabaseNotebookRepository())
        reconciler.run_once(now=datetime.now(timezone.utc))
        self.assertEqual(self.wallet.balance_summary("alice")["held_amount_inr"], Decimal("0.00"))

    def test_notebook_and_missing_inr_price_guards(self):
        with self.assertRaises(DeploymentRequestError):
            self.service.create(
                user_id="alice", name="nb", model_name="nb", gpu_id="l4", notebook=True, duration_hours=4,
            )

        # Offering without INR price is rejected for prepaid quotes
        no_inr_offer = GpuOffering(
            gpu_id="a100", name="A100", provider_id="mock", vram_gb=80, region="us-east",
            hourly_price_inr=None, hourly_price_usd=1.99, available_quantity=2, is_available=True,
        )
        with self.assertRaises(DeploymentRequestError):
            self.service._validate_and_compute_quote(user_id="alice", offer=no_inr_offer, duration_hours=4)

    def test_postgres_wallet_rpc_maps_sqlstates_and_fallback(self):
        class FakeOrig(Exception):
            def __init__(self, sqlstate):
                self.sqlstate = sqlstate

        from sqlalchemy.exc import DBAPIError

        class FakeConn:
            def __init__(self, exc=None):
                self.exc = exc

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def execute(self, *args, **kwargs):
                if self.exc:
                    raise DBAPIError("stmt", {}, self.exc)
                return self

            def mappings(self):
                return self

            def all(self):
                return [{"reservation_id": uuid.uuid4(), "status": "held", "amount": Decimal("100.00")}]

        class FakeEngine:
            def __init__(self, exc=None):
                self.exc = exc

            def begin(self):
                return FakeConn(self.exc)

        rpc_ixw01 = PostgresWalletRpc(engine=FakeEngine(FakeOrig("IXW01")))
        with self.assertRaises(BillingError) as ctx:
            rpc_ixw01.call("wallet_reserve", {"p_user_id": "alice", "p_reference": "r", "p_amount": "10", "p_kind": "gpu_runtime", "p_ttl_seconds": 3600})
        self.assertEqual(ctx.exception.status_code, 402)

    def test_mock_provider_persists_running_instance_across_restart(self):
        import asyncio
        import tempfile
        from providers.mock_adapter import MockGpuProvider
        from providers.types import InstanceStatusEnum, ProvisionRequest

        with tempfile.TemporaryDirectory() as tmpdir:
            state_path = f"{tmpdir}/mock_state.json"
            p1 = MockGpuProvider(state_file=state_path)
            handle = asyncio.run(
                p1.provision_instance(
                    ProvisionRequest(
                        deployment_id="dep-restart-1",
                        customer_id="alice",
                        model_name="Llama 3.1 8B Instruct",
                        gpu_id="l4",
                        region="in-south-1",
                    )
                )
            )
            self.assertEqual(handle.status, InstanceStatusEnum.RUNNING)

            p2 = MockGpuProvider(state_file=state_path)
            status_after = asyncio.run(p2.get_instance_status(handle.provider_instance_id))
            self.assertEqual(status_after.status, InstanceStatusEnum.RUNNING)

    def test_postgres_deployment_repo_retries_transient_operational_error_on_list(self):
        from sqlalchemy.exc import OperationalError
        from inference.supabase_deployments import PostgresDeploymentRepository

        class FlakyConn:
            def __init__(self, attempts):
                self.attempts = attempts

            def __enter__(self):
                self.attempts["n"] += 1
                if self.attempts["n"] == 1:
                    raise OperationalError("SELECT 1", {}, Exception("EMAXCONNSESSION"))
                return self

            def __exit__(self, *args):
                return False

            def execute(self, *args, **kwargs):
                return self

            def mappings(self):
                return self

            def all(self):
                return []

        class FlakyEngine:
            dialect = type("D", (), {"name": "postgresql"})()

            def __init__(self):
                self.attempts = {"n": 0}

            def connect(self):
                return FlakyConn(self.attempts)

        repo = PostgresDeploymentRepository(engine=FlakyEngine())
        repo._col_cache["deployments"] = {"id": "uuid", "user_id": "text", "provider_id": "text"}
        rows = repo.list("alice")
        self.assertEqual(rows, [])
        self.assertEqual(repo._engine.attempts["n"], 2)

    def test_remote_mock_reconciler_skips_other_hosts_mock_deployment(self):
        import os
        from unittest.mock import patch
        from inference.deployment_reconciler import DeploymentReconciler

        with patch.dict(os.environ, {"INFERXE_MOCK_OWNER_ID": "local-host"}):
            created = self.service.create(
                user_id="alice",
                name="owned-mock-dep",
                model_name="Llama 3.1 8B Instruct",
                gpu_id="l4",
                provider_id="mock",
                region="in-south-1",
                duration_hours=24,
            )
            self.assertEqual(created["status"], "running")
            self.assertEqual(created["metadata"]["mock_owner_id"], "local-host")

        remote_registry = ProviderRegistry(enabled=["mock"], discover_plugins=False)
        remote_service = GpuDeploymentService(
            repo=self.repo, ssh_repo=self.ssh_repo, registry=remote_registry, wallet_rpc=self.wallet
        )
        remote_reconciler = DeploymentReconciler(deployments=remote_service, notebooks=None)
        with patch.dict(os.environ, {"INFERXE_MOCK_OWNER_ID": "remote-host"}):
            remote_reconciler._reconcile_deployment(
                self.repo.get("alice", created["id"]),
                datetime.now(timezone.utc),
                remote_reconciler._make_report() if hasattr(remote_reconciler, "_make_report") else __import__("inference.deployment_reconciler", fromlist=["ReconciliationReport"]).ReconciliationReport(),
            )
        self.assertEqual(self.repo.get("alice", created["id"])["status"], "running")

        # Opening the deployment through another machine's backend must not terminate it or touch its hold either
        with patch.dict(os.environ, {"INFERXE_MOCK_OWNER_ID": "remote-host"}):
            self.assertEqual(remote_service.get("alice", created["id"])["status"], "running")
        self.assertGreater(self.wallet.balance_summary("alice")["held_amount_inr"], Decimal("0.00"))

    def test_vanished_instance_releases_the_wallet_hold(self):
        created = self.service.create(
            user_id="alice", name="vanished", model_name="m", gpu_id="l4",
            provider_id="mock", region="in-south-1", duration_hours=4,
        )
        self.assertGreater(self.wallet.balance_summary("alice")["held_amount_inr"], Decimal("0.00"))
        _mock(self.registry)._instances.clear()  # gone on the machine that owns it

        self.assertEqual(self.service.get("alice", created["id"])["status"], "terminated")
        summary = self.wallet.balance_summary("alice")
        self.assertEqual(summary["held_amount_inr"], Decimal("0.00"))
        self.assertEqual(summary["balance_inr"], Decimal("10000.00"))  # released, not charged


if __name__ == "__main__":
    unittest.main()
