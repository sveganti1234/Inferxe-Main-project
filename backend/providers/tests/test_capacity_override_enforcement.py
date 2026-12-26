"""
GPU capacity override enforcement (migration 048) in ProviderRegistry.list_offerings / select_offering.

A 'paused' or 'maintenance' override blocks the on-demand and the spot offer of one (provider, base GPU, region);
'available' blocks nothing. The overrides come from a loader (the inference service installs a Supabase REST one).
"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

import httpx

BACKEND_DIR = Path(__file__).resolve().parents[2]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from providers.base import ProviderCapacityUnavailableError  # noqa: E402
from providers.capacity_overrides import CapacityOverrides, blocking_overrides, override_key  # noqa: E402
from providers.mock_adapter import MockGpuProvider  # noqa: E402
from providers.registry import ProviderRegistry  # noqa: E402
from providers.types import PricingTypeEnum  # noqa: E402

try:
    from providers.jarvislabs.adapter import JarvisLabsGpuProvider  # noqa: E402
    from providers.jarvislabs.config import JarvisLabsConfig  # noqa: E402
    _HAS_JARVISLABS = True
except ImportError:
    _HAS_JARVISLABS = False


def _no_network(request: httpx.Request) -> httpx.Response:
    raise AssertionError(f"unexpected HTTP call to {request.url}")


class _Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


class BlockingRowsTests(unittest.TestCase):
    def test_only_paused_and_maintenance_rows_block(self) -> None:
        rows = [
            {"provider_id": "jarvislabs", "gpu_id": "h100-sxm5", "region": "in-south-1", "status": "paused"},
            {"provider_id": "JarvisLabs ", "gpu_id": "l4", "region": "in-south-1", "status": "Maintenance"},
            {"provider_id": "mock", "gpu_id": "a100", "region": "in-south-1", "status": "available"},
            {"provider_id": "mock", "gpu_id": "x"},            # malformed: skipped
            {"provider_id": "", "gpu_id": "x", "region": "r", "status": "paused"},  # blank key: skipped
        ]
        self.assertEqual(blocking_overrides(rows), {
            ("jarvislabs", "h100-sxm5", "in-south-1"): "paused",
            ("jarvislabs", "l4", "in-south-1"): "maintenance",
        })

    def test_cache_reads_once_per_ttl_and_keeps_the_last_good_result(self) -> None:
        clock, calls = _Clock(), []
        rows = [{"provider_id": "mock", "gpu_id": "a", "region": "r", "status": "paused"}]

        def loader():
            calls.append(1)
            if len(calls) == 3:
                raise RuntimeError("database down")
            return rows

        cache = CapacityOverrides(loader, ttl_seconds=30, clock=clock)
        self.assertEqual(cache.blocked(), {("mock", "a", "r"): "paused"})
        clock.now = 10
        cache.blocked()
        self.assertEqual(len(calls), 1, "served from the cache inside the TTL")
        clock.now = 31
        rows = []  # the admin restored 'available'
        self.assertEqual(cache.blocked(), {})
        clock.now = 62
        with self.assertLogs("providers.capacity_overrides", level="WARNING"):
            self.assertEqual(cache.blocked(), {}, "a failed read keeps the last good result")
        self.assertEqual(len(calls), 3)

    def test_before_the_first_good_read_nothing_is_blocked(self) -> None:
        def missing_table():
            raise RuntimeError("relation gpu_capacity_overrides does not exist")

        with self.assertLogs("providers.capacity_overrides", level="WARNING"):
            self.assertEqual(CapacityOverrides(missing_table).blocked(), {})


@unittest.skipUnless(_HAS_JARVISLABS, "Optional jarvislabs provider plugin is not installed.")
class RegistryEnforcementTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.registry = ProviderRegistry(enabled=["mock", "jarvislabs"], discover_plugins=False)
        self.registry.register(MockGpuProvider(), replace=True)
        cfg = JarvisLabsConfig(enabled=True, api_key="", api_url="https://jl.test/v1")
        self.registry.register(JarvisLabsGpuProvider(config=cfg, transport=httpx.MockTransport(_no_network)),
                               replace=True)
        offers = await self.registry.list_offerings()
        self.spot = next(o for o in offers if o.provider_id == "jarvislabs" and o.pricing_type == PricingTypeEnum.SPOT
                         and o.is_available and o.available_quantity > 0)
        self.key = override_key(self.spot)
        self.rows = []
        self.registry.set_capacity_overrides(CapacityOverrides(lambda: self.rows, ttl_seconds=0))

    def _override(self, status: str) -> None:
        provider_id, gpu_id, region = self.key
        self.rows = [{"provider_id": provider_id, "gpu_id": gpu_id, "region": region, "status": status}]

    async def test_a_paused_gpu_is_listed_but_never_available_on_demand_or_spot(self) -> None:
        before = await self.registry.list_offerings()
        self._override("paused")
        after = await self.registry.list_offerings()
        self.assertEqual(len(after), len(before), "blocked offers stay listed")
        blocked = [o for o in after if override_key(o) == self.key]
        self.assertEqual({o.pricing_type for o in blocked}, {PricingTypeEnum.ON_DEMAND, PricingTypeEnum.SPOT})
        self.assertTrue(all(not o.is_available and o.available_quantity == 0 for o in blocked))
        others = {o.offer_id: o for o in after if override_key(o) != self.key}
        for o in before:
            if o.offer_id in others:
                self.assertEqual((others[o.offer_id].is_available, others[o.offer_id].available_quantity),
                                 (o.is_available, o.available_quantity), o.offer_id)

    async def test_listed_offers_carry_the_admin_capacity_status_and_nothing_more(self) -> None:
        self.assertTrue(all(o.admin_capacity_status is None for o in await self.registry.list_offerings()))
        for status in ("paused", "maintenance"):
            self._override(status)
            offers = await self.registry.list_offerings()
            self.assertEqual({o.admin_capacity_status for o in offers if override_key(o) == self.key}, {status})
            self.assertTrue(all(o.admin_capacity_status is None for o in offers if override_key(o) != self.key))
            dumped = next(o for o in offers if override_key(o) == self.key).model_dump(mode="json")
            self.assertNotIn("reason", dumped)  # customers see the status only, never the admin's reason or identity
            self.assertNotIn("updated_by", dumped)
        self._override("available")
        self.assertTrue(all(o.admin_capacity_status is None for o in await self.registry.list_offerings()))

    async def test_paused_and_maintenance_gpus_cannot_be_selected(self) -> None:
        base = self.key[1]
        for status in ("paused", "maintenance"):
            self._override(status)
            for gpu_id in (base, self.spot.gpu_id):
                with self.assertRaises(ProviderCapacityUnavailableError) as ctx:
                    await self.registry.select_offering(gpu_id, "jarvislabs", self.key[2])
                self.assertIn("administrator", str(ctx.exception))

    async def test_available_restores_selection_and_other_gpus_are_unaffected(self) -> None:
        self._override("paused")
        other = next(o for o in await self.registry.list_offerings()
                     if o.provider_id == "jarvislabs" and override_key(o) != self.key and o.is_available
                     and o.available_quantity > 0 and o.pricing_type == PricingTypeEnum.ON_DEMAND)
        _, pick = await self.registry.select_offering(other.gpu_id, "jarvislabs", other.region)
        self.assertEqual(override_key(pick), override_key(other))
        self._override("available")
        _, spot_pick = await self.registry.select_offering(self.spot.gpu_id, "jarvislabs", self.key[2])
        self.assertEqual(override_key(spot_pick), self.key)

    async def test_an_override_matches_exact_ids_only(self) -> None:
        provider_id, gpu_id, region = self.key
        self.rows = [{"provider_id": provider_id, "gpu_id": gpu_id, "region": "other-region", "status": "paused"},
                     {"provider_id": "mock", "gpu_id": gpu_id, "region": region, "status": "paused"}]
        _, pick = await self.registry.select_offering(self.spot.gpu_id, "jarvislabs", region)
        self.assertEqual(override_key(pick), self.key)

    async def test_without_installed_overrides_nothing_is_blocked(self) -> None:
        self._override("paused")
        self.registry.set_capacity_overrides(None)
        _, pick = await self.registry.select_offering(self.spot.gpu_id, "jarvislabs", self.key[2])
        self.assertEqual(override_key(pick), self.key)


if __name__ == "__main__":
    unittest.main()
