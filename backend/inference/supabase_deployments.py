"""
supabase_deployments.py
=======================
PostgREST repository for `public.deployments` used by the GPU deployment API.

- Service-role access only (bypasses RLS); every query is filtered by the caller's `user_id`.
- Rows are returned as plain dicts with the columns in DEPLOYMENT_COLUMNS.
- Requires migration 009_deployment_provider_instances.sql (provider/SSH/idempotency columns).
"""

import json
import logging
import urllib.parse
import uuid
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from sqlalchemy import bindparam, text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from inference.supabase_config import SupabaseConfigurationError, SupabaseSettings, get_supabase_settings
from inference.supabase_ssh_keys import _default_pooled_http_transport, _extract_sanitized_supabase_error

logger = logging.getLogger("inferxe.supabase_deployments")

TransportCallable = Callable[[str, str, Dict[str, str], Optional[bytes], float], Tuple[int, Dict[str, str], bytes]]

DEPLOYMENT_COLUMNS = (
    "id,user_id,organization_id,listing_id,name,model_name,gpu_model,region,status,hourly_rate,currency,"
    "provider_id,provider_instance_id,endpoint_url,ssh_host,ssh_port,ssh_username,error_message,"
    "idempotency_key,last_status_sync_at,started_at,stopped_at,metadata,created_at,updated_at"
)
DEPLOYMENT_EVENT_COLUMNS = (
    "id,deployment_id,user_id,event_type,previous_status,new_status,"
    "provider_id,provider_instance_id,message,metadata,idempotency_key,created_at"
)
VALID_DEPLOYMENT_EVENT_TYPES = frozenset({
    "initiated",
    "provisioning",
    "running",
    "stopped",
    "resumed",
    "failed",
    "terminated",
})


class DeploymentStoreError(RuntimeError):
    """The deployment database rejected the request."""


class DeploymentStoreUnavailableError(DeploymentStoreError):
    """The deployment database is unreachable, misconfigured or returned an unexpected response."""


class DeploymentConflictError(DeploymentStoreError):
    """A unique constraint (idempotency key or provider instance) was violated."""


def _clean_user_id(user_id: Any) -> str:
    if not isinstance(user_id, str) or not user_id.strip() or any(c in user_id for c in "\r\n\x00"):
        raise DeploymentStoreError("User ID is required for tenant isolation.")
    return user_id.strip()


class SupabaseDeploymentRepository:
    def __init__(self, settings: Optional[SupabaseSettings] = None, timeout: float = 10.0,
                 transport: Optional[TransportCallable] = None) -> None:
        self._settings = settings
        self.timeout = timeout
        self._transport = transport or _default_pooled_http_transport

    def _request(self, method: str, params: Dict[str, str], payload: Optional[Dict[str, Any]] = None,
                 prefer: Optional[str] = None, resource: str = "deployments",
                 table: Optional[str] = None) -> Any:
        try:
            settings = self._settings or get_supabase_settings()
        except SupabaseConfigurationError as err:
            raise DeploymentStoreUnavailableError("Deployment database is not configured.") from err
        effective_resource = table or resource
        url = f"{settings.rest_url(effective_resource)}?{urllib.parse.urlencode(params, safe='.,()')}"
        headers = settings.auth_headers(extra_headers={"Prefer": prefer} if prefer else None)
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        try:
            status_code, _headers, resp_body = self._transport(method, url, headers, body, self.timeout)
        except Exception as err:  # timeouts, connection and protocol errors
            logger.error("Supabase deployments %s failed (%s).", method, type(err).__name__)
            raise DeploymentStoreUnavailableError("Deployment database is temporarily unavailable.") from err

        if status_code >= 400:
            pg_code, _msg, _details = _extract_sanitized_supabase_error(status_code, resp_body)
            logger.warning("Supabase deployments %s rejected (status=%s, code=%s).", method, status_code, pg_code)
            if pg_code == "23505" or status_code == 409:
                raise DeploymentConflictError("A deployment with this idempotency key or instance already exists.")
            if status_code >= 500 or status_code in (401, 403):
                raise DeploymentStoreUnavailableError("Deployment database returned an upstream error.")
            raise DeploymentStoreError("Deployment database rejected the request.")
        if not resp_body:
            return None
        try:
            return json.loads(resp_body.decode("utf-8"))
        except Exception as err:
            raise DeploymentStoreUnavailableError("Received invalid response from deployment database.") from err

    def _rows(self, data: Any) -> List[Dict[str, Any]]:
        if not isinstance(data, list):
            raise DeploymentStoreUnavailableError("Unexpected response from deployment database.")
        return data

    def create(self, row: Dict[str, Any]) -> Dict[str, Any]:
        rows = self._rows(self._request("POST", {"select": DEPLOYMENT_COLUMNS}, payload=row,
                                        prefer="return=representation"))
        if len(rows) != 1:
            raise DeploymentStoreUnavailableError("Unexpected response creating deployment.")
        return rows[0]

    def get(self, user_id: str, deployment_id: str) -> Optional[Dict[str, Any]]:
        try:
            clean_id = str(uuid.UUID(str(deployment_id)))
        except ValueError:
            return None
        rows = self._rows(self._request("GET", {
            "select": DEPLOYMENT_COLUMNS, "id": f"eq.{clean_id}",
            "user_id": f"eq.{_clean_user_id(user_id)}", "limit": "1",
        }))
        return rows[0] if rows else None

    def get_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        rows = self._rows(self._request("GET", {
            "select": DEPLOYMENT_COLUMNS, "user_id": f"eq.{_clean_user_id(user_id)}",
            "idempotency_key": f"eq.{key}", "limit": "1",
        }))
        return rows[0] if rows else None

    def list(self, user_id: str) -> List[Dict[str, Any]]:
        # Only deployments created through the provider API (provider_id set); Node-created rows stay out.
        return self._rows(self._request("GET", {
            "select": DEPLOYMENT_COLUMNS, "user_id": f"eq.{_clean_user_id(user_id)}",
            "provider_id": "not.is.null", "order": "created_at.desc",
        }))

    def update(self, user_id: str, deployment_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        rows = self._rows(self._request("PATCH", {
            "select": DEPLOYMENT_COLUMNS, "id": f"eq.{deployment_id}",
            "user_id": f"eq.{_clean_user_id(user_id)}",
        }, payload=fields, prefer="return=representation"))
        return rows[0] if rows else None

    def update_if_status(
        self,
        user_id: str,
        deployment_id: str,
        expected_statuses: Iterable[str],
        fields: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        """Atomically update a deployment only if its current status matches one of `expected_statuses`."""
        statuses = ",".join(str(s).strip() for s in expected_statuses if str(s).strip())
        if not statuses:
            return None
        rows = self._rows(self._request("PATCH", {
            "select": DEPLOYMENT_COLUMNS,
            "id": f"eq.{deployment_id}",
            "user_id": f"eq.{_clean_user_id(user_id)}",
            "status": f"in.({statuses})",
        }, payload=fields, prefer="return=representation"))
        return rows[0] if rows else None

    def record_usage(self, row: Dict[str, Any]) -> None:
        """Insert a usage_records row; a row with the same id already recorded is left as it is (idempotent)."""
        self._request("POST", {}, payload=row, prefer="resolution=ignore-duplicates,return=minimal", table="usage_records")

    def list_reconcilable(self, limit: int = 200) -> List[Dict[str, Any]]:
        """System-wide query of provider-backed deployments that may need status sync or orphan cleanup."""
        bounded = max(1, min(int(limit), 1000))
        return self._rows(self._request("GET", {
            "select": DEPLOYMENT_COLUMNS,
            "provider_id": "not.is.null",
            "status": "in.(provisioning,running,stopped,failed)",
            "order": "created_at.asc",
            "limit": str(bounded),
        }))

    def record_event(self, event: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Persist a confirmed deployment lifecycle event idempotently."""
        event_type = str(event.get("event_type") or "").strip().lower()
        if event_type not in VALID_DEPLOYMENT_EVENT_TYPES:
            raise DeploymentStoreError(f"Unsupported deployment event type: {event_type!r}")
        payload: Dict[str, Any] = {
            "deployment_id": str(event["deployment_id"]),
            "user_id": _clean_user_id(str(event["user_id"])),
            "event_type": event_type,
            "previous_status": event.get("previous_status"),
            "new_status": str(event["new_status"]),
            "provider_id": event.get("provider_id"),
            "provider_instance_id": event.get("provider_instance_id"),
            "message": event.get("message"),
            "metadata": event.get("metadata") if isinstance(event.get("metadata"), dict) else {},
            "idempotency_key": event.get("idempotency_key"),
        }
        try:
            rows = self._rows(self._request(
                "POST",
                {"select": DEPLOYMENT_EVENT_COLUMNS},
                payload=payload,
                prefer="return=representation",
                resource="deployment_events",
            ))
            return rows[0] if rows else None
        except DeploymentConflictError:
            return None

    def list_events(self, user_id: str, deployment_id: str, limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        """List newest-first lifecycle events for a deployment owned by `user_id`."""
        try:
            clean_id = str(uuid.UUID(str(deployment_id)))
        except ValueError:
            return {"events": [], "has_more": False}
        bounded_limit = max(1, min(int(limit), 200))
        bounded_offset = max(0, int(offset))
        rows = self._rows(self._request(
            "GET",
            {
                "select": DEPLOYMENT_EVENT_COLUMNS,
                "deployment_id": f"eq.{clean_id}",
                "user_id": f"eq.{_clean_user_id(user_id)}",
                "order": "created_at.desc,id.desc",
                "limit": str(bounded_limit + 1),
                "offset": str(bounded_offset),
            },
            resource="deployment_events",
        ))
        has_more = len(rows) > bounded_limit
        return {"events": rows[:bounded_limit], "has_more": has_more}

    def get_coupon(self, code: str) -> Optional[Dict[str, Any]]:
        clean = str(code or "").strip().upper()
        if not clean:
            return None
        try:
            rows = self._rows(self._request(
                "GET",
                {"code": f"eq.{clean}", "limit": "1"},
                table="coupons",
            ))
        except DeploymentStoreError:
            return None
        return rows[0] if rows else None

    def count_coupon_redemptions(self, code: str, user_id: Optional[str] = None) -> Dict[str, int]:
        clean = str(code or "").strip().upper()
        if not clean:
            return {"total": 0, "user": 0}
        try:
            rows = self._rows(self._request(
                "GET",
                {
                    "select": "user_id,status",
                    "coupon_code": f"eq.{clean}",
                    "status": "in.(reserved,applied)",
                },
                table="coupon_redemptions",
            ))
        except DeploymentStoreError:
            return {"total": 0, "user": 0}
        total = len(rows)
        user_cnt = sum(1 for r in rows if user_id and r.get("user_id") == user_id)
        return {"total": total, "user": user_cnt}

    def record_coupon_redemption(self, redemption: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        payload = {
            "id": str(redemption.get("id") or uuid.uuid4()),
            "user_id": _clean_user_id(str(redemption["user_id"])),
            "coupon_code": str(redemption["coupon_code"]).strip().upper(),
            "deployment_id": str(redemption["deployment_id"]) if redemption.get("deployment_id") else None,
            "order_id": str(redemption["order_id"]) if redemption.get("order_id") else None,
            "discount_amount_inr": float(redemption.get("discount_amount_inr") or 0),
            "status": str(redemption.get("status") or "reserved"),
        }
        try:
            rows = self._rows(self._request(
                "POST",
                {},
                payload=payload,
                prefer="resolution=ignore-duplicates,return=representation",
                table="coupon_redemptions",
            ))
            return rows[0] if rows else None
        except DeploymentConflictError:
            return None

    def update_coupon_redemption_status(
        self,
        *,
        user_id: str,
        deployment_id: str,
        status: str,
        order_id: Optional[str] = None,
    ) -> None:
        patch: Dict[str, Any] = {"status": status, "updated_at": datetime.now(timezone.utc).isoformat()}
        if order_id is not None:
            patch["order_id"] = str(order_id)
        try:
            self._request(
                "PATCH",
                {"deployment_id": f"eq.{deployment_id}", "user_id": f"eq.{_clean_user_id(user_id)}"},
                payload=patch,
                prefer="return=minimal",
                table="coupon_redemptions",
            )
        except DeploymentStoreError:
            pass

    def upsert_linked_order(self, order: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        dep_id = str(order.get("deployment_id") or "").strip()
        uid = _clean_user_id(str(order["user_id"]))
        if dep_id:
            existing = self._rows(self._request(
                "GET",
                {"user_id": f"eq.{uid}", "deployment_id": f"eq.{dep_id}", "limit": "1"},
                table="orders",
            ))
            if existing:
                return existing[0]
        payload = {
            "id": str(order.get("id") or uuid.uuid4()),
            "order_number": order.get("order_number"),
            "user_id": uid,
            "organization_id": order.get("organization_id"),
            "deployment_id": dep_id or None,
            "item_name": order.get("item_name") or "GPU Deployment",
            "provider_name": order.get("provider_name") or "Inferxe Provider",
            "duration_minutes": int(order.get("duration_minutes") or 60),
            "total_cost": float(order.get("total_cost") or 0),
            "currency": str(order.get("currency") or "INR").strip().upper()[:3],
            "status": str(order.get("status") or "running"),
            "details": json.dumps(order["details"]) if isinstance(order.get("details"), dict) else order.get("details"),
        }
        try:
            rows = self._rows(self._request(
                "POST",
                {},
                payload=payload,
                prefer="return=representation",
                table="orders",
            ))
            return rows[0] if rows else None
        except DeploymentConflictError:
            if dep_id:
                existing = self._rows(self._request(
                    "GET",
                    {"user_id": f"eq.{uid}", "deployment_id": f"eq.{dep_id}", "limit": "1"},
                    table="orders",
                ))
                return existing[0] if existing else None
            raise

    def update_linked_order(
        self,
        user_id: str,
        deployment_id: str,
        *,
        status: Optional[str] = None,
        total_cost: Optional[float] = None,
        details_patch: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        uid = _clean_user_id(user_id)
        existing = self._rows(self._request(
            "GET",
            {"user_id": f"eq.{uid}", "deployment_id": f"eq.{deployment_id}", "limit": "1"},
            table="orders",
        ))
        if not existing:
            return None
        row = existing[0]
        patch: Dict[str, Any] = {"updated_at": datetime.now(timezone.utc).isoformat()}
        if status is not None:
            patch["status"] = status
        if total_cost is not None:
            patch["total_cost"] = float(total_cost)
        if details_patch:
            cur_details = row.get("details")
            if isinstance(cur_details, str):
                try:
                    cur_details = json.loads(cur_details)
                except Exception:
                    cur_details = {}
            elif not isinstance(cur_details, dict):
                cur_details = {}
            merged = {**cur_details, **details_patch}
            patch["details"] = json.dumps(merged)
        rows = self._rows(self._request(
            "PATCH",
            {"id": f"eq.{row['id']}", "user_id": f"eq.{uid}"},
            payload=patch,
            prefer="return=representation",
            table="orders",
        ))
        return rows[0] if rows else None


_DEPLOYMENT_COLUMNS_LIST = [c.strip() for c in DEPLOYMENT_COLUMNS.split(",")]
_BILLING_DEPLOYMENT_COLUMNS = (
    "duration_hours",
    "reserved_until",
    "wallet_reservation_id",
    "order_id",
    "coupon_code",
    "billing_mode",
)
_OPTIONAL_BILLING_DEPLOYMENT_COLUMNS = frozenset(_BILLING_DEPLOYMENT_COLUMNS)
_ALL_DEPLOYMENT_COLUMNS_LIST = [*_DEPLOYMENT_COLUMNS_LIST, *_BILLING_DEPLOYMENT_COLUMNS]
_UPDATABLE_DEPLOYMENT_COLUMNS = frozenset(_ALL_DEPLOYMENT_COLUMNS_LIST) - {"id", "user_id", "created_at"}
_TIMESTAMP_DEPLOYMENT_COLUMNS = frozenset({
    "last_status_sync_at", "started_at", "stopped_at", "reserved_until", "created_at", "updated_at",
})
_UUID_DEPLOYMENT_COLUMNS = frozenset({
    "id", "organization_id", "listing_id", "wallet_reservation_id", "order_id",
})


def _serialize_row(mapping: Any, *, trim_currency: bool = False) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in dict(mapping).items():
        if isinstance(v, uuid.UUID):
            out[k] = str(v)
        elif isinstance(v, datetime):
            out[k] = v.isoformat()
        elif isinstance(v, Decimal):
            out[k] = float(v)
        elif k == "metadata":
            if isinstance(v, str):
                try:
                    out[k] = json.loads(v)
                except Exception:
                    out[k] = {}
            elif isinstance(v, dict):
                out[k] = dict(v)
            else:
                out[k] = {}
        elif trim_currency and k == "currency" and isinstance(v, str):
            out[k] = v.strip()
        else:
            out[k] = v
    return out


class PostgresDeploymentRepository:
    """
    Direct SQLAlchemy repository for `public.deployments` and `public.deployment_events`.

    Shares `SUPABASE_DATABASE_URL` with the notifications/wallet service so GPU
    deployments and lifecycle history persist durably in PostgreSQL even when local
    mock Supabase REST (`INFERXE_LOCAL_MOCK_SUPABASE=1`) is enabled for other endpoints.
    """

    def __init__(self, engine: Optional[Any] = None) -> None:
        if engine is None:
            from inference.database import engine as app_engine
            engine = app_engine
        self._engine = engine
        self._is_pg = getattr(getattr(engine, "dialect", None), "name", "") == "postgresql"
        self._col_cache: Dict[str, Dict[str, str]] = {}

    def _table_columns(self, table_name: str) -> Dict[str, str]:
        cached = self._col_cache.get(table_name)
        if cached is not None:
            return cached
        cols: Dict[str, str] = {}
        try:
            with self._engine.connect() as conn:
                if self._is_pg:
                    rows = conn.execute(
                        text(
                            "SELECT column_name, data_type FROM information_schema.columns "
                            "WHERE table_schema = 'public' AND table_name = :tbl"
                        ),
                        {"tbl": table_name},
                    ).all()
                    cols = {str(r[0]): str(r[1] or "").lower() for r in rows}
                else:
                    rows = conn.execute(text(f'PRAGMA table_info("{table_name}")')).all()
                    cols = {str(r[1]): str(r[2] or "").lower() for r in rows}
        except SQLAlchemyError:
            return {}
        if cols:
            self._col_cache[table_name] = cols
        return cols

    def _deployment_select_columns(self) -> str:
        cols = self._table_columns("deployments")
        if not cols:
            return DEPLOYMENT_COLUMNS
        selected = [c for c in _ALL_DEPLOYMENT_COLUMNS_LIST if c in cols]
        return ",".join(selected) if selected else DEPLOYMENT_COLUMNS

    def _uuid_str(self, value: Any) -> Optional[str]:
        if value is None:
            return None
        try:
            return str(uuid.UUID(str(value)))
        except (ValueError, TypeError):
            return None

    def _parse_ts(self, value: Any) -> Any:
        if value is None or isinstance(value, datetime):
            return value
        if isinstance(value, str):
            raw = value.strip()
            if not raw:
                return None
            try:
                return datetime.fromisoformat(raw.replace("Z", "+00:00"))
            except ValueError:
                return value
        return value

    def _handle_sql_error(self, op: str, err: SQLAlchemyError) -> None:
        if isinstance(err, IntegrityError):
            pgcode = getattr(getattr(err, "orig", None), "pgcode", None)
            msg = str(getattr(err, "orig", err)).lower()
            if pgcode == "23505" or "unique" in msg or "duplicate key" in msg:
                raise DeploymentConflictError(
                    "A deployment with this idempotency key or instance already exists."
                ) from err
            logger.warning("PostgreSQL deployments %s integrity error (code=%s).", op, pgcode)
            raise DeploymentStoreError("Deployment database rejected the request.") from err
        logger.error("PostgreSQL deployments %s failed (%s).", op, type(err).__name__)
        raise DeploymentStoreUnavailableError("Deployment database is temporarily unavailable.") from err

    def create(self, row: Dict[str, Any]) -> Dict[str, Any]:
        clean_user = _clean_user_id(row.get("user_id"))
        row_id = self._uuid_str(row.get("id")) if row.get("id") is not None else str(uuid.uuid4())
        if not row_id:
            raise DeploymentStoreError("Deployment ID must be a valid UUID.")
        dep_cols = self._table_columns("deployments")
        select_cols = self._deployment_select_columns()
        now_dt = datetime.now(timezone.utc)
        insert_cols = []
        placeholders = []
        params: Dict[str, Any] = {}
        for col in _ALL_DEPLOYMENT_COLUMNS_LIST:
            if col in _OPTIONAL_BILLING_DEPLOYMENT_COLUMNS and dep_cols and col not in dep_cols:
                continue
            if col == "id":
                params["id"] = row_id
            elif col == "user_id":
                params["user_id"] = clean_user
            elif col == "created_at":
                params["created_at"] = self._parse_ts(row.get("created_at")) or now_dt
            elif col == "updated_at":
                params["updated_at"] = self._parse_ts(row.get("updated_at")) or now_dt
            elif col == "metadata":
                meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
                params["metadata"] = json.dumps(meta)
            elif col in _TIMESTAMP_DEPLOYMENT_COLUMNS:
                if col not in row or row[col] is None:
                    continue
                params[col] = self._parse_ts(row[col])
            elif col in _UUID_DEPLOYMENT_COLUMNS:
                if col not in row or row[col] is None:
                    continue
                parsed_uuid = self._uuid_str(row[col])
                if not parsed_uuid:
                    raise DeploymentStoreError(f"Deployment {col} must be a valid UUID.")
                params[col] = parsed_uuid
            elif col in row:
                params[col] = row[col]
            else:
                continue
            insert_cols.append(col)
            if col == "metadata" and self._is_pg:
                placeholders.append("CAST(:metadata AS jsonb)")
            else:
                placeholders.append(f":{col}")

        stmt = text(
            f"INSERT INTO public.deployments ({', '.join(insert_cols)}) "
            f"VALUES ({', '.join(placeholders)}) "
            f"RETURNING {select_cols}"
        ) if self._is_pg else text(
            f"INSERT INTO deployments ({', '.join(insert_cols)}) "
            f"VALUES ({', '.join(placeholders)}) "
            f"RETURNING {select_cols}"
        )
        try:
            with self._engine.begin() as conn:
                created = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("create", err)
        if created is None:
            raise DeploymentStoreUnavailableError("Unexpected response creating deployment.")
        return _serialize_row(created, trim_currency=True)

    def _run_read(self, op_name: str, fn: Any) -> Any:
        import time as _time
        from sqlalchemy.exc import OperationalError as _OpErr
        for attempt in range(3):
            try:
                return fn()
            except _OpErr as err:
                if attempt < 2:
                    _time.sleep(0.15 * (attempt + 1))
                    continue
                self._handle_sql_error(op_name, err)
            except SQLAlchemyError as err:
                self._handle_sql_error(op_name, err)

    def get(self, user_id: str, deployment_id: str) -> Optional[Dict[str, Any]]:
        clean_id = self._uuid_str(deployment_id)
        if not clean_id:
            return None
        clean_user = _clean_user_id(user_id)
        tbl = "public.deployments" if self._is_pg else "deployments"
        select_cols = self._deployment_select_columns()
        stmt = text(
            f"SELECT {select_cols} FROM {tbl} "
            "WHERE id = :id AND user_id = :user_id LIMIT 1"
        )
        def _exec():
            with self._engine.connect() as conn:
                return conn.execute(stmt, {"id": clean_id, "user_id": clean_user}).mappings().first()
        row = self._run_read("get", _exec)
        return _serialize_row(row, trim_currency=True) if row is not None else None

    def get_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        tbl = "public.deployments" if self._is_pg else "deployments"
        select_cols = self._deployment_select_columns()
        stmt = text(
            f"SELECT {select_cols} FROM {tbl} "
            "WHERE user_id = :user_id AND idempotency_key = :key LIMIT 1"
        )
        def _exec():
            with self._engine.connect() as conn:
                return conn.execute(stmt, {"user_id": clean_user, "key": key}).mappings().first()
        row = self._run_read("get_by_idempotency_key", _exec)
        return _serialize_row(row, trim_currency=True) if row is not None else None

    def list(self, user_id: str) -> List[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        tbl = "public.deployments" if self._is_pg else "deployments"
        select_cols = self._deployment_select_columns()
        stmt = text(
            f"SELECT {select_cols} FROM {tbl} "
            "WHERE user_id = :user_id AND provider_id IS NOT NULL "
            "ORDER BY created_at DESC"
        )
        def _exec():
            with self._engine.connect() as conn:
                return conn.execute(stmt, {"user_id": clean_user}).mappings().all()
        rows = self._run_read("list", _exec)
        return [_serialize_row(r, trim_currency=True) for r in rows]

    def _build_update(self, fields: Dict[str, Any]) -> Tuple[List[str], Dict[str, Any]]:
        dep_cols = self._table_columns("deployments")
        assignments: List[str] = []
        params: Dict[str, Any] = {}
        payload = dict(fields)
        if "updated_at" not in payload:
            payload["updated_at"] = datetime.now(timezone.utc)
        for col, val in payload.items():
            if col not in _UPDATABLE_DEPLOYMENT_COLUMNS:
                raise DeploymentStoreError(f"Unsupported deployment update column: {col!r}")
            if col in _OPTIONAL_BILLING_DEPLOYMENT_COLUMNS and dep_cols and col not in dep_cols:
                continue
            if col == "metadata":
                meta = val if isinstance(val, dict) else {}
                params["metadata"] = json.dumps(meta)
                assignments.append("metadata = CAST(:metadata AS jsonb)" if self._is_pg else "metadata = :metadata")
            elif col in _TIMESTAMP_DEPLOYMENT_COLUMNS:
                params[col] = self._parse_ts(val)
                assignments.append(f"{col} = :{col}")
            elif col in _UUID_DEPLOYMENT_COLUMNS and val is not None:
                parsed_uuid = self._uuid_str(val)
                if not parsed_uuid:
                    raise DeploymentStoreError(f"Deployment {col} must be a valid UUID.")
                params[col] = parsed_uuid
                assignments.append(f"{col} = :{col}")
            else:
                params[col] = val
                assignments.append(f"{col} = :{col}")
        return assignments, params

    def update(self, user_id: str, deployment_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean_id = self._uuid_str(deployment_id)
        if not clean_id:
            return None
        clean_user = _clean_user_id(user_id)
        assignments, params = self._build_update(fields)
        params.update({"id": clean_id, "user_id": clean_user})
        tbl = "public.deployments" if self._is_pg else "deployments"
        select_cols = self._deployment_select_columns()
        stmt = text(
            f"UPDATE {tbl} SET {', '.join(assignments)} "
            "WHERE id = :id AND user_id = :user_id "
            f"RETURNING {select_cols}"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("update", err)
        return _serialize_row(row, trim_currency=True) if row is not None else None

    def update_if_status(
        self,
        user_id: str,
        deployment_id: str,
        expected_statuses: Iterable[str],
        fields: Dict[str, Any],
    ) -> Optional[Dict[str, Any]]:
        clean_id = self._uuid_str(deployment_id)
        if not clean_id:
            return None
        statuses = [str(s).strip() for s in expected_statuses if str(s).strip()]
        if not statuses:
            return None
        clean_user = _clean_user_id(user_id)
        assignments, params = self._build_update(fields)
        params.update({"id": clean_id, "user_id": clean_user, "expected_statuses": statuses})
        tbl = "public.deployments" if self._is_pg else "deployments"
        select_cols = self._deployment_select_columns()
        stmt = text(
            f"UPDATE {tbl} SET {', '.join(assignments)} "
            "WHERE id = :id AND user_id = :user_id AND status IN :expected_statuses "
            f"RETURNING {select_cols}"
        ).bindparams(bindparam("expected_statuses", expanding=True))
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("update_if_status", err)
        return _serialize_row(row, trim_currency=True) if row is not None else None

    def list_reconcilable(self, limit: int = 200) -> List[Dict[str, Any]]:
        bounded = max(1, min(int(limit), 1000))
        tbl = "public.deployments" if self._is_pg else "deployments"
        select_cols = self._deployment_select_columns()
        stmt = text(
            f"SELECT {select_cols} FROM {tbl} "
            "WHERE provider_id IS NOT NULL AND status IN :statuses "
            "ORDER BY created_at ASC LIMIT :limit"
        ).bindparams(bindparam("statuses", expanding=True))
        try:
            with self._engine.connect() as conn:
                rows = conn.execute(
                    stmt,
                    {"statuses": ["provisioning", "running", "stopped", "failed"], "limit": bounded},
                ).mappings().all()
        except SQLAlchemyError as err:
            self._handle_sql_error("list_reconcilable", err)
        return [_serialize_row(r, trim_currency=True) for r in rows]

    def record_usage(self, row: Dict[str, Any]) -> None:
        """Persist a usage_records row idempotently (fixes missing Postgres usage recording)."""
        usage_id = self._uuid_str(row.get("id")) if row.get("id") is not None else str(uuid.uuid4())
        if not usage_id:
            raise DeploymentStoreError("Usage ID must be a valid UUID.")
        clean_user = _clean_user_id(row.get("user_id"))
        dep_id = self._uuid_str(row.get("deployment_id")) if row.get("deployment_id") is not None else None
        org_id = self._uuid_str(row.get("organization_id")) if row.get("organization_id") is not None else None
        order_id = self._uuid_str(row.get("order_id")) if row.get("order_id") is not None else None
        meta = row.get("metadata") if isinstance(row.get("metadata"), dict) else {}
        recorded_at = self._parse_ts(row.get("recorded_at")) or datetime.now(timezone.utc)
        currency = str(row.get("currency") or "INR").strip().upper()[:3] or "INR"
        params = {
            "id": usage_id,
            "user_id": clean_user,
            "organization_id": org_id,
            "deployment_id": dep_id,
            "order_id": order_id,
            "model_name": row.get("model_name"),
            "gpu_model": row.get("gpu_model"),
            "input_tokens": int(row.get("input_tokens") or 0),
            "output_tokens": int(row.get("output_tokens") or 0),
            "duration_seconds": float(row.get("duration_seconds") or 0),
            "amount": float(row.get("amount") or 0),
            "currency": currency,
            "recorded_at": recorded_at,
            "metadata": json.dumps(meta),
        }
        if self._is_pg:
            stmt = text(
                "INSERT INTO public.usage_records "
                "(id, user_id, organization_id, deployment_id, order_id, model_name, gpu_model, "
                "input_tokens, output_tokens, duration_seconds, amount, currency, recorded_at, metadata) "
                "VALUES (:id, :user_id, :organization_id, :deployment_id, :order_id, :model_name, :gpu_model, "
                ":input_tokens, :output_tokens, :duration_seconds, :amount, :currency, :recorded_at, CAST(:metadata AS jsonb)) "
                "ON CONFLICT (id) DO NOTHING"
            )
        else:
            stmt = text(
                "INSERT OR IGNORE INTO usage_records "
                "(id, user_id, organization_id, deployment_id, order_id, model_name, gpu_model, "
                "input_tokens, output_tokens, duration_seconds, amount, currency, recorded_at, metadata) "
                "VALUES (:id, :user_id, :organization_id, :deployment_id, :order_id, :model_name, :gpu_model, "
                ":input_tokens, :output_tokens, :duration_seconds, :amount, :currency, :recorded_at, :metadata)"
            )
        try:
            with self._engine.begin() as conn:
                conn.execute(stmt, params)
        except IntegrityError as err:
            pgcode = getattr(getattr(err, "orig", None), "pgcode", None)
            msg = str(getattr(err, "orig", err)).lower()
            if pgcode == "23505" or "unique" in msg or "duplicate key" in msg:
                return
            self._handle_sql_error("record_usage", err)
        except SQLAlchemyError as err:
            self._handle_sql_error("record_usage", err)

    def get_coupon(self, code: str) -> Optional[Dict[str, Any]]:
        clean = str(code or "").strip().upper()
        if not clean:
            return None
        cols = self._table_columns("coupons")
        if not cols:
            return None
        tbl = "public.coupons" if self._is_pg else "coupons"
        stmt = text(
            f"SELECT code, discount_type, discount_value, min_subtotal_inr, max_discount_inr, "
            f"max_uses, per_user_limit, valid_from, valid_until, is_active, portal_scope, description "
            f"FROM {tbl} WHERE code = :code LIMIT 1"
        )
        try:
            with self._engine.connect() as conn:
                row = conn.execute(stmt, {"code": clean}).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get_coupon", err)
        return _serialize_row(row) if row is not None else None

    def count_coupon_redemptions(self, code: str, user_id: Optional[str] = None) -> Dict[str, int]:
        clean = str(code or "").strip().upper()
        if not clean or not self._table_columns("coupon_redemptions"):
            return {"total": 0, "user": 0}
        tbl = "public.coupon_redemptions" if self._is_pg else "coupon_redemptions"
        try:
            with self._engine.connect() as conn:
                total_row = conn.execute(
                    text(f"SELECT count(*) AS cnt FROM {tbl} WHERE coupon_code = :code AND status IN ('reserved', 'applied')"),
                    {"code": clean},
                ).mappings().first()
                user_cnt = 0
                if user_id:
                    user_row = conn.execute(
                        text(
                            f"SELECT count(*) AS cnt FROM {tbl} "
                            "WHERE coupon_code = :code AND user_id = :user_id AND status IN ('reserved', 'applied')"
                        ),
                        {"code": clean, "user_id": _clean_user_id(user_id)},
                    ).mappings().first()
                    user_cnt = int((user_row or {}).get("cnt") or 0)
        except SQLAlchemyError as err:
            self._handle_sql_error("count_coupon_redemptions", err)
        return {"total": int((total_row or {}).get("cnt") or 0), "user": user_cnt}

    def record_coupon_redemption(self, redemption: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        if not self._table_columns("coupon_redemptions"):
            return None
        tbl = "public.coupon_redemptions" if self._is_pg else "coupon_redemptions"
        red_id = self._uuid_str(redemption.get("id")) if redemption.get("id") is not None else str(uuid.uuid4())
        dep_id = self._uuid_str(redemption.get("deployment_id")) if redemption.get("deployment_id") is not None else None
        order_id = self._uuid_str(redemption.get("order_id")) if redemption.get("order_id") is not None else None
        params = {
            "id": red_id,
            "user_id": _clean_user_id(str(redemption["user_id"])),
            "coupon_code": str(redemption["coupon_code"]).strip().upper(),
            "deployment_id": dep_id,
            "order_id": order_id,
            "discount_amount_inr": float(redemption.get("discount_amount_inr") or 0),
            "status": str(redemption.get("status") or "reserved"),
        }
        conflict = (
            " ON CONFLICT (deployment_id) WHERE deployment_id IS NOT NULL DO NOTHING"
            if self._is_pg and dep_id
            else ""
        )
        prefix = "INSERT OR IGNORE" if not self._is_pg else "INSERT"
        stmt = text(
            f"{prefix} INTO {tbl} (id, user_id, coupon_code, deployment_id, order_id, discount_amount_inr, status) "
            f"VALUES (:id, :user_id, :coupon_code, :deployment_id, :order_id, :discount_amount_inr, :status)"
            f"{conflict} RETURNING id, user_id, coupon_code, deployment_id, order_id, discount_amount_inr, status"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except IntegrityError:
            return None
        except SQLAlchemyError as err:
            self._handle_sql_error("record_coupon_redemption", err)
        return _serialize_row(row) if row is not None else None

    def update_coupon_redemption_status(
        self,
        *,
        user_id: str,
        deployment_id: str,
        status: str,
        order_id: Optional[str] = None,
    ) -> None:
        if not self._table_columns("coupon_redemptions"):
            return
        dep_id = self._uuid_str(deployment_id)
        if not dep_id:
            return
        tbl = "public.coupon_redemptions" if self._is_pg else "coupon_redemptions"
        ord_id = self._uuid_str(order_id) if order_id is not None else None
        sets = ["status = :status", "updated_at = :now"]
        params: Dict[str, Any] = {
            "status": status,
            "now": datetime.now(timezone.utc),
            "user_id": _clean_user_id(user_id),
            "deployment_id": dep_id,
        }
        if ord_id:
            sets.append("order_id = COALESCE(order_id, :order_id)")
            params["order_id"] = ord_id
        try:
            with self._engine.begin() as conn:
                conn.execute(
                    text(f"UPDATE {tbl} SET {', '.join(sets)} WHERE user_id = :user_id AND deployment_id = :deployment_id"),
                    params,
                )
        except SQLAlchemyError as err:
            self._handle_sql_error("update_coupon_redemption_status", err)

    def upsert_linked_order(self, order: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        order_cols = self._table_columns("orders")
        if not order_cols:
            return None
        dep_id = self._uuid_str(order.get("deployment_id")) if order.get("deployment_id") is not None else None
        uid = _clean_user_id(str(order["user_id"]))
        tbl = "public.orders" if self._is_pg else "orders"
        if dep_id:
            with self._engine.connect() as conn:
                existing = conn.execute(
                    text(
                        f"SELECT id, order_number, user_id, deployment_id, item_name, provider_name, "
                        f"duration_minutes, total_cost, currency, status, details FROM {tbl} "
                        "WHERE user_id = :user_id AND deployment_id = :deployment_id LIMIT 1"
                    ),
                    {"user_id": uid, "deployment_id": dep_id},
                ).mappings().first()
                if existing is not None:
                    return _serialize_row(existing, trim_currency=True)

        now_dt = datetime.now(timezone.utc)
        order_id = self._uuid_str(order.get("id")) if order.get("id") is not None else str(uuid.uuid4())
        details_val = order.get("details")
        details_str = json.dumps(details_val) if isinstance(details_val, dict) else (str(details_val) if details_val is not None else None)
        is_jsonb_details = self._is_pg and order_cols.get("details") in ("jsonb", "json")
        details_expr = "CAST(:details AS jsonb)" if is_jsonb_details else ":details"
        params = {
            "id": order_id,
            "order_number": order.get("order_number"),
            "user_id": uid,
            "organization_id": self._uuid_str(order.get("organization_id")) if order.get("organization_id") else None,
            "deployment_id": dep_id,
            "item_name": str(order.get("item_name") or "GPU Deployment"),
            "provider_name": str(order.get("provider_name") or "Inferxe Provider"),
            "order_date": self._parse_ts(order.get("order_date")) or now_dt,
            "duration_minutes": max(1, int(order.get("duration_minutes") or 60)),
            "total_cost": max(0.0, float(order.get("total_cost") or 0)),
            "currency": str(order.get("currency") or "INR").strip().upper()[:3] or "INR",
            "status": str(order.get("status") or "running"),
            "details": details_str,
            "created_at": now_dt,
            "updated_at": now_dt,
        }
        stmt = text(
            f"INSERT INTO {tbl} "
            "(id, order_number, user_id, organization_id, deployment_id, item_name, provider_name, "
            "order_date, duration_minutes, total_cost, currency, status, details, created_at, updated_at) "
            "VALUES (:id, :order_number, :user_id, :organization_id, :deployment_id, :item_name, :provider_name, "
            f":order_date, :duration_minutes, :total_cost, :currency, :status, {details_expr}, :created_at, :updated_at) "
            "RETURNING id, order_number, user_id, deployment_id, item_name, provider_name, duration_minutes, total_cost, currency, status, details"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
                return _serialize_row(row, trim_currency=True) if row is not None else None
        except IntegrityError:
            if dep_id:
                with self._engine.connect() as conn:
                    existing = conn.execute(
                        text(
                            f"SELECT id, order_number, user_id, deployment_id, item_name, provider_name, "
                            f"duration_minutes, total_cost, currency, status, details FROM {tbl} "
                            "WHERE user_id = :user_id AND deployment_id = :deployment_id LIMIT 1"
                        ),
                        {"user_id": uid, "deployment_id": dep_id},
                    ).mappings().first()
                    if existing is not None:
                        return _serialize_row(existing, trim_currency=True)
            raise
        except SQLAlchemyError as err:
            self._handle_sql_error("upsert_linked_order", err)
        return None

    def update_linked_order(
        self,
        user_id: str,
        deployment_id: str,
        *,
        status: Optional[str] = None,
        total_cost: Optional[float] = None,
        details_patch: Optional[Dict[str, Any]] = None,
    ) -> Optional[Dict[str, Any]]:
        order_cols = self._table_columns("orders")
        dep_id = self._uuid_str(deployment_id)
        if not order_cols or not dep_id:
            return None
        uid = _clean_user_id(user_id)
        tbl = "public.orders" if self._is_pg else "orders"
        with self._engine.begin() as conn:
            existing = conn.execute(
                text(f"SELECT id, details FROM {tbl} WHERE user_id = :user_id AND deployment_id = :deployment_id LIMIT 1"),
                {"user_id": uid, "deployment_id": dep_id},
            ).mappings().first()
            if existing is None:
                return None
            sets = ["updated_at = :updated_at"]
            params: Dict[str, Any] = {"id": str(existing["id"]), "user_id": uid, "updated_at": datetime.now(timezone.utc)}
            if status is not None:
                sets.append("status = :status")
                params["status"] = status
            if total_cost is not None:
                sets.append("total_cost = :total_cost")
                params["total_cost"] = max(0.0, float(total_cost))
            if details_patch:
                raw_det = existing.get("details")
                if isinstance(raw_det, str):
                    try:
                        cur_det = json.loads(raw_det)
                    except Exception:
                        cur_det = {}
                elif isinstance(raw_det, dict):
                    cur_det = dict(raw_det)
                else:
                    cur_det = {}
                params["details"] = json.dumps({**cur_det, **details_patch})
                is_jsonb_details = self._is_pg and order_cols.get("details") in ("jsonb", "json")
                sets.append("details = CAST(:details AS jsonb)" if is_jsonb_details else "details = :details")
            row = conn.execute(
                text(
                    f"UPDATE {tbl} SET {', '.join(sets)} WHERE id = :id AND user_id = :user_id "
                    "RETURNING id, order_number, user_id, deployment_id, item_name, provider_name, duration_minutes, total_cost, currency, status, details"
                ),
                params,
            ).mappings().first()
            return _serialize_row(row, trim_currency=True) if row is not None else None

    def record_event(self, event: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        event_type = str(event.get("event_type") or "").strip().lower()
        if event_type not in VALID_DEPLOYMENT_EVENT_TYPES:
            raise DeploymentStoreError(f"Unsupported deployment event type: {event_type!r}")
        dep_id = self._uuid_str(event.get("deployment_id"))
        if not dep_id:
            raise DeploymentStoreError("Deployment ID must be a valid UUID.")
        clean_user = _clean_user_id(str(event["user_id"]))
        meta = event.get("metadata") if isinstance(event.get("metadata"), dict) else {}
        idem = event.get("idempotency_key")
        params: Dict[str, Any] = {
            "id": str(uuid.uuid4()),
            "deployment_id": dep_id,
            "user_id": clean_user,
            "event_type": event_type,
            "previous_status": event.get("previous_status"),
            "new_status": str(event["new_status"]),
            "provider_id": event.get("provider_id"),
            "provider_instance_id": event.get("provider_instance_id"),
            "message": event.get("message"),
            "metadata": json.dumps(meta),
            "idempotency_key": idem,
            "created_at": self._parse_ts(event.get("created_at")) or datetime.now(timezone.utc),
        }
        tbl = "public.deployment_events" if self._is_pg else "deployment_events"
        meta_expr = "CAST(:metadata AS jsonb)" if self._is_pg else ":metadata"
        conflict_clause = (
            " ON CONFLICT (deployment_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING"
            if idem is not None
            else ""
        )
        stmt = text(
            f"INSERT INTO {tbl} ({DEPLOYMENT_EVENT_COLUMNS}) "
            f"VALUES (:id, :deployment_id, :user_id, :event_type, :previous_status, :new_status, "
            f":provider_id, :provider_instance_id, :message, {meta_expr}, :idempotency_key, :created_at)"
            f"{conflict_clause} "
            f"RETURNING {DEPLOYMENT_EVENT_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            try:
                self._handle_sql_error("record_event", err)
            except DeploymentConflictError:
                return None
        return _serialize_row(row) if row is not None else None

    def list_events(self, user_id: str, deployment_id: str, limit: int = 50, offset: int = 0) -> Dict[str, Any]:
        clean_id = self._uuid_str(deployment_id)
        if not clean_id:
            return {"events": [], "has_more": False}
        clean_user = _clean_user_id(user_id)
        bounded_limit = max(1, min(int(limit), 200))
        bounded_offset = max(0, int(offset))
        tbl = "public.deployment_events" if self._is_pg else "deployment_events"
        stmt = text(
            f"SELECT {DEPLOYMENT_EVENT_COLUMNS} FROM {tbl} "
            "WHERE deployment_id = :deployment_id AND user_id = :user_id "
            "ORDER BY created_at DESC, id DESC "
            "LIMIT :limit_plus_one OFFSET :offset"
        )
        try:
            with self._engine.connect() as conn:
                rows = conn.execute(
                    stmt,
                    {
                        "deployment_id": clean_id,
                        "user_id": clean_user,
                        "limit_plus_one": bounded_limit + 1,
                        "offset": bounded_offset,
                    },
                ).mappings().all()
        except SQLAlchemyError as err:
            self._handle_sql_error("list_events", err)
        serialized = [_serialize_row(r) for r in rows]
        has_more = len(serialized) > bounded_limit
        return {"events": serialized[:bounded_limit], "has_more": has_more}


def is_postgres_deployment_store_configured() -> bool:
    """Return True when direct PostgreSQL deployment storage should be used outside tests."""
    from isolation_guard import is_test_process
    if is_test_process():
        return False
    from inference.database import LEGACY_SQL_CONFIGURED, engine
    return bool(LEGACY_SQL_CONFIGURED and engine.dialect.name == "postgresql")


def get_deployment_repository():
    """FastAPI dependency returning the authoritative deployment repository."""
    if is_postgres_deployment_store_configured():
        return PostgresDeploymentRepository()
    return SupabaseDeploymentRepository()
