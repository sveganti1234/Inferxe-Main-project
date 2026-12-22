"""
Reusable Contract Tests for GPU Provider Adapters
=================================================
Every new GPU provider adapter can mix in ProviderContractTestMixin in its
unittest.IsolatedAsyncioTestCase suite to verify Inferxe framework compliance.
"""

from __future__ import annotations

import unittest
from typing import TYPE_CHECKING

from ..base import BaseGpuProvider, ProviderUnsupportedOperationError
from ..capabilities import ProviderCapability
from ..capacity_overrides import SPOT_SUFFIX
from ..types import GpuOffering, InstanceStatusEnum, PricingTypeEnum, ProvisionRequest


def assert_spot_offer_ids(tc: unittest.TestCase, offerings: "list[GpuOffering]") -> None:
    """Capacity overrides (migration 048) key a GPU by its on-demand gpu_id and match its spot offer by removing
    '-spot': every spot offer is '{base}-spot' with an on-demand offer 'base' in the same region, and no on-demand
    gpu_id ends in '-spot'."""
    on_demand = {(o.gpu_id, o.region) for o in offerings if o.pricing_type != PricingTypeEnum.SPOT}
    for offer in offerings:
        if offer.pricing_type == PricingTypeEnum.SPOT:
            tc.assertTrue(offer.gpu_id.endswith(SPOT_SUFFIX), f"spot offer {offer.gpu_id!r} must end in {SPOT_SUFFIX!r}")
            base = offer.gpu_id[: -len(SPOT_SUFFIX)]
            tc.assertIn((base, offer.region), on_demand,
                        f"spot offer {offer.gpu_id!r} has no on-demand offer {base!r} in region {offer.region!r}")
        else:
            tc.assertFalse(offer.gpu_id.endswith(SPOT_SUFFIX), f"on-demand offer {offer.gpu_id!r} ends in {SPOT_SUFFIX!r}")

if TYPE_CHECKING:
    _ContractBase = unittest.IsolatedAsyncioTestCase
else:
    _ContractBase = object


class ProviderContractTestMixin(_ContractBase):
    """Standard contract assertions every BaseGpuProvider adapter must satisfy."""

    provider: BaseGpuProvider
    contract_gpu_id: str = "l40s"

    async def _create_contract_provider(self) -> BaseGpuProvider:
        return self.provider

    def _build_contract_request(self, deployment_id: str = "11111111-1111-4111-8111-111111111111") -> ProvisionRequest:
        return ProvisionRequest(
            deployment_id=deployment_id,
            customer_id="contract-customer",
            gpu_id=self.contract_gpu_id,
            provider_id=self.provider.provider_id,
            model_name="Qwen/Qwen2.5-7B-Instruct",
        )

    async def test_contract_identity_and_capabilities(self) -> None:
        provider = await self._create_contract_provider()
        self.assertTrue(provider.provider_id)
        self.assertEqual(provider.provider_id, provider.provider_id.lower())
        self.assertTrue(provider.display_name)

        caps = provider.capabilities()
        self.assertIn(ProviderCapability.LIST_GPUS.value, caps)
        self.assertIn(ProviderCapability.LAUNCH_GPU.value, caps)
        self.assertIn(ProviderCapability.GET_INSTANCE_STATUS.value, caps)
        self.assertIn(ProviderCapability.CHECK_API_HEALTH.value, caps)

        health = await provider.check_api_health()
        self.assertEqual(health["provider_id"], provider.provider_id)
        self.assertIn(health["status"], {"connected", "missing_credentials", "unavailable"})

    async def test_contract_spot_offer_ids(self) -> None:
        provider = await self._create_contract_provider()
        assert_spot_offer_ids(self, await provider.list_offerings())

    async def test_contract_offerings_normalized(self) -> None:
        provider = await self._create_contract_provider()
        offerings = await provider.list_offerings()
        self.assertGreaterEqual(len(offerings), 1)
        for offer in offerings:
            self.assertEqual(offer.provider_id, provider.provider_id)
            self.assertGreaterEqual(offer.vram_gb, 0)
            self.assertTrue(offer.region)
            if offer.original_currency is not None:
                self.assertIn(offer.conversion_status, (None, "available", "unavailable"))
            if offer.conversion_status == "available":
                self.assertIsNotNone(offer.exchange_rate)
                assert offer.exchange_rate is not None
                self.assertGreater(offer.exchange_rate, 0)
                self.assertIsNotNone(offer.exchange_rate_timestamp)

        first = offerings[0]
        spec = await provider.get_gpu_spec(first.gpu_id)
        self.assertIsNotNone(spec)
        assert spec is not None
        self.assertEqual(spec.gpu_id, first.gpu_id)

        pricing = await provider.get_pricing(first.gpu_id)
        self.assertGreaterEqual(len(pricing), 1)

    async def test_contract_unknown_gpu_unavailable(self) -> None:
        provider = await self._create_contract_provider()
        self.assertFalse(await provider.check_availability("non-existent-gpu-model-9999"))

    async def test_contract_lifecycle_and_unsupported_ops(self) -> None:
        provider = await self._create_contract_provider()
        req = self._build_contract_request()
        handle = await provider.provision_instance(req)
        self.assertEqual(handle.provider_id, provider.provider_id)
        self.assertTrue(handle.provider_instance_id)

        status = await provider.get_instance_status(handle.provider_instance_id)
        self.assertEqual(status.provider_instance_id, handle.provider_instance_id)
        self.assertIsInstance(status.status, InstanceStatusEnum)

        if provider.supports_capability(ProviderCapability.PAUSE_GPU):
            self.assertTrue(await provider.pause_instance(handle.provider_instance_id))
            self.assertTrue(await provider.resume_instance(handle.provider_instance_id))
        else:
            with self.assertRaises(ProviderUnsupportedOperationError) as ctx:
                await provider.pause_instance(handle.provider_instance_id)
            payload = ctx.exception.to_response()
            self.assertEqual(payload["status"], "not_supported")
            self.assertFalse(payload["supported"])

        self.assertTrue(await provider.terminate_instance(handle.provider_instance_id))
