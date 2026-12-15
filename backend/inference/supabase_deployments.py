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


_DEPLOYMENT_COLUMNS_LIST = [c.strip() for c in DEPLOYMENT_COLUMNS.split(",")]
_UPDATABLE_DEPLOYMENT_COLUMNS = frozenset(_DEPLOYMENT_COLUMNS_LIST) - {"id", "user_id", "created_at"}
_TIMESTAMP_DEPLOYMENT_COLUMNS = frozenset({
    "last_status_sync_at", "started_at", "stopped_at", "created_at", "updated_at",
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
        now_dt = datetime.now(timezone.utc)
        insert_cols = []
        placeholders = []
        params: Dict[str, Any] = {}
        for col in _DEPLOYMENT_COLUMNS_LIST:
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
            f"RETURNING {DEPLOYMENT_COLUMNS}"
        ) if self._is_pg else text(
            f"INSERT INTO deployments ({', '.join(insert_cols)}) "
            f"VALUES ({', '.join(placeholders)}) "
            f"RETURNING {DEPLOYMENT_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                created = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("create", err)
        if created is None:
            raise DeploymentStoreUnavailableError("Unexpected response creating deployment.")
        return _serialize_row(created, trim_currency=True)

    def get(self, user_id: str, deployment_id: str) -> Optional[Dict[str, Any]]:
        clean_id = self._uuid_str(deployment_id)
        if not clean_id:
            return None
        clean_user = _clean_user_id(user_id)
        tbl = "public.deployments" if self._is_pg else "deployments"
        stmt = text(
            f"SELECT {DEPLOYMENT_COLUMNS} FROM {tbl} "
            "WHERE id = :id AND user_id = :user_id LIMIT 1"
        )
        try:
            with self._engine.connect() as conn:
                row = conn.execute(stmt, {"id": clean_id, "user_id": clean_user}).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get", err)
        return _serialize_row(row, trim_currency=True) if row is not None else None

    def get_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        tbl = "public.deployments" if self._is_pg else "deployments"
        stmt = text(
            f"SELECT {DEPLOYMENT_COLUMNS} FROM {tbl} "
            "WHERE user_id = :user_id AND idempotency_key = :key LIMIT 1"
        )
        try:
            with self._engine.connect() as conn:
                row = conn.execute(stmt, {"user_id": clean_user, "key": key}).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get_by_idempotency_key", err)
        return _serialize_row(row, trim_currency=True) if row is not None else None

    def list(self, user_id: str) -> List[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        tbl = "public.deployments" if self._is_pg else "deployments"
        stmt = text(
            f"SELECT {DEPLOYMENT_COLUMNS} FROM {tbl} "
            "WHERE user_id = :user_id AND provider_id IS NOT NULL "
            "ORDER BY created_at DESC"
        )
        try:
            with self._engine.connect() as conn:
                rows = conn.execute(stmt, {"user_id": clean_user}).mappings().all()
        except SQLAlchemyError as err:
            self._handle_sql_error("list", err)
        return [_serialize_row(r, trim_currency=True) for r in rows]

    def _build_update(self, fields: Dict[str, Any]) -> Tuple[List[str], Dict[str, Any]]:
        assignments: List[str] = []
        params: Dict[str, Any] = {}
        payload = dict(fields)
        if "updated_at" not in payload:
            payload["updated_at"] = datetime.now(timezone.utc)
        for col, val in payload.items():
            if col not in _UPDATABLE_DEPLOYMENT_COLUMNS:
                raise DeploymentStoreError(f"Unsupported deployment update column: {col!r}")
            if col == "metadata":
                meta = val if isinstance(val, dict) else {}
                params["metadata"] = json.dumps(meta)
                assignments.append("metadata = CAST(:metadata AS jsonb)" if self._is_pg else "metadata = :metadata")
            elif col in _TIMESTAMP_DEPLOYMENT_COLUMNS:
                params[col] = self._parse_ts(val)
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
        stmt = text(
            f"UPDATE {tbl} SET {', '.join(assignments)} "
            "WHERE id = :id AND user_id = :user_id "
            f"RETURNING {DEPLOYMENT_COLUMNS}"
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
        stmt = text(
            f"UPDATE {tbl} SET {', '.join(assignments)} "
            "WHERE id = :id AND user_id = :user_id AND status IN :expected_statuses "
            f"RETURNING {DEPLOYMENT_COLUMNS}"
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
        stmt = text(
            f"SELECT {DEPLOYMENT_COLUMNS} FROM {tbl} "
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
