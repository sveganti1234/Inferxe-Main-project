"""
GPU Offering Normalization & Currency Conversion
================================================
Converts heterogeneous provider payloads into Inferxe's canonical GpuOffering model.

Core rules:
- Never invent missing hardware specifications (memory bandwidth, TFLOPS, architecture):
  use None when the provider or verified hardware entry does not supply them.
- Preserve exact upstream pricing (`original_price`, `original_currency`).
- Never use a hardcoded fallback exchange rate as if it were live market data.
- Support USD <-> INR conversion when an explicit configured/live FX quote and timestamp
  are supplied; otherwise mark `conversion_status="unavailable"` and leave target currency None.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Iterable, Optional

from .types import GpuOffering, PricingTypeEnum


@dataclass(frozen=True)
class ExchangeRateQuote:
    """Explicit USD -> INR exchange rate paired with an observation timestamp."""

    usd_to_inr: float
    timestamp: datetime
    source: str = "configured"


@dataclass(frozen=True)
class NormalizedPricing:
    """Converted + raw pricing tuple with audit metadata."""

    hourly_price_inr: Optional[float]
    hourly_price_usd: Optional[float]
    original_price: float
    original_currency: str
    conversion_status: str  # "available" | "unavailable"
    exchange_rate: Optional[float]
    exchange_rate_timestamp: Optional[datetime]


def load_configured_fx_quote() -> Optional[ExchangeRateQuote]:
    """
    Read an explicit USD -> INR rate from environment variables if configured.

    Returns None (never a hardcoded default rate) when INFERXE_USD_TO_INR_RATE
    is unset, invalid, or non-positive.
    """
    raw_rate = (os.getenv("INFERXE_USD_TO_INR_RATE") or "").strip()
    if not raw_rate:
        return None
    try:
        rate = float(raw_rate)
    except ValueError:
        return None
    if rate <= 0:
        return None

    raw_ts = (os.getenv("INFERXE_USD_TO_INR_UPDATED_AT") or "").strip()
    if raw_ts:
        try:
            parsed_ts = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
            if parsed_ts.tzinfo is None:
                parsed_ts = parsed_ts.replace(tzinfo=timezone.utc)
        except ValueError:
            parsed_ts = datetime.now(timezone.utc)
    else:
        parsed_ts = datetime.now(timezone.utc)

    return ExchangeRateQuote(usd_to_inr=rate, timestamp=parsed_ts, source="env")


def convert_currency(
    price: float,
    currency: str,
    *,
    fx_quote: Optional[ExchangeRateQuote] = None,
    paired_price_usd: Optional[float] = None,
    paired_price_inr: Optional[float] = None,
) -> NormalizedPricing:
    """
    Normalize GPU hourly pricing preserving upstream price/currency and applying FX
    conversion between USD and INR only when a valid exchange rate quote exists.
    """
    norm_currency = (currency or "USD").strip().upper()
    resolved_quote = fx_quote if fx_quote is not None else load_configured_fx_quote()

    inr_val: Optional[float] = paired_price_inr if paired_price_inr is not None else (price if norm_currency == "INR" else None)
    usd_val: Optional[float] = paired_price_usd if paired_price_usd is not None else (price if norm_currency == "USD" else None)

    if resolved_quote is not None and resolved_quote.usd_to_inr > 0:
        rate = float(resolved_quote.usd_to_inr)
        ts = resolved_quote.timestamp if resolved_quote.timestamp.tzinfo else resolved_quote.timestamp.replace(tzinfo=timezone.utc)
        if usd_val is not None and inr_val is None:
            inr_val = round(usd_val * rate, 2)
        elif inr_val is not None and usd_val is None:
            usd_val = round(inr_val / rate, 4)
        return NormalizedPricing(
            hourly_price_inr=inr_val,
            hourly_price_usd=usd_val,
            original_price=float(price),
            original_currency=norm_currency,
            conversion_status="available",
            exchange_rate=rate,
            exchange_rate_timestamp=ts,
        )

    # Without an explicit/live FX rate, mark conversion unavailable rather than inventing a rate.
    # Even if a provider gave both native currencies directly, track whether FX conversion was available.
    if usd_val is not None and inr_val is not None and usd_val > 0 and norm_currency in ("USD", "INR"):
        return NormalizedPricing(
            hourly_price_inr=inr_val,
            hourly_price_usd=usd_val,
            original_price=float(price),
            original_currency=norm_currency,
            conversion_status="unavailable",
            exchange_rate=None,
            exchange_rate_timestamp=None,
        )

    return NormalizedPricing(
        hourly_price_inr=inr_val,
        hourly_price_usd=usd_val,
        original_price=float(price),
        original_currency=norm_currency,
        conversion_status="unavailable",
        exchange_rate=None,
        exchange_rate_timestamp=None,
    )


def infer_gpu_vendor(name: str) -> str:
    """Detect hardware manufacturer from a GPU display name."""
    lowered = (name or "").lower()
    if any(tok in lowered for tok in ("nvidia", "h100", "h200", "a100", "l40", "l4", "rtx", "tesla", "v100", "a10", "a40", "b200", "gh200")):
        return "NVIDIA"
    if any(tok in lowered for tok in ("amd", "radeon", "instinct", "mi210", "mi250", "mi300")):
        return "AMD"
    if any(tok in lowered for tok in ("intel", "gaudi", "arc", "max ", "ponte vecchio")):
        return "Intel"
    return "Unknown"


def infer_runtime_family(vendor: str) -> Optional[str]:
    v = (vendor or "").strip().upper()
    if v == "NVIDIA":
        return "CUDA"
    if v == "AMD":
        return "ROCm"
    if v == "INTEL":
        return "oneAPI"
    return None


def canonical_gpu_id(name: str, *, suffix: str = "") -> str:
    """Normalize display GPU names (e.g. 'NVIDIA H100 80GB HBM3') into consistent lowercase slugs."""
    cleaned = re.sub(r"\(.*?\)", "", (name or "").lower())
    cleaned = re.sub(r"\b(nvidia|amd|intel|tensor\s+core|pcie|geforce|instinct|radeon)\b", "", cleaned)
    slug = re.sub(r"[^a-z0-9]+", "-", cleaned).strip("-") or "gpu"
    if suffix and not slug.endswith(f"-{suffix}"):
        return f"{slug}-{suffix}"
    return slug


def normalize_gpu_model_name(name: str, vendor: Optional[str] = None) -> str:
    """Extract clean human-readable GPU model string."""
    raw = (name or "").strip()
    if not raw:
        return "Unknown GPU"
    resolved_vendor = vendor or infer_gpu_vendor(raw)
    if resolved_vendor != "Unknown" and raw.lower().startswith(resolved_vendor.lower()):
        stripped = raw[len(resolved_vendor):].strip()
        return stripped or raw
    return raw


def normalize_gpu_offering(
    *,
    provider_id: str,
    raw_name: str,
    vram_gb: int,
    price: float,
    currency: str = "USD",
    region: str = "global",
    gpu_id: Optional[str] = None,
    provider_gpu_id: Optional[str] = None,
    vendor: Optional[str] = None,
    architecture: Optional[str] = None,
    memory_bandwidth_gbps: Optional[float] = None,
    tensor_tflops_fp16: Optional[float] = None,
    tensor_tflops_fp8: Optional[float] = None,
    compute_capability: Optional[str] = None,
    pricing_type: PricingTypeEnum = PricingTypeEnum.ON_DEMAND,
    available_quantity: int = 0,
    is_available: bool = True,
    paired_price_usd: Optional[float] = None,
    paired_price_inr: Optional[float] = None,
    fx_quote: Optional[ExchangeRateQuote] = None,
    capabilities: Optional[Iterable[str]] = None,
    supports_notebooks: Optional[bool] = None,
    data_source: str = "provider",
) -> GpuOffering:
    """
    Construct a normalized GpuOffering from heterogeneous upstream provider attributes
    without inventing missing hardware specs or hardcoding FX rates.
    """
    resolved_vendor = vendor or infer_gpu_vendor(raw_name)
    resolved_model = normalize_gpu_model_name(raw_name, resolved_vendor)
    resolved_gid = gpu_id or canonical_gpu_id(
        raw_name, suffix="spot" if pricing_type == PricingTypeEnum.SPOT else ""
    )
    pricing = convert_currency(
        price,
        currency,
        fx_quote=fx_quote,
        paired_price_usd=paired_price_usd,
        paired_price_inr=paired_price_inr,
    )
    return GpuOffering(
        gpu_id=resolved_gid,
        name=raw_name.strip(),
        provider_id=provider_id,
        vram_gb=max(0, vram_gb),
        memory_bandwidth_gbps=memory_bandwidth_gbps,
        architecture=architecture,
        tensor_tflops_fp16=tensor_tflops_fp16,
        tensor_tflops_fp8=tensor_tflops_fp8,
        hourly_price_inr=pricing.hourly_price_inr,
        hourly_price_usd=pricing.hourly_price_usd,
        pricing_type=pricing_type,
        region=region,
        available_quantity=max(0, available_quantity),
        is_available=is_available,
        supports_notebooks=supports_notebooks,
        vendor=resolved_vendor,
        model=resolved_model,
        provider_gpu_id=provider_gpu_id or resolved_gid,
        runtime_family=infer_runtime_family(resolved_vendor),
        compute_capability=compute_capability,
        original_price=pricing.original_price,
        original_currency=pricing.original_currency,
        conversion_status=pricing.conversion_status,
        exchange_rate=pricing.exchange_rate,
        exchange_rate_timestamp=pricing.exchange_rate_timestamp,
        capabilities=sorted(set(capabilities or [])),
        data_source=data_source,
    )
