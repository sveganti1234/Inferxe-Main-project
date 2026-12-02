"""
volume_throttle.py
==================
Per-credential request throttling for Persistent Volume Sync routes (P2c): a token bucket per
(route group, credential). API keys are throttled per key; Cognito users per user.

  group     default/min   routes
  list      60            GET /storage/volumes, GET /storage/volumes/{vid}/files
  commit    30            POST .../uploads/{uid}/commit
  abort     30            DELETE .../uploads/{uid}
  download  30            POST .../downloads
Override with INFERXE_VOLUME_THROTTLE_<GROUP>_PER_MINUTE (integer >= 1; invalid values keep the default).
Upload reservations are not throttled here: the database rate limits (migration 017) apply to them.

`throttled(access, group)` wraps an authentication dependency, so throttling runs only after authentication and
scope checks have passed: rejected credentials never consume tokens. Excess requests get 429 with Retry-After.
In-process state: correct for a single backend instance (Render today). With several instances each keeps its own
buckets, so the effective limit multiplies; move this to a shared store before scaling out.
"""

import logging
import math
import os
import threading
import time
from typing import Callable, Dict, List, Tuple

from fastapi import Depends

from inference.volume_auth import VolumeAPIError, VolumePrincipal

logger = logging.getLogger("inferxe.volume_throttle")

DEFAULT_PER_MINUTE: Dict[str, int] = {"list": 60, "commit": 30, "abort": 30, "download": 30}
MAX_TRACKED_BUCKETS = 10_000   # memory bound; idle buckets are pruned beyond this
IDLE_SECONDS = 600


class TokenBucketThrottle:
    """Thread-safe token buckets: capacity = per_minute, refilled continuously at per_minute / 60 per second."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._lock = threading.Lock()
        self._buckets: Dict[Tuple[str, str], List[float]] = {}  # key -> [tokens, last_refill, per_minute]

    def acquire(self, group: str, key: str, per_minute: int) -> int:
        """Take one token. Returns 0 when allowed, otherwise the seconds to wait (>= 1)."""
        now = self._clock()
        with self._lock:
            bucket = self._buckets.get((group, key))
            if bucket is None or bucket[2] != per_minute:
                bucket = [float(per_minute), now, per_minute]
            else:
                bucket[0] = min(float(per_minute), bucket[0] + (now - bucket[1]) * per_minute / 60.0)
                bucket[1] = now
            self._buckets[(group, key)] = bucket
            if len(self._buckets) > MAX_TRACKED_BUCKETS:
                self._prune(now)
            if bucket[0] >= 1.0:
                bucket[0] -= 1.0
                return 0
            return max(1, math.ceil((1.0 - bucket[0]) * 60.0 / per_minute - 1e-9))  # epsilon: float noise

    def _prune(self, now: float) -> None:
        stale = [k for k, b in self._buckets.items() if now - b[1] > IDLE_SECONDS]
        for k in stale:
            del self._buckets[k]

    def reset(self) -> None:
        with self._lock:
            self._buckets.clear()

    def __len__(self) -> int:
        return len(self._buckets)


_throttle = TokenBucketThrottle()


def reset_throttles() -> None:
    """Clear all buckets (tests)."""
    _throttle.reset()


def per_minute(group: str) -> int:
    name = f"INFERXE_VOLUME_THROTTLE_{group.upper()}_PER_MINUTE"
    raw = os.getenv(name, "").strip()
    if raw:
        try:
            value = int(raw)
            if value >= 1:
                return value
        except ValueError:
            pass
        logger.error("%s must be an integer >= 1; using the default.", name)
    return DEFAULT_PER_MINUTE[group]


def throttled(access_dependency: Callable[..., VolumePrincipal], group: str) -> Callable[..., VolumePrincipal]:
    """Wrap an authentication dependency with the group's throttle (applied after authentication and scope)."""
    if group not in DEFAULT_PER_MINUTE:
        raise ValueError(f"Unknown throttle group: {group}")

    def dependency(principal: VolumePrincipal = Depends(access_dependency)) -> VolumePrincipal:
        key = f"key:{principal.api_key_id}" if principal.auth_type == "api_key" else f"user:{principal.user_id}"
        wait = _throttle.acquire(group, key, per_minute(group))
        if wait:
            raise VolumeAPIError(429, "rate_limited", f"Too many {group} requests. Retry after {wait} seconds.",
                                 {"Retry-After": str(wait)})
        return principal

    return dependency
