"""
Admin GPU capacity overrides (public.gpu_capacity_overrides, migration 048): matching key and enforcement cache.

An override is keyed by the live adapter ids that ProviderRegistry.list_offerings / select_offering compare:
(offer.provider_id, base gpu_id, offer.region). A spot offer's gpu_id is '{base gpu_id}-spot' (adapter contract,
providers/tests/contract.py), so the suffix is removed and one override covers the on-demand and the spot offer.
The JSON catalogue (inference/catalog.py) uses other ids and is not matched.

The table is read through a loader the inference service installs (providers/ stays free of database code), like the
LLM catalogue in providers/llm_router.py. Only 'paused' and 'maintenance' rows block an offer; 'available' is the reset.
"""

from __future__ import annotations

import logging
import math
import time
from typing import Any, Callable, Dict, Iterable, List, Mapping, Tuple

from .types import GpuOffering, PricingTypeEnum

logger = logging.getLogger(__name__)

SPOT_SUFFIX = "-spot"
BLOCKING_STATUSES = frozenset({"paused", "maintenance"})
OVERRIDE_TTL_SECONDS = 30.0

OverrideKey = Tuple[str, str, str]


def override_key(offer: GpuOffering) -> OverrideKey:
    gpu_id = offer.gpu_id
    if offer.pricing_type == PricingTypeEnum.SPOT and gpu_id.endswith(SPOT_SUFFIX):
        gpu_id = gpu_id[: -len(SPOT_SUFFIX)]
    return offer.provider_id, gpu_id, offer.region


def blocking_overrides(rows: Iterable[Mapping[str, Any]]) -> Dict[OverrideKey, str]:
    """(provider_id, gpu_id, region) -> status for the rows that block an offer; malformed rows are skipped."""
    blocked: Dict[OverrideKey, str] = {}
    for row in rows:
        try:
            status = str(row["status"]).strip().lower()
            key = (str(row["provider_id"]).strip().lower(), str(row["gpu_id"]).strip(), str(row["region"]).strip())
        except (KeyError, TypeError):
            logger.error("Skipping an invalid gpu_capacity_overrides row.")
            continue
        if status in BLOCKING_STATUSES and all(key):
            blocked[key] = status
    return blocked


class CapacityOverrides:
    """Cached view of the blocking overrides. A failed read keeps the last good result; before the first good read
    (table missing before 048, or the database unreachable) nothing is blocked.

    shortcut: fail-open until the first successful read, and changes apply within OVERRIDE_TTL_SECONDS; a
    deployment still needs the database for its wallet hold, so an outage cannot sell a paused GPU by itself.
    """

    def __init__(self, loader: Callable[[], List[Mapping[str, Any]]], ttl_seconds: float = OVERRIDE_TTL_SECONDS,
                 clock: Callable[[], float] = time.monotonic) -> None:
        self._loader = loader
        self._ttl = ttl_seconds
        self._clock = clock
        self._blocked: Dict[OverrideKey, str] = {}
        self._fetched_at = -math.inf

    def blocked(self) -> Dict[OverrideKey, str]:
        now = self._clock()
        if now - self._fetched_at >= self._ttl:
            self._fetched_at = now
            try:
                self._blocked = blocking_overrides(self._loader() or [])
            except Exception as exc:  # noqa: BLE001 - table missing (048 not applied) or database down
                logger.warning("GPU capacity overrides unavailable (%s); keeping the last known overrides.",
                               type(exc).__name__)
        return self._blocked
