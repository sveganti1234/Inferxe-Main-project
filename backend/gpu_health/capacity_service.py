"""
GPU Capacity Allocation Service
===============================
Reads and updates `public.gpu_capacity_overrides` and reads
`public.gpu_capacity_override_history` via Supabase PostgREST (`service_role`).
History rows are written automatically by the database trigger (migration 048).
"""

from __future__ import annotations

import logging
from typing import Any, Dict, List, Optional

import httpx

from providers.capacity_overrides import BLOCKING_STATUSES, SPOT_SUFFIX

logger = logging.getLogger("inferxe.gpu_health.capacity")

VALID_CAPACITY_STATUSES = frozenset({"available", "paused", "maintenance"})


class CapacityConflictError(Exception):
    """Raised on optimistic concurrency version mismatch (HTTP 409)."""


class CapacityValidationError(Exception):
    """Raised on invalid capacity override parameters (HTTP 400)."""


def _supabase_headers_and_base() -> tuple[Optional[str], Dict[str, str]]:
    try:
        from inference.supabase_config import get_supabase_settings

        settings = get_supabase_settings()
    except Exception:
        return None, {}
    base = f"{settings.url.rstrip('/')}/rest/v1"
    headers = {
        "apikey": settings.service_role_key,
        "Authorization": f"Bearer {settings.service_role_key}",
        "Content-Type": "application/json",
    }
    return base, headers


def normalize_base_gpu_id(gpu_id: str) -> str:
    clean = (gpu_id or "").strip()
    if clean.endswith(SPOT_SUFFIX):
        clean = clean[: -len(SPOT_SUFFIX)]
    return clean


def normalize_gpu_model_slug(gpu_model: str) -> str:
    """Deterministic slug for matching gpu_listings.gpu_model to gpu_id (preserves -spot)."""
    import re
    clean = (gpu_model or "").strip().lower()
    return re.sub(r"[^a-z0-9]+", "-", clean).strip("-")


def normalize_region(region: Optional[str]) -> str:
    """Normalize region for canonical comparison; NULL and whitespace-only map to ''."""
    return (region or "").strip().lower()


def canonical_offer_key(
    provider_id: Optional[str],
    gpu_id: str,
    region: Optional[str],
) -> tuple[Optional[str], str, str]:
    """Return canonical (provider_id, gpu_id, region) preserving None provider_id."""
    clean_provider = provider_id.strip() if isinstance(provider_id, str) and provider_id.strip() else None
    return (clean_provider, normalize_gpu_model_slug(gpu_id), normalize_region(region))


def list_capacity_overrides() -> List[Dict[str, Any]]:
    base, headers = _supabase_headers_and_base()
    if not base:
        return []
    try:
        resp = httpx.get(
            f"{base}/gpu_capacity_overrides",
            headers=headers,
            params={"select": "*", "order": "updated_at.desc"},
            timeout=5.0,
        )
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, list) else []
    except Exception as exc:
        logger.warning("Failed to list gpu_capacity_overrides: %s", type(exc).__name__)
        return []


def list_capacity_history(
    *,
    provider_id: Optional[str] = None,
    gpu_id: Optional[str] = None,
    region: Optional[str] = None,
    limit: int = 50,
    offset: int = 0,
) -> List[Dict[str, Any]]:
    base, headers = _supabase_headers_and_base()
    if not base:
        return []
    params: Dict[str, Any] = {
        "select": "*",
        "order": "changed_at.desc",
        "limit": max(1, min(limit, 500)),
        "offset": max(0, offset),
    }
    if provider_id:
        params["provider_id"] = f"eq.{provider_id.strip().lower()}"
    if gpu_id:
        params["gpu_id"] = f"eq.{normalize_base_gpu_id(gpu_id)}"
    if region:
        params["region"] = f"eq.{region.strip()}"
    try:
        resp = httpx.get(
            f"{base}/gpu_capacity_override_history",
            headers=headers,
            params=params,
            timeout=5.0,
        )
        resp.raise_for_status()
        data = resp.json()
        return data if isinstance(data, list) else []
    except Exception as exc:
        logger.warning("Failed to list gpu_capacity_override_history: %s", type(exc).__name__)
        return []


def upsert_capacity_override(
    *,
    provider_id: str,
    gpu_id: str,
    region: str,
    status: str,
    updated_by: str,
    reason: Optional[str] = None,
    expected_version: Optional[int] = None,
) -> Dict[str, Any]:
    clean_provider = (provider_id or "").strip().lower()
    clean_gpu = (gpu_id or "").strip()
    clean_region = (region or "").strip()
    clean_status = (status or "").strip().lower()
    clean_actor = (updated_by or "").strip() or "admin"

    if not clean_provider or not clean_gpu or not clean_region:
        raise CapacityValidationError("provider_id, gpu_id, and region are required.")
    if clean_gpu.endswith(SPOT_SUFFIX):
        raise CapacityValidationError("gpu_id must be the base GPU ID without '-spot'.")
    if clean_status not in VALID_CAPACITY_STATUSES:
        raise CapacityValidationError("status must be 'available', 'paused', or 'maintenance'.")

    if not provider_id or not provider_id.strip():
        raise ValueError("provider_id is required for gpu_capacity_overrides; NULL-provider platform listings use gpu_listings.status.")
    base, headers = _supabase_headers_and_base()
    if not base:
        raise RuntimeError("Supabase is not configured for gpu_capacity_overrides.")

    payload: Dict[str, Any] = {
        "provider_id": clean_provider,
        "gpu_id": clean_gpu,
        "region": clean_region,
        "status": clean_status,
        "reason": reason,
        "updated_by": clean_actor,
    }

    if expected_version is not None:
        patch_headers = {**headers, "Prefer": "return=representation"}
        resp = httpx.patch(
            f"{base}/gpu_capacity_overrides",
            headers=patch_headers,
            params={
                "provider_id": f"eq.{clean_provider}",
                "gpu_id": f"eq.{clean_gpu}",
                "region": f"eq.{clean_region}",
                "version": f"eq.{expected_version}",
            },
            json=payload,
            timeout=5.0,
        )
        resp.raise_for_status()
        rows = resp.json()
        if not rows:
            raise CapacityConflictError("Capacity override version conflict; refresh and retry.")
        return rows[0]

    upsert_headers = {**headers, "Prefer": "resolution=merge-duplicates,return=representation"}
    resp = httpx.post(
        f"{base}/gpu_capacity_overrides",
        headers=upsert_headers,
        params={"on_conflict": "provider_id,gpu_id,region"},
        json=payload,
        timeout=5.0,
    )
    resp.raise_for_status()
    rows = resp.json()
    return rows[0] if isinstance(rows, list) and rows else payload


def get_blocking_capacity_status(
    provider_id: Optional[str],
    gpu_id: Optional[str],
    region: Optional[str],
) -> Optional[str]:
    """Return 'paused' or 'maintenance' if the offer is blocked, else None."""
    if not provider_id or not gpu_id or not region:
        return None
    clean_provider = provider_id.strip().lower()
    clean_gpu = normalize_base_gpu_id(gpu_id)
    clean_region = region.strip()
    for row in list_capacity_overrides():
        if (
            str(row.get("provider_id", "")).strip().lower() == clean_provider
            and str(row.get("gpu_id", "")).strip() == clean_gpu
            and str(row.get("region", "")).strip() == clean_region
        ):
            st = str(row.get("status", "")).strip().lower()
            if st in BLOCKING_STATUSES:
                return st
    return None
