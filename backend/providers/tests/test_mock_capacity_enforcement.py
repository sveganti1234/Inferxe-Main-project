"""Focused Phase 3.2 tests for MockGpuProvider capacity enforcement & concurrency."""

import asyncio
from unittest.mock import patch

import pytest

from providers.base import ProviderCapacityUnavailableError
from providers.mock_adapter import MockGpuProvider
from providers.types import (
    GpuOffering,
    PricingTypeEnum,
    ProvisionRequest,
)


def _make_offer(gpu_id: str = "h100-sxm5", qty: int = 2, is_available: bool = True) -> GpuOffering:
    return GpuOffering(
        gpu_id=gpu_id,
        name="NVIDIA H100 SXM5",
        provider_id="mock",
        vram_gb=80,
        hourly_price_inr=330.0,
        hourly_price_usd=3.9,
        pricing_type=PricingTypeEnum.ON_DEMAND,
        region="in-south-1",
        available_quantity=qty,
        is_available=is_available,
        model="H100 SXM5",
        data_source="mock",
    )


def test_single_and_multiple_deployments_within_capacity_and_exhaustion() -> None:
    provider = MockGpuProvider()
    offer = _make_offer(qty=2)

    with (
        patch.object(provider, "list_offerings", return_value=[offer]),
        patch.object(MockGpuProvider, "_count_db_active_deployments", return_value=0),
    ):
        h1 = asyncio.run(provider.provision_instance(ProvisionRequest(deployment_id="dep-1", customer_id="cust-1", model_name="H100 SXM5", gpu_id="h100-sxm5")))
        h2 = asyncio.run(provider.provision_instance(ProvisionRequest(deployment_id="dep-2", customer_id="cust-1", model_name="H100 SXM5", gpu_id="h100-sxm5")))
        assert h1.provider_instance_id != h2.provider_instance_id

        with pytest.raises(ProviderCapacityUnavailableError, match="exhausted"):
            asyncio.run(provider.provision_instance(ProvisionRequest(deployment_id="dep-3", customer_id="cust-1", model_name="H100 SXM5", gpu_id="h100-sxm5")))

        # Terminate dep-1 -> capacity released; repeated terminate is idempotent
        assert asyncio.run(provider.terminate_instance(h1.provider_instance_id)) is True
        assert asyncio.run(provider.terminate_instance(h1.provider_instance_id)) is True

        h3 = asyncio.run(provider.provision_instance(ProvisionRequest(deployment_id="dep-3", customer_id="cust-1", model_name="H100 SXM5", gpu_id="h100-sxm5")))
        assert h3.gpu_id == "h100-sxm5"


def test_concurrent_deployments_never_exceed_capacity() -> None:
    provider = MockGpuProvider()
    offer = _make_offer(qty=2)

    async def _run_concurrent():
        reqs = [ProvisionRequest(deployment_id=f"conc-{i}", customer_id="cust-1", model_name="H100 SXM5", gpu_id="h100-sxm5") for i in range(5)]
        return await asyncio.gather(*(provider.provision_instance(r) for r in reqs), return_exceptions=True)

    with (
        patch.object(provider, "list_offerings", return_value=[offer]),
        patch.object(MockGpuProvider, "_count_db_active_deployments", return_value=0),
    ):
        results = asyncio.run(_run_concurrent())

    successes = [r for r in results if not isinstance(r, Exception)]
    failures = [r for r in results if isinstance(r, ProviderCapacityUnavailableError)]
    assert len(successes) == 2
    assert len(failures) == 3
