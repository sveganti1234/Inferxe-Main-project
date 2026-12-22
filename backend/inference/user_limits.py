"""Per-customer request rate limit set by administrators (user_access_policies.rate_limit, e.g. "120 RPM (...)").

It counts model requests in a rolling minute, per customer across all of their API keys and sessions.
The monthly spending limit is enforced by the database (migration 046), not here.

shortcut: counted per server process, so N processes allow up to N times the limit; use public.rate_limit_hit
(migration 017) when a service runs more than one instance.
"""

import json
import logging
import re
import threading
import time
import urllib.parse
from typing import Dict, Optional

from fastapi import HTTPException, status

from inference.supabase_config import SupabaseConfigurationError, get_supabase_settings
from llm_portal.throttle import MinuteBudget

logger = logging.getLogger("inferxe.user_limits")

POLICY_TTL_SECONDS = 60
_RPM = re.compile(r"\s*(\d[\d,]*)\s*RPM\b", re.IGNORECASE)


class _Entry:
    def __init__(self) -> None:
        self.checked_at: Optional[float] = None
        self.limit: Optional[int] = None
        self.budget = MinuteBudget()


_lock = threading.Lock()
_entries: Dict[str, _Entry] = {}


def parse_rpm(value: object) -> Optional[int]:
    """Requests per minute from the saved text, or None when it names no number ("Standard")."""
    match = _RPM.match(value) if isinstance(value, str) else None
    return int(match.group(1).replace(",", "")) if match else None


def _fetch_limit(user_id: str) -> Optional[int]:
    from inference.supabase_ssh_keys import _default_pooled_http_transport

    settings = get_supabase_settings()
    query = urllib.parse.urlencode({"select": "rate_limit", "user_id": f"eq.{user_id}"})
    code, _headers, body = _default_pooled_http_transport(
        "GET", f"{settings.rest_url('user_access_policies')}?{query}", settings.auth_headers(), None, 5.0)
    if code >= 400:
        raise RuntimeError(f"HTTP {code}")
    limits = [rpm for rpm in (parse_rpm(row.get("rate_limit")) for row in json.loads(body)) if rpm is not None]
    return min(limits, default=None)


def enforce_rate_limit(user_id: str) -> None:
    """Count one model request; HTTP 429 with Retry-After when the customer is over their limit.

    If the policy cannot be read, the last known limit stays in force (none for a customer not seen yet), so a
    database problem does not stop all inference."""
    if not user_id:
        return
    with _lock:
        entry = _entries.setdefault(user_id, _Entry())
    now = time.monotonic()
    if entry.checked_at is None or now - entry.checked_at >= POLICY_TTL_SECONDS:
        try:
            entry.limit = _fetch_limit(user_id)
        except SupabaseConfigurationError:
            pass  # no Supabase on this server: no policies to enforce
        except Exception as err:  # noqa: BLE001
            logger.error("Rate limit policy could not be read (%s).", type(err).__name__)
        entry.checked_at = now
    if entry.limit is None:
        return
    # A saved limit of 0 blocks every request.
    wait = entry.budget.acquire(entry.limit) if entry.limit > 0 else 60
    if wait:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"You have reached your account limit of {entry.limit} requests per minute. Try again in {wait} seconds.",
            headers={"Retry-After": str(wait)},
        )


def reset_rate_limits() -> None:
    """Forget cached policies and counts (tests)."""
    with _lock:
        _entries.clear()
