"""
inference/wallet_billing.py: the money rules of LLM and GPU wallet billing, with a scripted RPC (no network).
The same flows ran live against the development database (final-integration evidence, 42/42).
"""
import json
import sys
import unittest
from decimal import Decimal
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from inference import wallet_billing as wb  # noqa: E402
from inference.supabase_config import SupabaseSettings  # noqa: E402


class ScriptedRpc:
    """Records calls; answers each function from a dict (a BillingError instance is raised)."""

    def __init__(self, **answers):
        self.answers, self.calls = answers, []

    def call(self, function, args):
        self.calls.append((function, args))
        answer = self.answers.get(function, {})
        if isinstance(answer, Exception):
            raise answer
        return answer


class MoneyRules(unittest.TestCase):
    def test_settle_rounds_half_up_to_paise_and_never_negative(self):
        self.assertEqual(wb.settle_amount("12.345"), Decimal("12.35"))
        self.assertEqual(wb.settle_amount("0.004"), Decimal("0.00"))
        self.assertEqual(wb.settle_amount(-1), Decimal("0"))

    def test_hold_is_the_dearest_candidate_rounded_up(self):
        prices = {"a": "1.001", "b": "2.001"}
        self.assertEqual(wb.max_cost(lambda m, p, o: {"customer_cost": prices[m]}, ["a", "b"], 10, 10), Decimal("2.01"))
        self.assertEqual(wb.max_cost(lambda m, p, o: {}, [], 10, 10), Decimal("0"))

    def test_prompt_bound_is_never_below_utf8_bytes(self):
        msgs = [{"role": "user", "content": "héllo"}]  # 6 bytes
        self.assertEqual(wb.max_prompt_tokens(msgs), 6 + 16 * 2)

    def test_idempotency_key_validation(self):
        self.assertIsNone(wb.client_request_id_from(None))
        self.assertEqual(wb.client_request_id_from("k-1"), "k-1")
        for bad in ("", "x" * 129, "a\nb"):
            with self.assertRaises(wb.BillingError) as ctx:
                wb.client_request_id_from(bad)
            self.assertEqual(ctx.exception.status_code, 400)


class InferenceBillLifecycle(unittest.TestCase):
    def bill(self, **answers):
        answers.setdefault("wallet_reserve", {"reservation_id": "r1", "created": True})
        rpc = ScriptedRpc(**answers)
        return wb.InferenceBill(rpc, "u1", "llm:k", "k"), rpc

    def test_free_request_holds_nothing_and_finish_is_a_no_op(self):
        bill, rpc = self.bill()
        bill.reserve(Decimal("0"))
        bill.finish("5")
        self.assertEqual(rpc.calls, [])

    def test_settles_the_actual_cost_once(self):
        bill, rpc = self.bill(wallet_settle={"transaction_id": "t1"})
        bill.reserve(Decimal("23.70"))
        self.assertEqual(bill.finish("12.004"), "t1")
        self.assertEqual(bill.finish(None), "t1")  # the route's finally: no second call
        self.assertEqual([c[0] for c in rpc.calls], ["wallet_reserve", "wallet_settle"])
        self.assertEqual(rpc.calls[1][1]["p_actual_amount"], "12.00")
        self.assertEqual(bill.charged, Decimal("12.00"))

    def test_no_usage_releases_and_charges_nothing(self):
        bill, rpc = self.bill()
        bill.reserve(Decimal("5"))
        self.assertIsNone(bill.finish(None))
        self.assertEqual([c[0] for c in rpc.calls], ["wallet_reserve", "wallet_release"])
        self.assertEqual(bill.charged, Decimal(0))

    def test_repeated_idempotency_key_is_refused(self):
        bill, _ = self.bill(wallet_reserve={"reservation_id": "r1", "created": False})
        with self.assertRaises(wb.BillingError) as ctx:
            bill.reserve(Decimal("5"))
        self.assertEqual((ctx.exception.status_code, ctx.exception.code), (409, "IXW05"))
        self.assertIsNone(bill.reservation_id)  # so finish() cannot release the first request's hold

    def test_failed_settlement_leaves_the_hold_to_expire_uncharged(self):
        bill, _ = self.bill(wallet_settle=wb.BillingError(503, "down"))
        bill.reserve(Decimal("5"))
        self.assertIsNone(bill.finish("3"))
        self.assertEqual(bill.charged, Decimal(0))


class RecorderNeverChargesTwice(unittest.TestCase):
    def debits(self, bill):
        """Wallet debits the usage recorder makes itself for one answered paid request."""
        from types import SimpleNamespace
        from unittest.mock import Mock, patch
        from inference import routes, service

        caller = SimpleNamespace(user_id="u1", id=None, organization_id=None, deployment_id=None)
        with patch.object(service, "accrue_and_settle_llm_cost") as debit:
            record = routes._telemetry_recorder(caller, Mock(), bill=bill)
            record("groq", "groq/openai/gpt-oss-120b", "success", 5000, 5000, 10, None)
        return debit.call_count

    def test_a_settled_bill_is_the_only_charge(self):
        rpc = ScriptedRpc(wallet_reserve={"reservation_id": "00000000-0000-0000-0000-000000000001", "created": True},
                          wallet_settle={"transaction_id": "00000000-0000-0000-0000-000000000002"})
        bill = wb.InferenceBill(rpc, "u1", "llm:x")
        bill.reserve(Decimal("5.00"))
        self.assertEqual(self.debits(bill), 0)
        self.assertGreater(bill.charged, 0)
        self.assertEqual(self.debits(None), 1)  # without a bill the recorder still charges


class RpcErrors(unittest.TestCase):
    def rpc(self, status, body):
        settings = SupabaseSettings(url="https://example.invalid", service_role_key="test-key")
        return wb.WalletRpc(settings, transport=lambda *a: (status, {}, json.dumps(body).encode()))

    def test_database_refusals_map_to_customer_statuses(self):
        for code, status in (("IXW01", 402), ("IXW05", 409), ("IXU04", 409), ("XX000", 503)):
            with self.assertRaises(wb.BillingError) as ctx:
                self.rpc(400, {"code": code, "message": "internal detail"}).call("wallet_reserve", {})
            self.assertEqual(ctx.exception.status_code, status)
            self.assertNotIn("internal detail", ctx.exception.message)

    def test_gpu_charge_refusal_leaves_the_run_unbilled(self):
        self.assertIsNone(wb.charge_gpu_usage("u", rpc=self.rpc(400, {"code": "IXW01", "message": "x"})))
        self.assertEqual(wb.charge_gpu_usage("u", rpc=self.rpc(200, [{"transaction_id": "t9"}])), "t9")


class GpuReserveLegacyTtl(unittest.TestCase):
    def test_retries_with_legacy_ceiling_when_pre_038_rejects_long_ttl(self):
        class LegacyThenOk:
            def __init__(self):
                self.calls = []

            def call(self, function, args):
                self.calls.append((function, dict(args)))
                ttl = int(args["p_ttl_seconds"])
                if ttl > wb.LEGACY_WALLET_RESERVE_MAX_TTL_SECONDS:
                    raise wb.BillingError(400, "Invalid billing parameter for wallet reservation.", "22023")
                return {"reservation_id": "r-legacy", "created": True, "amount": args["p_amount"]}

        rpc = LegacyThenOk()
        row = wb.reserve_gpu_deployment(
            rpc,
            user_id="u1",
            reference="gpu:k1",
            amount_inr=Decimal("48.38"),
            ttl_seconds=1 * 3600 + wb.GPU_SETTLEMENT_BUFFER_SECONDS,
        )
        self.assertEqual(row["reservation_id"], "r-legacy")
        self.assertEqual(len(rpc.calls), 2)
        self.assertEqual(rpc.calls[0][1]["p_ttl_seconds"], 90000)
        self.assertEqual(rpc.calls[1][1]["p_ttl_seconds"], wb.LEGACY_WALLET_RESERVE_MAX_TTL_SECONDS)
        self.assertEqual(rpc.calls[1][1]["p_kind"], "gpu_runtime")

    def test_does_not_retry_non_ttl_parameter_errors(self):
        rpc = ScriptedRpc(wallet_reserve=wb.BillingError(400, "Invalid billing parameter for wallet reservation.", "22023"))
        with self.assertRaises(wb.BillingError) as ctx:
            wb.reserve_gpu_deployment(
                rpc,
                user_id="u1",
                reference="gpu:k2",
                amount_inr=Decimal("10.00"),
                ttl_seconds=3600,  # already under legacy ceiling
            )
        self.assertEqual(ctx.exception.code, "22023")
        self.assertEqual(len(rpc.calls), 1)


if __name__ == "__main__":
    unittest.main()
