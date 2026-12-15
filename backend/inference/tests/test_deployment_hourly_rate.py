"""
deployments.hourly_rate from provider offers (migration 021: numeric(14,4)).

GpuDeploymentService stores the offer's price as hourly_rate: INR when the offer has one, else USD, else the
provider's original price. NaN, infinite, negative or out-of-range prices are refused (HTTP 400) before any write.
"""
import asyncio
import math
import sys
import unittest
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[2]
for p in (BACKEND_DIR, BACKEND_DIR / "inference" / "tests"):
    if str(p) not in sys.path:
        sys.path.insert(0, str(p))

from test_gpu_deployments import make_service  # noqa: E402  (sets INFERXE_TEST_MODE and an in-memory DB)

from pydantic import ValidationError  # noqa: E402

from inference.gpu_deployment_service import MAX_HOURLY_RATE, DeploymentRequestError  # noqa: E402
from providers.types import GpuOffering  # noqa: E402


def launch(**price):
    """Create a deployment on the mock provider with the L4 offer's prices replaced by `price`."""
    service, repo, _ssh, registry = make_service()
    real = registry.select_offering

    async def priced(*a, **kw):
        provider, offer = await real(*a, **kw)
        return provider, offer.model_copy(update=price)

    registry.select_offering = priced
    try:
        return service.create("alice", name="llm", model_name="Qwen/Qwen2.5-7B-Instruct", gpu_id="l4"), repo
    except DeploymentRequestError as err:
        err.repo = repo
        raise


class TestHourlyRateSource(unittest.TestCase):
    def test_inr_price_wins_and_is_stored_unrounded(self):
        row, _ = launch(hourly_price_inr=41.25, hourly_price_usd=0.4444)
        self.assertEqual((row["hourly_rate"], row["currency"]), (41.25, "INR"))

    def test_usd_only_offer_keeps_sub_cent_precision(self):
        # RunPod with INFERXE_USD_TO_INR_RATE unset: no INR price. numeric(12,2) stored 0.165 as 0.17.
        row, _ = launch(hourly_price_inr=None, hourly_price_usd=0.165, original_price=0.165, original_currency="USD")
        self.assertEqual((row["hourly_rate"], row["currency"]), (0.165, "USD"))

    def test_small_usd_rate_is_not_turned_into_zero(self):
        for rate in (0.004, 0.0001):
            with self.subTest(rate=rate):
                row, _ = launch(hourly_price_inr=None, hourly_price_usd=rate, original_currency="USD")
                self.assertEqual((row["hourly_rate"], row["currency"]), (rate, "USD"))  # numeric(12,2) stored 0.00

    def test_original_price_is_the_last_fallback(self):
        row, _ = launch(hourly_price_inr=None, hourly_price_usd=None, original_price=1.2345, original_currency="EUR")
        self.assertEqual((row["hourly_rate"], row["currency"]), (1.2345, "EUR"))

    def test_no_price_at_all_still_records_zero(self):
        row, _ = launch(hourly_price_inr=None, hourly_price_usd=None, original_price=None)
        self.assertEqual(row["hourly_rate"], 0.0)

    def test_maximum_value_passes_through(self):
        self.assertEqual(MAX_HOURLY_RATE, 9_999_999_999.9999)
        row, _ = launch(hourly_price_inr=MAX_HOURLY_RATE)
        self.assertEqual(row["hourly_rate"], 9_999_999_999.9999)

    def test_float_noise_is_left_to_the_column(self):
        # 0.1 * 3 = 0.30000000000000004: the column rounds it to 0.3000.
        row, _ = launch(hourly_price_inr=None, hourly_price_usd=0.1 * 3, original_currency="USD")
        self.assertAlmostEqual(row["hourly_rate"], 0.3, places=4)


class TestHourlyRateGuard(unittest.TestCase):
    def test_invalid_prices_are_refused_before_anything_is_stored(self):
        bad_prices = [
            {"hourly_price_inr": -0.0001},
            {"hourly_price_inr": float("nan")},
            {"hourly_price_inr": float("inf")},
            {"hourly_price_inr": -math.inf},
            {"hourly_price_inr": 1e10},
            {"hourly_price_inr": 9_999_999_999.99995},
            {"hourly_price_inr": None, "hourly_price_usd": float("nan")},
            {"hourly_price_inr": None, "hourly_price_usd": -1.0},
            {"hourly_price_inr": None, "hourly_price_usd": None, "original_price": float("inf")},
        ]
        for price in bad_prices:
            with self.subTest(price=price):
                with self.assertRaises(DeploymentRequestError) as ctx:
                    launch(**price)
                self.assertIn("invalid hourly price", str(ctx.exception))
                self.assertEqual(ctx.exception.repo.rows, {})  # nothing written

    def test_non_numeric_price_is_refused_when_the_offer_is_built(self):
        # GpuOffering.hourly_price_inr is a pydantic float, so a provider adapter cannot hand the service "abc".
        offer = asyncio.run(make_service()[3].select_offering("l4"))[1]
        with self.assertRaises(ValidationError):
            GpuOffering.model_validate({**offer.model_dump(), "hourly_price_inr": "abc"})


if __name__ == "__main__":
    unittest.main()
