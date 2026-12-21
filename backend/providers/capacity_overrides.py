"""
Matching key for admin GPU capacity overrides (public.gpu_capacity_overrides, migration 048).

An override is keyed by the live adapter ids that ProviderRegistry.list_offerings / select_offering compare:
(offer.provider_id, base gpu_id, offer.region). A spot offer's gpu_id is '{base gpu_id}-spot' (adapter contract,
providers/tests/contract.py), so the suffix is removed and one override covers the on-demand and the spot offer.
The JSON catalogue (inference/catalog.py) uses other ids and is not matched.
"""

from __future__ import annotations

from typing import Tuple

from .types import GpuOffering, PricingTypeEnum

SPOT_SUFFIX = "-spot"


def override_key(offer: GpuOffering) -> Tuple[str, str, str]:
    gpu_id = offer.gpu_id
    if offer.pricing_type == PricingTypeEnum.SPOT and gpu_id.endswith(SPOT_SUFFIX):
        gpu_id = gpu_id[: -len(SPOT_SUFFIX)]
    return offer.provider_id, gpu_id, offer.region
