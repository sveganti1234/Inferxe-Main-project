"""
supabase_telemetry.py
=====================
Supabase REST API (PostgREST) repository for inference request usage and telemetry
(`inference_requests`) in Inferxe.

Security & architectural guarantees:
- Reads `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` exclusively from `backend/.env`
  via `inference.supabase_config`.
- Because `SUPABASE_SERVICE_ROLE_KEY` bypasses Supabase Row Level Security (RLS),
  every record stores verified tenant attribution (`user_id`, `organization_id`,
  `api_key_id`) derived strictly from the authenticated API key context, never
  from untrusted request payloads, and queries filter explicitly by `user_id`.
- Maps local Inferxe telemetry attributes onto the live Supabase `inference_requests`
  schema (`id`, `user_id`, `organization_id`, `api_key_id`, `deployment_id`,
  `model_name`, `provider_name`, `input_tokens`, `output_tokens`, `latency_ms`,
  `status`, `error_message`, `cost`, `created_at`):
    * `provider`          -> `provider_name`
    * `model`             -> `model_name`
    * `prompt_tokens`     -> `input_tokens`
    * `completion_tokens` -> `output_tokens`
    * `total_tokens`      -> derived (`input_tokens + output_tokens`), not stored in DB
- Never logs or persists raw API keys, Supabase credentials, JWTs, URLs,
  customer prompts, or generated model responses.
"""

import http.client
import json
import logging
import math
import re
import socket

import httpx2
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from typing import Any, Callable, Dict, List, Optional, Tuple, Union

from inference.supabase_config import (
    SupabaseConfigurationError,
    SupabaseSettings,
    get_supabase_settings,
)

logger = logging.getLogger("inferxe.supabase_telemetry")

# Exact columns verified against the live Supabase `inference_requests` schema (migration 033).
INFERENCE_REQUEST_COLUMNS = (
    "id,user_id,organization_id,api_key_id,deployment_id,"
    "model_name,provider_name,input_tokens,output_tokens,"
    "latency_ms,status,error_message,cost,created_at,"
    "requested_model,request_group_id,attempt_no,route,"
    "input_cost,output_cost,currency,usd_inr_rate,"
    "client_request_id,reservation_id,wallet_transaction_id"
)

# Must equal the inference_requests status CHECK (pending, success, failed, interrupted, not_started); a timeout is recorded as failed.
# interrupted / not_started need migration 030 (status check widened); they are written only by wallet billing.
VALID_TELEMETRY_STATUSES = frozenset({"pending", "success", "failed", "interrupted", "not_started"})
INT32_MAX = 2_147_483_647
INT16_MAX = 32_767
_CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")

TRUSTED_HTTP_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
TRUSTED_TELEMETRY_RESOURCES = frozenset({"inference_requests", "routing_decisions", "llm_model_endpoints",
                                         "gpu_capacity_overrides"})
_SAFE_ERROR_CODE_RE = re.compile(r"^[A-Za-z0-9_]{1,32}$")
_HEX_TOKEN_RE = re.compile(r"^[0-9a-fA-F]{32,}$")

_SENSITIVE_ERROR_PATTERNS = (
    re.compile(r"(?:https?|postgres(?:ql)?)://[^\s\"'<>]+", re.IGNORECASE),
    re.compile(r"\b(?:sb_secret|sbp|sb_publishable)_[A-Za-z0-9._-]+\b"),
    re.compile(r"\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\b"),
    re.compile(r"\binf_(?:live|test)_[A-Za-z0-9_-]+\b"),
    re.compile(r"\bnvapi-[A-Za-z0-9._-]+\b"),
    re.compile(r"\b(?:Bearer|Basic)\s+[A-Za-z0-9+/=._-]+\b", re.IGNORECASE),
    re.compile(r"\b(?:apikey|api[-_]?key|secret[-_]?key|service[-_]?role[-_]?key|password|passwd|pwd)\s*[:=]\s*[^\s,;\"'<>]+", re.IGNORECASE),
    re.compile(r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"),
)

TransportCallable = Callable[
    [str, str, Dict[str, str], Optional[bytes], float],
    Tuple[int, Dict[str, str], bytes],
]


class SupabaseTelemetryError(RuntimeError):
    """Base error raised for sanitized Supabase telemetry repository failures."""


class SupabaseTelemetryServiceUnavailableError(SupabaseTelemetryError):
    """Raised when Supabase is unreachable, misconfigured, timed out, or returns 5xx."""


class SupabaseTelemetryValidationError(SupabaseTelemetryError):
    """Raised for invalid telemetry inputs or foreign-key precondition violations."""


class SupabaseTelemetryConflictError(SupabaseTelemetryValidationError):
    """Raised when inserting a duplicate inference telemetry request ID."""


class SupabaseTelemetrySchemaError(SupabaseTelemetryValidationError):
    """Raised when the table lacks a column the request names (PGRST204 in a payload, 42703 in a select or filter)."""


# Migration 023 adds the detail columns below and 030 the billing links. Until a request proves one missing they are
# all used; after that the process works without both sets.
# shortcut: rechecked only on restart, so restart the service after applying 023 and 030.
DETAIL_COLUMNS = ("requested_model", "request_group_id", "attempt_no", "route", "input_cost", "output_cost", "currency", "usd_inr_rate")
BILLING_LINK_COLUMNS = ("client_request_id", "reservation_id", "wallet_transaction_id")
BASE_INFERENCE_REQUEST_COLUMNS = ",".join(
    c for c in INFERENCE_REQUEST_COLUMNS.split(",") if c not in DETAIL_COLUMNS + BILLING_LINK_COLUMNS
)
_detail_columns_available = {"value": True}


def sanitize_diagnostic_text(text: Any, max_len: int = 240) -> str:
    """Scrub URLs, credentials, control characters, and cap length safely."""
    cleaned = re.sub(r"[\r\n\t]+", " ", str(text or "")).strip()
    for pattern in _SENSITIVE_ERROR_PATTERNS:
        cleaned = pattern.sub("[REDACTED]", cleaned)
    return cleaned[:max_len]


def normalize_telemetry_status(raw_status: Any) -> str:
    """Normalize a telemetry status string safely using strip and lowercase."""
    if not isinstance(raw_status, str):
        return "failed"
    normalized = raw_status.strip().lower()
    return normalized or "failed"


def parse_supabase_timestamp(value: Any) -> Optional[datetime]:
    """Parse an ISO-8601 timestamp returned by PostgREST into a timezone-aware UTC datetime."""
    if value is None:
        return None
    if isinstance(value, bool) or isinstance(value, (int, float, list, dict)):
        raise ValueError("Unsupported timestamp type returned from Supabase.")
    if isinstance(value, datetime):
        return value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
    if not isinstance(value, str):
        raise ValueError("Unsupported timestamp value returned from Supabase.")
    text = value.strip()
    if not text:
        return None
    if text.endswith("Z") or text.endswith("z"):
        text = text[:-1] + "+00:00"
    parsed = datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def _parse_optional_uuid(value: Any) -> Optional[uuid.UUID]:
    if value is None or value == "":
        return None
    if isinstance(value, uuid.UUID):
        return value
    if not isinstance(value, str):
        raise ValueError("Malformed UUID value.")
    return uuid.UUID(value.strip())


def _coerce_non_negative_int(
    value: Any,
    *,
    field_name: str,
    allow_none: bool = False,
    max_value: Optional[int] = None,
) -> Optional[int]:
    if value is None:
        if allow_none:
            return None
        return 0
    if isinstance(value, bool) or not isinstance(value, int):
        raise SupabaseTelemetryValidationError(f"{field_name} must be a non-negative integer.")
    if value < 0:
        raise SupabaseTelemetryValidationError(f"{field_name} cannot be negative.")
    if max_value is not None and value > max_value:
        return max_value
    return value


def _coerce_non_negative_cost(value: Any, *, field_name: str = "cost") -> float:
    if value is None:
        return 0.0
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal, str)):
        raise SupabaseTelemetryValidationError(f"{field_name} must be a non-negative finite number.")
    if isinstance(value, str) and not value.strip():
        return 0.0
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        raise SupabaseTelemetryValidationError(f"{field_name} must be a finite number.")
    try:
        dec = Decimal(str(value).strip()) if isinstance(value, str) else Decimal(str(value))
    except (InvalidOperation, ValueError) as dec_err:
        raise SupabaseTelemetryValidationError(f"{field_name} must be a valid numeric value.") from dec_err
    if not dec.is_finite() or dec < Decimal("0"):
        raise SupabaseTelemetryValidationError(f"{field_name} cannot be negative or non-finite.")
    rounded = dec.quantize(Decimal("0.00000001"), rounding=ROUND_HALF_UP)
    return float(rounded)


def _coerce_optional_non_negative_cost(value: Any, *, field_name: str) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, str) and not value.strip():
        return None
    return _coerce_non_negative_cost(value, field_name=field_name)


def _coerce_optional_currency(value: Any) -> Optional[str]:
    if value is None:
        return None
    if not isinstance(value, str):
        raise SupabaseTelemetryValidationError("currency must be a 3-letter ISO currency code.")
    clean = value.strip().upper()
    if not clean:
        return None
    if not _CURRENCY_RE.fullmatch(clean):
        raise SupabaseTelemetryValidationError("currency must be a 3-letter uppercase ISO currency code.")
    return clean


def _coerce_optional_positive_rate(value: Any, *, field_name: str = "usd_inr_rate") -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, str) and not value.strip():
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal, str)):
        raise SupabaseTelemetryValidationError(f"{field_name} must be a positive finite number.")
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        raise SupabaseTelemetryValidationError(f"{field_name} must be a finite number.")
    try:
        dec = Decimal(str(value).strip()) if isinstance(value, str) else Decimal(str(value))
    except (InvalidOperation, ValueError) as dec_err:
        raise SupabaseTelemetryValidationError(f"{field_name} must be a valid numeric value.") from dec_err
    if not dec.is_finite() or dec <= Decimal("0"):
        raise SupabaseTelemetryValidationError(f"{field_name} must be greater than zero.")
    return float(dec.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP))


def _coerce_optional_bounded_text(
    value: Any,
    *,
    field_name: str,
    max_len: int,
    forbid_control: bool = False,
) -> Optional[str]:
    if value is None:
        return None
    if not isinstance(value, str):
        raise SupabaseTelemetryValidationError(f"{field_name} must be a string.")
    if forbid_control and _CONTROL_CHAR_RE.search(value):
        raise SupabaseTelemetryValidationError(f"{field_name} contains invalid control characters.")
    clean = value.strip()
    if not clean:
        return None
    if len(clean) > max_len:
        raise SupabaseTelemetryValidationError(f"{field_name} exceeds maximum length of {max_len}.")
    return clean


def calculate_inference_cost(
    *,
    model_name: Optional[str],
    input_tokens: int,
    output_tokens: int,
    explicit_cost: Optional[Union[int, float, Decimal, str]] = None,
) -> float:
    """
    Compute non-negative numeric cost for an inference execution.

    Inferxe currently does not configure per-model retail token pricing in the
    inference service; unless `explicit_cost` is supplied by an upstream pricing
    source, telemetry stores `0.0` matching Supabase's `numeric NOT NULL DEFAULT 0`.
    """
    _coerce_non_negative_int(input_tokens, field_name="input_tokens")
    _coerce_non_negative_int(output_tokens, field_name="output_tokens")
    _ = model_name  # Reserved for future per-model pricing lookup
    if explicit_cost is None:
        return 0.0
    return _coerce_non_negative_cost(explicit_cost)


def _validated_detail(
    *,
    requested_model: Optional[str],
    request_group_id: Optional[Union[str, uuid.UUID]],
    attempt_no: Optional[int],
    route: Optional[str],
    input_cost: Any,
    output_cost: Any,
    currency: Optional[str],
    usd_inr_rate: Any,
) -> Dict[str, Any]:
    """The migration-023 columns that were given, validated like the columns they sit next to."""
    detail: Dict[str, Any] = {}
    if requested_model is not None:
        clean = sanitize_diagnostic_text(requested_model, max_len=200)
        if clean:
            detail["requested_model"] = clean
    if request_group_id is not None:
        try:
            detail["request_group_id"] = str(request_group_id if isinstance(request_group_id, uuid.UUID) else uuid.UUID(str(request_group_id)))
        except (ValueError, TypeError) as err:
            raise SupabaseTelemetryValidationError("request_group_id must be a UUID.") from err
    if attempt_no is not None:
        if isinstance(attempt_no, bool) or not isinstance(attempt_no, int) or not 1 <= attempt_no <= 32767:
            raise SupabaseTelemetryValidationError("attempt_no must be a whole number from 1.")
        detail["attempt_no"] = attempt_no
    if route is not None:
        clean = sanitize_diagnostic_text(route, max_len=32)
        if clean:
            detail["route"] = clean
    if input_cost is not None:
        detail["input_cost"] = _coerce_non_negative_cost(input_cost)
    if output_cost is not None:
        detail["output_cost"] = _coerce_non_negative_cost(output_cost)
    if currency is not None:
        if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{3}", currency):
            raise SupabaseTelemetryValidationError("currency must be a three-letter ISO code.")
        detail["currency"] = currency
    if usd_inr_rate is not None:
        detail["usd_inr_rate"] = _coerce_optional_positive_rate(usd_inr_rate)
    return detail


def _default_urllib_transport(
    method: str,
    url: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    timeout: float,
) -> Tuple[int, Dict[str, str], bytes]:
    """Execute an HTTPS/HTTP request using stdlib `urllib.request` with explicit timeout."""
    req = urllib.request.Request(url=url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, resp_headers, resp.read()
    except urllib.error.HTTPError as http_err:
        err_headers = {k.lower(): v for k, v in http_err.headers.items()} if http_err.headers else {}
        try:
            err_body = http_err.read()
        finally:
            http_err.close()
        return http_err.code, err_headers, err_body



def _default_pooled_transport(
    method: str,
    url: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    timeout: float,
) -> Tuple[int, Dict[str, str], bytes]:
    """Default transport: the shared keep-alive httpx pool (also used by the SSH-key repository).

    The stdlib urllib transport above opened a new connection (TCP + TLS handshake) for every
    Supabase call; it stays available for callers that pass it explicitly.
    """
    from inference.supabase_ssh_keys import _default_pooled_http_transport  # lazy: avoids import coupling

    return _default_pooled_http_transport(method, url, headers, body, timeout)

@dataclass
class SupabaseInferenceTelemetryRecord:
    """Normalized domain representation of a Supabase `inference_requests` row (migration 033)."""

    id: uuid.UUID
    user_id: str
    organization_id: Optional[uuid.UUID] = None
    api_key_id: Optional[uuid.UUID] = None
    deployment_id: Optional[uuid.UUID] = None
    model_name: Optional[str] = None
    provider_name: Optional[str] = None
    input_tokens: int = 0
    output_tokens: int = 0
    latency_ms: Optional[int] = None
    status: str = "pending"
    error_message: Optional[str] = None
    cost: float = 0.0
    created_at: Optional[datetime] = None
    requested_model: Optional[str] = None
    request_group_id: Optional[uuid.UUID] = None
    attempt_no: Optional[int] = None
    route: Optional[str] = None
    input_cost: Optional[float] = None
    output_cost: Optional[float] = None
    currency: Optional[str] = None
    usd_inr_rate: Optional[float] = None
    client_request_id: Optional[str] = None
    reservation_id: Optional[uuid.UUID] = None
    wallet_transaction_id: Optional[uuid.UUID] = None

    def __post_init__(self) -> None:
        self.status = normalize_telemetry_status(self.status)

    @property
    def total_tokens(self) -> int:
        """Derived total tokens (`input_tokens + output_tokens`) for parity with local usage info."""
        return self.input_tokens + self.output_tokens

    @classmethod
    def from_row(cls, row: Dict[str, Any]) -> "SupabaseInferenceTelemetryRecord":
        if not isinstance(row, dict):
            raise SupabaseTelemetryServiceUnavailableError(
                "Received malformed inference telemetry record from Supabase."
            )

        raw_id = row.get("id")
        if not isinstance(raw_id, (str, uuid.UUID)) or not str(raw_id).strip():
            raise SupabaseTelemetryServiceUnavailableError(
                "Received malformed inference telemetry record from Supabase."
            )

        raw_user_id = row.get("user_id")
        if not isinstance(raw_user_id, str) or not raw_user_id.strip():
            raise SupabaseTelemetryServiceUnavailableError(
                "Received malformed inference telemetry record from Supabase."
            )

        for str_field in ("model_name", "provider_name", "error_message", "status", "requested_model", "route", "currency", "client_request_id"):
            val = row.get(str_field)
            if val is not None and not isinstance(val, str):
                raise SupabaseTelemetryServiceUnavailableError(
                    "Received malformed inference telemetry record from Supabase."
                )

        try:
            record_uuid = raw_id if isinstance(raw_id, uuid.UUID) else uuid.UUID(raw_id.strip())
            org_uuid = _parse_optional_uuid(row.get("organization_id"))
            key_uuid = _parse_optional_uuid(row.get("api_key_id"))
            deployment_uuid = _parse_optional_uuid(row.get("deployment_id"))
            group_uuid = _parse_optional_uuid(row.get("request_group_id"))
            res_uuid = _parse_optional_uuid(row.get("reservation_id"))
            tx_uuid = _parse_optional_uuid(row.get("wallet_transaction_id"))
            created_at = parse_supabase_timestamp(row.get("created_at"))
            in_tokens = _coerce_non_negative_int(row.get("input_tokens", 0), field_name="input_tokens")
            out_tokens = _coerce_non_negative_int(row.get("output_tokens", 0), field_name="output_tokens")
            lat_ms = _coerce_non_negative_int(
                row.get("latency_ms"),
                field_name="latency_ms",
                allow_none=True,
                max_value=INT32_MAX,
            )
            attempt_val = _coerce_non_negative_int(
                row.get("attempt_no"),
                field_name="attempt_no",
                allow_none=True,
                max_value=INT16_MAX,
            )
            parsed_cost = _coerce_non_negative_cost(row.get("cost", 0.0))
            parsed_in_cost = _coerce_optional_non_negative_cost(row.get("input_cost"), field_name="input_cost")
            parsed_out_cost = _coerce_optional_non_negative_cost(row.get("output_cost"), field_name="output_cost")
            parsed_rate = _coerce_optional_positive_rate(row.get("usd_inr_rate"))
            parsed_currency = _coerce_optional_currency(row.get("currency"))
        except (ValueError, TypeError, SupabaseTelemetryValidationError) as parse_err:
            logger.warning(
                "Malformed inference telemetry record received from Supabase (%s).",
                type(parse_err).__name__,
            )
            raise SupabaseTelemetryServiceUnavailableError(
                "Received malformed inference telemetry record from Supabase."
            ) from parse_err

        raw_err = row.get("error_message")
        sanitized_err = sanitize_diagnostic_text(raw_err, max_len=500) or None if isinstance(raw_err, str) else None

        return cls(
            id=record_uuid,
            user_id=raw_user_id.strip(),
            organization_id=org_uuid,
            api_key_id=key_uuid,
            deployment_id=deployment_uuid,
            model_name=(row.get("model_name") or "").strip() or None,
            provider_name=(row.get("provider_name") or "").strip() or None,
            input_tokens=in_tokens if in_tokens is not None else 0,
            output_tokens=out_tokens if out_tokens is not None else 0,
            latency_ms=lat_ms,
            status=normalize_telemetry_status(row.get("status")),
            error_message=sanitized_err,
            cost=parsed_cost,
            created_at=created_at,
            requested_model=(row.get("requested_model") or "").strip() or None,
            request_group_id=group_uuid,
            attempt_no=attempt_val,
            route=(row.get("route") or "").strip() or None,
            input_cost=parsed_in_cost,
            output_cost=parsed_out_cost,
            currency=parsed_currency,
            usd_inr_rate=parsed_rate,
            client_request_id=(row.get("client_request_id") or "").strip() or None,
            reservation_id=res_uuid,
            wallet_transaction_id=tx_uuid,
        )


def _trusted_log_method(method: Any) -> str:
    candidate = method.strip().upper() if isinstance(method, str) else ""
    return candidate if candidate in TRUSTED_HTTP_METHODS else "UNKNOWN"


def _trusted_log_resource(resource: Any) -> str:
    candidate = resource.strip() if isinstance(resource, str) else ""
    return candidate if candidate in TRUSTED_TELEMETRY_RESOURCES else "unknown_resource"


def _sanitize_error_code(raw_code: Any) -> Optional[str]:
    """Validate and return only safe PostgreSQL SQLSTATE or PostgREST error codes."""
    if not isinstance(raw_code, str):
        return None
    scrubbed = sanitize_diagnostic_text(raw_code, max_len=32).strip()
    if not scrubbed or _HEX_TOKEN_RE.fullmatch(scrubbed):
        return None
    if _SAFE_ERROR_CODE_RE.fullmatch(scrubbed):
        return scrubbed
    return None


def _safe_upstream_diagnostic_label(status_code: int, body: bytes) -> str:
    """Derive a fixed, non-content operational classification for 5xx upstream responses."""
    if status_code == 502:
        status_label = "bad_gateway"
    elif status_code == 503:
        status_label = "service_unavailable"
    elif status_code == 504:
        status_label = "gateway_timeout"
    elif status_code == 500:
        status_label = "internal_server_error"
    else:
        status_label = "upstream_server_error"

    if not body or not body.strip():
        return f"{status_label}_empty_body"
    try:
        payload = json.loads(body.decode("utf-8", errors="replace"))
        if isinstance(payload, dict):
            return f"{status_label}_json_error"
        return f"{status_label}_json_payload"
    except Exception:
        return f"{status_label}_non_json_error"


def _extract_sanitized_supabase_error(
    status_code: int, body: bytes
) -> Tuple[Optional[str], str, str]:
    """
    Parse PostgREST error payload safely into sanitized in-memory classification fields
    without extracting `hint` or exposing secret keys, URLs, or full SQL dumps.
    """
    _ = status_code
    code: Optional[str] = None
    message = ""
    details = ""
    if body:
        try:
            payload = json.loads(body.decode("utf-8", errors="replace"))
            if isinstance(payload, dict):
                code = _sanitize_error_code(payload.get("code"))
                if isinstance(payload.get("message"), str) and payload["message"].strip():
                    message = sanitize_diagnostic_text(payload["message"])
                if isinstance(payload.get("details"), str) and payload["details"].strip():
                    details = sanitize_diagnostic_text(payload["details"])
        except Exception:
            pass
    return code, message, details


class SupabaseTelemetryRepository:
    """
    Repository encapsulating PostgREST telemetry persistence and tenant-scoped queries
    against the Supabase `inference_requests` table.
    """

    def __init__(
        self,
        settings: Optional[SupabaseSettings] = None,
        timeout: float = 10.0,
        transport: Optional[TransportCallable] = None,
    ) -> None:
        self._settings = settings
        self.timeout = float(timeout)
        self._transport = transport or _default_pooled_transport

    def _get_settings(self) -> SupabaseSettings:
        if self._settings is not None:
            return self._settings
        try:
            return get_supabase_settings()
        except SupabaseConfigurationError as cfg_err:
            logger.error("Supabase telemetry repository configuration invalid: %s", type(cfg_err).__name__)
            raise SupabaseTelemetryServiceUnavailableError(
                "Telemetry database service is not configured."
            ) from cfg_err

    def _request_json(
        self,
        method: str,
        resource: str,
        query_params: Optional[Dict[str, str]] = None,
        payload: Optional[Dict[str, Any]] = None,
        prefer: Optional[str] = None,
    ) -> Any:
        safe_method = _trusted_log_method(method)
        safe_resource = _trusted_log_resource(resource)
        settings = self._get_settings()
        base_url = settings.rest_url(resource)
        if query_params:
            encoded_qs = urllib.parse.urlencode(query_params, safe=".,()")
            url = f"{base_url}?{encoded_qs}"
        else:
            url = base_url

        extra_headers: Dict[str, str] = {}
        if prefer:
            extra_headers["Prefer"] = prefer
        headers = settings.auth_headers(extra_headers=extra_headers)
        body_bytes = json.dumps(payload).encode("utf-8") if payload is not None else None

        try:
            status_code, _resp_headers, resp_body = self._transport(
                method, url, headers, body_bytes, self.timeout
            )
        except (TimeoutError, socket.timeout, httpx2.TimeoutException) as timeout_err:
            logger.error("Supabase REST %s %s timed out after %.1fs.", safe_method, safe_resource, self.timeout)
            raise SupabaseTelemetryServiceUnavailableError(
                "Telemetry database request timed out."
            ) from timeout_err
        except urllib.error.URLError as conn_err:
            logger.error(
                "Supabase REST %s %s connection error (%s).",
                safe_method,
                safe_resource,
                type(conn_err.reason).__name__ if getattr(conn_err, "reason", None) else type(conn_err).__name__,
            )
            raise SupabaseTelemetryServiceUnavailableError(
                "Telemetry database is temporarily unavailable."
            ) from conn_err
        except (http.client.HTTPException, httpx2.HTTPError) as http_err:
            logger.error("Supabase REST %s %s protocol error (%s).", safe_method, safe_resource, type(http_err).__name__)
            raise SupabaseTelemetryServiceUnavailableError(
                "Telemetry database communication failed."
            ) from http_err
        except (OSError, ValueError) as net_err:
            logger.error("Supabase REST %s %s transport error (%s).", safe_method, safe_resource, type(net_err).__name__)
            raise SupabaseTelemetryServiceUnavailableError(
                "Telemetry database is temporarily unavailable."
            ) from net_err

        if status_code >= 500:
            pg_code, _safe_msg, _safe_details = _extract_sanitized_supabase_error(status_code, resp_body)
            diag_label = _safe_upstream_diagnostic_label(status_code, resp_body)
            logger.error(
                "Supabase REST %s %s failed (status=%s, code=%s, diag=%s).",
                safe_method,
                safe_resource,
                status_code,
                pg_code,
                diag_label,
            )
            raise SupabaseTelemetryServiceUnavailableError(
                "Telemetry database returned an upstream error."
            )

        if status_code >= 400:
            pg_code, safe_msg, safe_details = _extract_sanitized_supabase_error(status_code, resp_body)
            logger.warning(
                "Supabase REST %s %s rejected (status=%s, code=%s).",
                safe_method,
                safe_resource,
                status_code,
                pg_code,
            )
            if pg_code == "23503":
                fk_context = f"{safe_msg} {safe_details}".lower()
                if "inference_requests_user_id_fkey" in fk_context or (
                    "(user_id)" in fk_context and "profiles" in fk_context
                ):
                    raise SupabaseTelemetryValidationError(
                        "Customer profile must exist before recording inference telemetry."
                    )
                if "inference_requests_api_key_id_fkey" in fk_context or (
                    "(api_key_id)" in fk_context and "api_keys" in fk_context
                ):
                    raise SupabaseTelemetryValidationError(
                        "Referenced API key record does not exist in Supabase."
                    )
                if "inference_requests_organization_id_fkey" in fk_context or "organizations" in fk_context:
                    raise SupabaseTelemetryValidationError(
                        "Referenced organization record does not exist in Supabase."
                    )
                if "inference_requests_deployment_id_fkey" in fk_context or "deployments" in fk_context:
                    raise SupabaseTelemetryValidationError(
                        "Referenced deployment record does not exist in Supabase."
                    )
                if "inference_requests_reservation_id_fkey" in fk_context or "wallet_reservations" in fk_context:
                    raise SupabaseTelemetryValidationError(
                        "Referenced wallet reservation does not exist in Supabase."
                    )
                if "inference_requests_wallet_transaction_id_fkey" in fk_context or "wallet_transactions" in fk_context:
                    raise SupabaseTelemetryValidationError(
                        "Referenced wallet transaction does not exist in Supabase."
                    )
                raise SupabaseTelemetryValidationError(
                    "Telemetry record references a missing prerequisite record."
                )
            if pg_code in ("PGRST204", "42703"):
                raise SupabaseTelemetrySchemaError("Telemetry table is missing a column (a migration is not applied).")
            if pg_code == "IXR04":
                raise SupabaseTelemetryConflictError(
                    "Telemetry reservation or wallet transaction link is immutable once set."
                )
            if pg_code in ("IXR01", "IXR02", "IXR03"):
                raise SupabaseTelemetryValidationError(
                    "Telemetry billing link failed ownership or settlement validation."
                )
            if pg_code == "23505" or status_code == 409:
                conflict_ctx = f"{safe_msg} {safe_details}".lower()
                if "client_request" in conflict_ctx:
                    raise SupabaseTelemetryConflictError(
                        "Inference telemetry record already exists for this client request ID and attempt."
                    )
                if "wallet_transaction" in conflict_ctx:
                    raise SupabaseTelemetryConflictError(
                        "Wallet transaction is already linked to another inference telemetry record."
                    )
                raise SupabaseTelemetryConflictError(
                    "Inference telemetry record already exists for this request ID."
                )
            if status_code in (401, 403):
                raise SupabaseTelemetryServiceUnavailableError(
                    "Telemetry database authentication failed."
                )
            if status_code == 400 or pg_code in ("22P02", "23502", "23514"):
                raise SupabaseTelemetryValidationError("Invalid inference telemetry payload parameters.")
            raise SupabaseTelemetryError("Telemetry database rejected the request.")

        if not resp_body:
            return None

        try:
            return json.loads(resp_body.decode("utf-8"))
        except Exception as json_err:
            logger.error(
                "Supabase REST %s %s returned invalid JSON (%s).",
                safe_method,
                safe_resource,
                type(json_err).__name__,
            )
            raise SupabaseTelemetryServiceUnavailableError(
                "Received invalid response from telemetry database."
            ) from json_err

    def _inference_requests_json(
        self,
        method: str,
        query_params: Optional[Dict[str, str]] = None,
        payload: Optional[Dict[str, Any]] = None,
        prefer: Optional[str] = None,
    ) -> Any:
        """Read or write inference_requests, without the 023/030 columns where those migrations are not applied."""
        if _detail_columns_available["value"]:
            try:
                return self._request_json(
                    method, "inference_requests",
                    query_params={**(query_params or {}), "select": INFERENCE_REQUEST_COLUMNS},
                    payload=payload, prefer=prefer,
                )
            except SupabaseTelemetrySchemaError:
                _detail_columns_available["value"] = False
                logger.warning("inference_requests lacks detail or billing columns (migrations 023, 030); continuing without them.")
        if payload is not None:
            links = {k: payload[k] for k in BILLING_LINK_COLUMNS if k in payload}
            if links:  # the table cannot hold them, so the log keeps the debit traceable to its request
                logger.warning("Inference request %s saved without its billing links: %s", payload.get("id"), links)
            payload = {k: v for k, v in payload.items() if k not in DETAIL_COLUMNS + BILLING_LINK_COLUMNS}
            if payload.get("status") in ("interrupted", "not_started"):
                payload["status"] = "failed"  # the status CHECK allows these two only after migration 030
        return self._request_json(
            method, "inference_requests",
            query_params={**(query_params or {}), "select": BASE_INFERENCE_REQUEST_COLUMNS},
            payload=payload, prefer=prefer,
        )

    def record_inference_request(
        self,
        *,
        user_id: str,
        model_name: str,
        provider_name: str = "nvidia",
        input_tokens: int = 0,
        output_tokens: int = 0,
        latency_ms: Optional[int] = None,
        status: str = "success",
        error_message: Optional[str] = None,
        api_key_id: Optional[Union[str, uuid.UUID]] = None,
        organization_id: Optional[Union[str, uuid.UUID]] = None,
        deployment_id: Optional[Union[str, uuid.UUID]] = None,
        cost: Optional[Union[int, float, Decimal, str]] = None,
        request_id: Optional[Union[str, uuid.UUID]] = None,
        created_at: Optional[datetime] = None,
        requested_model: Optional[str] = None,
        request_group_id: Optional[Union[str, uuid.UUID]] = None,
        attempt_no: Optional[int] = None,
        route: Optional[str] = None,
        input_cost: Optional[Union[int, float, Decimal, str]] = None,
        output_cost: Optional[Union[int, float, Decimal, str]] = None,
        currency: Optional[str] = None,
        usd_inr_rate: Optional[Union[int, float, Decimal, str]] = None,
        client_request_id: Optional[str] = None,
        reservation_id: Optional[Union[str, uuid.UUID]] = None,
        wallet_transaction_id: Optional[Union[str, uuid.UUID]] = None,
    ) -> SupabaseInferenceTelemetryRecord:
        """
        Persist an inference telemetry record in Supabase `inference_requests`.
        Uses an explicit UUID primary key (`request_id`) to guarantee uniqueness on retries.
        """
        clean_user_id = user_id.strip() if isinstance(user_id, str) else ""
        if not clean_user_id:
            raise SupabaseTelemetryValidationError("Authenticated user identity is required for telemetry.")

        clean_model = sanitize_diagnostic_text(model_name, max_len=255)
        if not clean_model:
            raise SupabaseTelemetryValidationError("Model name is required for telemetry.")

        clean_provider = sanitize_diagnostic_text(provider_name, max_len=128)
        if not clean_provider:
            raise SupabaseTelemetryValidationError("Provider name is required for telemetry.")

        clean_status = status.strip().lower() if isinstance(status, str) else ""
        if clean_status not in VALID_TELEMETRY_STATUSES:
            raise SupabaseTelemetryValidationError(
                f"Unsupported telemetry status '{sanitize_diagnostic_text(status, max_len=32)}'."
            )

        validated_input_tokens = _coerce_non_negative_int(input_tokens, field_name="input_tokens")
        validated_output_tokens = _coerce_non_negative_int(output_tokens, field_name="output_tokens")
        validated_latency_ms = _coerce_non_negative_int(
            latency_ms,
            field_name="latency_ms",
            allow_none=True,
            max_value=INT32_MAX,
        )
        validated_attempt_no = _coerce_non_negative_int(
            attempt_no,
            field_name="attempt_no",
            allow_none=True,
            max_value=INT16_MAX,
        )
        if validated_attempt_no is not None and validated_attempt_no < 1:
            raise SupabaseTelemetryValidationError("attempt_no must be >= 1.")

        validated_cost = calculate_inference_cost(
            model_name=clean_model,
            input_tokens=validated_input_tokens if validated_input_tokens is not None else 0,
            output_tokens=validated_output_tokens if validated_output_tokens is not None else 0,
            explicit_cost=cost,
        )
        clean_client_req_id = _coerce_optional_bounded_text(
            client_request_id, field_name="client_request_id", max_len=128, forbid_control=True
        )

        try:
            record_uuid = (
                request_id
                if isinstance(request_id, uuid.UUID)
                else (uuid.UUID(str(request_id).strip()) if request_id is not None else uuid.uuid4())
            )
            key_uuid = _parse_optional_uuid(api_key_id)
            org_uuid = _parse_optional_uuid(organization_id)
            dep_uuid = _parse_optional_uuid(deployment_id)
            res_uuid = _parse_optional_uuid(reservation_id)
            tx_uuid = _parse_optional_uuid(wallet_transaction_id)
        except (ValueError, TypeError) as uuid_err:
            raise SupabaseTelemetryValidationError(
                "Invalid UUID parameter in telemetry payload."
            ) from uuid_err

        if clean_status == "not_started" and tx_uuid is not None:
            raise SupabaseTelemetryValidationError(
                "not_started telemetry records cannot reference a wallet_transaction_id."
            )

        clean_error: Optional[str] = None
        if error_message is not None:
            if not isinstance(error_message, str):
                raise SupabaseTelemetryValidationError("error_message must be a string.")
            clean_error = sanitize_diagnostic_text(error_message, max_len=500) or None

        timestamp = created_at or datetime.now(timezone.utc)
        if timestamp.tzinfo is None:
            timestamp = timestamp.replace(tzinfo=timezone.utc)

        payload: Dict[str, Any] = {
            "id": str(record_uuid),
            "user_id": clean_user_id,
            "model_name": clean_model,
            "provider_name": clean_provider,
            "input_tokens": validated_input_tokens,
            "output_tokens": validated_output_tokens,
            "status": clean_status,
            "cost": validated_cost,
            "created_at": timestamp.isoformat(),
        }
        if key_uuid is not None:
            payload["api_key_id"] = str(key_uuid)
        if org_uuid is not None:
            payload["organization_id"] = str(org_uuid)
        if dep_uuid is not None:
            payload["deployment_id"] = str(dep_uuid)
        if validated_latency_ms is not None:
            payload["latency_ms"] = validated_latency_ms
        if clean_error is not None:
            payload["error_message"] = clean_error
        # Wallet billing links (migration 030). Never dropped silently: without 030 they are logged instead.
        if clean_client_req_id is not None:
            payload["client_request_id"] = clean_client_req_id
        if res_uuid is not None:
            payload["reservation_id"] = str(res_uuid)
        if tx_uuid is not None:
            payload["wallet_transaction_id"] = str(tx_uuid)

        detail = _validated_detail(
            requested_model=requested_model, request_group_id=request_group_id, attempt_no=attempt_no, route=route,
            input_cost=input_cost, output_cost=output_cost, currency=currency, usd_inr_rate=usd_inr_rate,
        )
        data = self._inference_requests_json("POST", payload={**payload, **detail}, prefer="return=representation")

        if not isinstance(data, list) or len(data) != 1:
            raise SupabaseTelemetryServiceUnavailableError(
                "Unexpected response recording inference telemetry."
            )

        record = SupabaseInferenceTelemetryRecord.from_row(data[0])
        if record.user_id != clean_user_id or record.id != record_uuid:
            raise SupabaseTelemetryServiceUnavailableError(
                "Recorded inference telemetry ownership or request ID mismatch."
            )
        return record

    def get_by_client_request(
        self,
        *,
        user_id: str,
        client_request_id: str,
        attempt_no: int = 1,
    ) -> Optional[SupabaseInferenceTelemetryRecord]:
        """Look up an existing inference telemetry row by tenant-scoped client_request_id and attempt."""
        clean_user_id = user_id.strip() if isinstance(user_id, str) else ""
        if not clean_user_id:
            raise SupabaseTelemetryValidationError("Authenticated user identity is required.")
        clean_client_id = _coerce_optional_bounded_text(
            client_request_id, field_name="client_request_id", max_len=128, forbid_control=True
        )
        if not clean_client_id:
            raise SupabaseTelemetryValidationError("client_request_id is required.")
        validated_attempt = _coerce_non_negative_int(attempt_no, field_name="attempt_no", max_value=INT16_MAX)
        if validated_attempt is None or validated_attempt < 1:
            raise SupabaseTelemetryValidationError("attempt_no must be >= 1.")

        data = self._request_json(
            "GET",
            "inference_requests",
            query_params={
                "select": INFERENCE_REQUEST_COLUMNS,
                "user_id": f"eq.{clean_user_id}",
                "client_request_id": f"eq.{clean_client_id}",
                "attempt_no": f"eq.{validated_attempt}",
                "limit": "1",
            },
        )
        if not isinstance(data, list):
            raise SupabaseTelemetryServiceUnavailableError("Unexpected response querying inference telemetry.")
        if not data:
            return None
        record = SupabaseInferenceTelemetryRecord.from_row(data[0])
        if record.user_id != clean_user_id:
            raise SupabaseTelemetryServiceUnavailableError("Telemetry record ownership mismatch.")
        return record

    def update_inference_request(
        self,
        *,
        request_id: Union[str, uuid.UUID],
        user_id: str,
        status: Optional[str] = None,
        model_name: Optional[str] = None,
        provider_name: Optional[str] = None,
        input_tokens: Optional[int] = None,
        output_tokens: Optional[int] = None,
        latency_ms: Optional[int] = None,
        error_message: Optional[str] = None,
        cost: Optional[Union[int, float, Decimal, str]] = None,
        input_cost: Optional[Union[int, float, Decimal, str]] = None,
        output_cost: Optional[Union[int, float, Decimal, str]] = None,
        currency: Optional[str] = None,
        usd_inr_rate: Optional[Union[int, float, Decimal, str]] = None,
        wallet_transaction_id: Optional[Union[str, uuid.UUID]] = None,
    ) -> SupabaseInferenceTelemetryRecord:
        """
        Idempotently update an existing `inference_requests` row via PostgREST PATCH
        (e.g., pending -> success/failed/interrupted) while protecting immutable billing links.
        """
        clean_user_id = user_id.strip() if isinstance(user_id, str) else ""
        if not clean_user_id:
            raise SupabaseTelemetryValidationError("Authenticated user identity is required for telemetry update.")
        try:
            record_uuid = request_id if isinstance(request_id, uuid.UUID) else uuid.UUID(str(request_id).strip())
            tx_uuid = _parse_optional_uuid(wallet_transaction_id)
        except (ValueError, TypeError) as uuid_err:
            raise SupabaseTelemetryValidationError("Invalid UUID parameter in telemetry update.") from uuid_err

        patch_payload: Dict[str, Any] = {}
        clean_status: Optional[str] = None
        if status is not None:
            clean_status = status.strip().lower() if isinstance(status, str) else ""
            if clean_status not in VALID_TELEMETRY_STATUSES:
                raise SupabaseTelemetryValidationError(
                    f"Unsupported telemetry status '{sanitize_diagnostic_text(status, max_len=32)}'."
                )
            patch_payload["status"] = clean_status

        if model_name is not None:
            clean_model = sanitize_diagnostic_text(model_name, max_len=255)
            if not clean_model:
                raise SupabaseTelemetryValidationError("Model name cannot be blank.")
            patch_payload["model_name"] = clean_model

        if provider_name is not None:
            clean_provider = sanitize_diagnostic_text(provider_name, max_len=128)
            if not clean_provider:
                raise SupabaseTelemetryValidationError("Provider name cannot be blank.")
            patch_payload["provider_name"] = clean_provider

        if input_tokens is not None:
            patch_payload["input_tokens"] = _coerce_non_negative_int(input_tokens, field_name="input_tokens")
        if output_tokens is not None:
            patch_payload["output_tokens"] = _coerce_non_negative_int(output_tokens, field_name="output_tokens")
        if latency_ms is not None:
            patch_payload["latency_ms"] = _coerce_non_negative_int(
                latency_ms, field_name="latency_ms", allow_none=False, max_value=INT32_MAX
            )
        if error_message is not None:
            if not isinstance(error_message, str):
                raise SupabaseTelemetryValidationError("error_message must be a string.")
            patch_payload["error_message"] = sanitize_diagnostic_text(error_message, max_len=500) or None
        if cost is not None:
            patch_payload["cost"] = _coerce_non_negative_cost(cost)
        if input_cost is not None:
            patch_payload["input_cost"] = _coerce_optional_non_negative_cost(input_cost, field_name="input_cost")
        if output_cost is not None:
            patch_payload["output_cost"] = _coerce_optional_non_negative_cost(output_cost, field_name="output_cost")
        if currency is not None:
            patch_payload["currency"] = _coerce_optional_currency(currency)
        if usd_inr_rate is not None:
            patch_payload["usd_inr_rate"] = _coerce_optional_positive_rate(usd_inr_rate)

        if clean_status == "not_started" and tx_uuid is not None:
            raise SupabaseTelemetryValidationError(
                "not_started telemetry records cannot reference a wallet_transaction_id."
            )

        existing_rows = self._inference_requests_json(
            "GET",
            query_params={
                "id": f"eq.{record_uuid}",
                "user_id": f"eq.{clean_user_id}",
                "limit": "1",
            },
        )
        if not isinstance(existing_rows, list) or not existing_rows:
            raise SupabaseTelemetryValidationError("Inference telemetry record not found for update.")
        existing = SupabaseInferenceTelemetryRecord.from_row(existing_rows[0])

        effective_status = clean_status or existing.status
        effective_tx = tx_uuid if tx_uuid is not None else existing.wallet_transaction_id
        if effective_status == "not_started" and effective_tx is not None:
            raise SupabaseTelemetryValidationError(
                "not_started telemetry records cannot reference a wallet_transaction_id."
            )

        if tx_uuid is not None:
            if existing.wallet_transaction_id is not None:
                if existing.wallet_transaction_id != tx_uuid:
                    raise SupabaseTelemetryConflictError(
                        "Inference telemetry record is already linked to a different wallet transaction."
                    )
                # Identical replay: omit wallet_transaction_id from PATCH payload so trigger IXR04 never sees an overwrite.
            else:
                patch_payload["wallet_transaction_id"] = str(tx_uuid)

        if not patch_payload:
            return existing

        # Already finalized: never downgrade/overwrite terminal state, though a missing billing link
        # can still be attached once when status matches or is omitted.
        if existing.status != "pending":
            if (
                existing.wallet_transaction_id is None
                and tx_uuid is not None
                and (clean_status is None or clean_status == existing.status)
            ):
                pass
            else:
                return existing

        data = self._inference_requests_json(
            "PATCH",
            query_params={
                "id": f"eq.{record_uuid}",
                "user_id": f"eq.{clean_user_id}",
            },
            payload=patch_payload,
            prefer="return=representation",
        )
        if not isinstance(data, list) or len(data) != 1:
            raise SupabaseTelemetryServiceUnavailableError(
                "Unexpected response updating inference telemetry."
            )
        updated = SupabaseInferenceTelemetryRecord.from_row(data[0])
        if updated.user_id != clean_user_id or updated.id != record_uuid:
            raise SupabaseTelemetryServiceUnavailableError(
                "Updated inference telemetry ownership or request ID mismatch."
            )
        return updated

    def list_user_inference_requests(
        self,
        user_id: str,
        *,
        limit: int = 100,
    ) -> List[SupabaseInferenceTelemetryRecord]:
        """List inference telemetry records owned strictly by `user_id`, newest first."""
        clean_user_id = user_id.strip() if isinstance(user_id, str) else ""
        if not clean_user_id:
            raise SupabaseTelemetryValidationError("Authenticated user identity is required.")
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 1000:
            raise SupabaseTelemetryValidationError("limit must be an integer between 1 and 1000.")

        data = self._inference_requests_json(
            "GET",
            query_params={
                "user_id": f"eq.{clean_user_id}",
                "order": "created_at.desc",
                "limit": str(limit),
            },
        )

        if not isinstance(data, list):
            raise SupabaseTelemetryServiceUnavailableError(
                "Unexpected response querying inference telemetry."
            )

        records = [SupabaseInferenceTelemetryRecord.from_row(row) for row in data]
        return [r for r in records if r.user_id == clean_user_id]

    def list_recent_gateway_requests(self, since: datetime, *, limit: int = 1000) -> List[Dict[str, Any]]:
        """Every customer's requests since `since`, newest first: the columns provider stats need, no user data."""
        data = self._request_json(
            "GET",
            "inference_requests",
            query_params={
                "select": "provider_name,model_name,status,latency_ms,output_tokens",
                "created_at": f"gte.{since.isoformat()}",
                "order": "created_at.desc",
                "limit": str(limit),
            },
        )
        if not isinstance(data, list):
            raise SupabaseTelemetryServiceUnavailableError("Unexpected response querying inference telemetry.")
        return data

    def list_llm_model_endpoints(self) -> List[Dict[str, Any]]:
        """Rows of the LLM catalogue table (migration 020); raises while the table does not exist."""
        data = self._request_json(
            "GET",
            "llm_model_endpoints",
            query_params={"select": "id,model,input_usd_per_1m,output_usd_per_1m,commission_pct,enabled"},
        )
        if not isinstance(data, list):
            raise SupabaseTelemetryServiceUnavailableError("Unexpected response querying the LLM catalogue.")
        return data

    def list_capacity_overrides(self) -> List[Dict[str, Any]]:
        """Blocking GPU capacity overrides (migration 048); raises while the table does not exist."""
        data = self._request_json(
            "GET",
            "gpu_capacity_overrides",
            query_params={"select": "provider_id,gpu_id,region,status", "status": "in.(paused,maintenance)"},
        )
        if not isinstance(data, list):
            raise SupabaseTelemetryServiceUnavailableError("Unexpected response querying GPU capacity overrides.")
        return data

    def record_routing_decision(
        self,
        *,
        user_id: str,
        workload: Dict[str, Any],
        mode: str,
        selected_offer_id: Optional[str],
        candidates: List[Dict[str, Any]],
        api_key_id: Optional[Union[str, uuid.UUID]] = None,
        organization_id: Optional[Union[str, uuid.UUID]] = None,
    ) -> str:
        """Persist a routing decision (DPR §14.1) in `routing_decisions`; returns the decision id.

        Tenant attribution comes from the authenticated API key, never from the request payload.
        """
        clean_user_id = user_id.strip() if isinstance(user_id, str) else ""
        if not clean_user_id:
            raise SupabaseTelemetryValidationError("Authenticated user identity is required.")
        decision_id = str(uuid.uuid4())
        payload: Dict[str, Any] = {
            "id": decision_id,
            "user_id": clean_user_id,
            "workload": workload,
            "mode": mode,
            "selected_offer_id": selected_offer_id,
            "candidates": candidates,
        }
        key_uuid = _parse_optional_uuid(api_key_id)
        org_uuid = _parse_optional_uuid(organization_id)
        if key_uuid is not None:
            payload["api_key_id"] = str(key_uuid)
        if org_uuid is not None:
            payload["organization_id"] = str(org_uuid)
        self._request_json("POST", "routing_decisions", payload=payload, prefer="return=minimal")
        return decision_id

    def list_user_routing_decisions(self, user_id: str, *, limit: int = 50) -> List[Dict[str, Any]]:
        """Routing decisions owned strictly by `user_id` (from the authenticated API key), newest first."""
        clean_user_id = user_id.strip() if isinstance(user_id, str) else ""
        if not clean_user_id:
            raise SupabaseTelemetryValidationError("Authenticated user identity is required.")
        if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 200:
            raise SupabaseTelemetryValidationError("limit must be an integer between 1 and 200.")
        data = self._request_json(
            "GET",
            "routing_decisions",
            query_params={
                "select": "id,user_id,organization_id,api_key_id,mode,selected_offer_id,workload,candidates,created_at",
                "user_id": f"eq.{clean_user_id}",
                "order": "created_at.desc",
                "limit": str(limit),
            },
        )
        if not isinstance(data, list):
            raise SupabaseTelemetryServiceUnavailableError("Unexpected response querying routing decisions.")
        # The query already filters on the owner; re-checking keeps a wrong upstream answer from leaking rows.
        return [row for row in data if isinstance(row, dict) and row.get("user_id") == clean_user_id]


def get_telemetry_repository() -> SupabaseTelemetryRepository:
    """FastAPI dependency returning a configured Supabase telemetry repository."""
    return SupabaseTelemetryRepository()
