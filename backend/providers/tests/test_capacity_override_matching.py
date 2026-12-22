"""
GPU capacity override matching (migration 048) against live offer selection.

The override key is (provider_id, base gpu_id, region) from providers.capacity_overrides.override_key. These tests
check that the key is built from the same ids ProviderRegistry.list_offerings / select_offering compare, that a spot
and an on-demand offer of one GPU share it, and that every key satisfies the 048 CHECK constraints.
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

import httpx

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from providers.capacity_overrides import override_key  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.tests.contract import assert_spot_offer_ids  # noqa: E402
from providers.types import PricingTypeEnum  # noqa: E402

try:
    from providers.jarvislabs.adapter import JarvisLabsGpuProvider  # noqa: E402
    from providers.jarvislabs.config import JarvisLabsConfig  # noqa: E402
    _HAS_JARVISLABS = True
except ImportError:
    _HAS_JARVISLABS = False


def _no_network(request: httpx.Request) -> httpx.Response:
    raise AssertionError(f"unexpected HTTP call to {request.url}")


def _jarvislabs():
    # No API key: the adapter serves its reference rate card without any HTTP call.
    cfg = JarvisLabsConfig(enabled=True, api_key="", api_url="https://jl.test/v1")
    return JarvisLabsGpuProvider(config=cfg, transport=httpx.MockTransport(_no_network))


def _satisfies_048_checks(key) -> bool:
    """The CHECK constraints of public.gpu_capacity_overrides on (provider_id, gpu_id, region)."""
    provider_id, gpu_id, region = key
    return (provider_id == provider_id.strip().lower() and 1 <= len(provider_id) <= 64
            and gpu_id == gpu_id.strip() and 1 <= len(gpu_id) <= 128 and not gpu_id.endswith("-spot")
            and region == region.strip() and 1 <= len(region) <= 128)


@unittest.skipUnless(_HAS_JARVISLABS, "Optional jarvislabs provider plugin is not installed.")
class TestCapacityOverrideMatching(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.registry = ProviderRegistry(enabled=["mock", "jarvislabs"], discover_plugins=False)
        self.registry.register(MockGpuProvider(), replace=True)
        self.registry.register(_jarvislabs(), replace=True)

    async def test_jarvislabs_spot_offers_follow_the_adapter_contract(self) -> None:
        offerings = await _jarvislabs().list_offerings()
        self.assertTrue(any(o.pricing_type == PricingTypeEnum.SPOT for o in offerings))
        assert_spot_offer_ids(self, offerings)

    async def test_every_listed_offer_has_a_valid_override_key(self) -> None:
        offerings = await self.registry.list_offerings()
        self.assertEqual({o.provider_id for o in offerings}, {"mock", "jarvislabs"})
        for offer in offerings:
            self.assertTrue(_satisfies_048_checks(override_key(offer)), override_key(offer))

    async def test_spot_and_on_demand_offers_of_one_gpu_share_one_key(self) -> None:
        offerings = await self.registry.list_offerings()
        by_key = {}
        for offer in offerings:
            by_key.setdefault(override_key(offer), set()).add(offer.pricing_type)
        jl = {k: v for k, v in by_key.items() if k[0] == "jarvislabs"}
        self.assertTrue(jl)
        for key, kinds in jl.items():
            self.assertEqual(kinds, {PricingTypeEnum.ON_DEMAND, PricingTypeEnum.SPOT}, key)
        # One key per (provider, base GPU, region): no offer is matched by two overrides.
        self.assertEqual(len(by_key), len({(o.provider_id, o.gpu_id, o.region) for o in offerings
                                           if o.pricing_type != PricingTypeEnum.SPOT}))

    async def test_selected_offers_carry_the_ids_the_key_uses(self) -> None:
        offerings = await self.registry.list_offerings()
        spot = next(o for o in offerings if o.provider_id == "jarvislabs" and o.pricing_type == PricingTypeEnum.SPOT)
        base = spot.gpu_id[: -len("-spot")]
        provider, on_demand_pick = await self.registry.select_offering(base, "jarvislabs", spot.region)
        _, spot_pick = await self.registry.select_offering(spot.gpu_id, "jarvislabs", spot.region)
        self.assertEqual(provider.provider_id, "jarvislabs")
        self.assertEqual(on_demand_pick.pricing_type, PricingTypeEnum.ON_DEMAND)
        self.assertEqual(spot_pick.pricing_type, PricingTypeEnum.SPOT)
        self.assertEqual(override_key(on_demand_pick), override_key(spot_pick))
        self.assertEqual(override_key(spot_pick), ("jarvislabs", base, spot.region))

    def test_the_key_ignores_offer_id_and_json_catalogue_ids(self) -> None:
        from providers.types import GpuOffering

        offer = GpuOffering(gpu_id="h100-sxm5-spot", name="H100 (Spot)", provider_id="jarvislabs", vram_gb=80,
                            region="in-south-1", pricing_type=PricingTypeEnum.SPOT, offer_id="anything")
        self.assertEqual(override_key(offer), ("jarvislabs", "h100-sxm5", "in-south-1"))
        # An on-demand offer is never stripped, even if an adapter broke the contract (the contract test catches that).
        odd = offer.model_copy(update={"pricing_type": PricingTypeEnum.ON_DEMAND})
        self.assertEqual(override_key(odd)[1], "h100-sxm5-spot")
        self.assertIsNone(re.search(r"jarvislabs-ai|India \(", " ".join(override_key(offer))))


if __name__ == "__main__":
    unittest.main()
