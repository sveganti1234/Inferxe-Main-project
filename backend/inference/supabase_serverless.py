"""
supabase_serverless.py
======================
Dual persistence repository (PostgREST Supabase + direct SQLAlchemy PostgreSQL/SQLite)
for customer-owned Serverless GPU endpoints, jobs, and lifecycle events.

Strictly separate from Dedicated GPU (`public.deployments`). Every read and mutation
is scoped by authenticated `user_id`, and raw secret env values are never persisted.
"""

from __future__ import annotations

import json
import logging
import urllib.parse
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Tuple

from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from inference.supabase_config import SupabaseConfigurationError, SupabaseSettings, get_supabase_settings
from inference.supabase_deployments import is_postgres_deployment_store_configured
from inference.supabase_ssh_keys import _default_pooled_http_transport, _extract_sanitized_supabase_error

logger = logging.getLogger("inferxe.supabase_serverless")

TransportCallable = Callable[[str, str, Dict[str, str], Optional[bytes], float], Tuple[int, Dict[str, str], bytes]]

ENDPOINT_COLUMNS = (
    "id,user_id,name,provider_id,provider_name,provider_endpoint_id,region,gpu_profile_id,"
    "gpu_model,endpoint_url,status,active_workers,min_workers,max_workers,saved_min_workers,"
    "saved_max_workers,request_count,container_image,workload_config,env_var_keys,autoscaling,"
    "execution_timeout_seconds,error_message,idempotency_key,last_status_sync_at,created_at,updated_at"
)
JOB_COLUMNS = (
    "id,user_id,endpoint_id,provider_id,provider_endpoint_id,provider_job_id,endpoint_name,"
    "status,submitted_at,duration_seconds,result,error,idempotency_key,created_at,updated_at"
)
EVENT_COLUMNS = "id,endpoint_id,user_id,event_type,message,created_at"

_JSON_COLS = frozenset({"env_var_keys", "autoscaling", "result"})
_TS_COLS = frozenset({"last_status_sync_at", "submitted_at", "created_at", "updated_at"})
_UPDATABLE_EP_COLS = frozenset({
    "provider_endpoint_id",
    "endpoint_url",
    "status",
    "active_workers",
    "min_workers",
    "max_workers",
    "saved_min_workers",
    "saved_max_workers",
    "request_count",
    "container_image",
    "workload_config",
    "env_var_keys",
    "autoscaling",
    "execution_timeout_seconds",
    "error_message",
    "last_status_sync_at",
    "updated_at",
})
_UPDATABLE_JOB_COLS = frozenset({
    "provider_job_id",
    "status",
    "duration_seconds",
    "result",
    "error",
    "updated_at",
})


class ServerlessStoreError(RuntimeError):
    """Base error raised by the serverless persistence repository."""


class ServerlessStoreUnavailableError(ServerlessStoreError):
    """Serverless storage is unreachable, misconfigured, or schema migration is missing."""


class ServerlessConflictError(ServerlessStoreError):
    """Unique idempotency or provider resource constraint violated."""


def _clean_user_id(user_id: Any) -> str:
    if not isinstance(user_id, str) or not user_id.strip() or any(c in user_id for c in "\r\n\x00"):
        raise ServerlessStoreError("Authenticated user ID is required.")
    return user_id.strip()


def _parse_uuid(value: Any) -> Optional[str]:
    if value is None:
        return None
    try:
        return str(uuid.UUID(str(value).strip()))
    except (ValueError, TypeError):
        return None


def _serialize_row(mapping: Any) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in dict(mapping).items():
        if isinstance(v, uuid.UUID):
            out[k] = str(v)
        elif isinstance(v, datetime):
            out[k] = v.isoformat()
        elif k in _JSON_COLS:
            if isinstance(v, str):
                try:
                    out[k] = json.loads(v)
                except Exception:
                    out[k] = [] if k == "env_var_keys" else ({} if k == "autoscaling" else v)
            else:
                out[k] = v
        else:
            out[k] = v
    return out


class SupabaseServerlessRepository:
    """PostgREST repository for `public.serverless_*` tables."""

    def __init__(
        self,
        settings: Optional[SupabaseSettings] = None,
        timeout: float = 10.0,
        transport: Optional[TransportCallable] = None,
    ) -> None:
        self._settings = settings
        self.timeout = timeout
        self._transport = transport or _default_pooled_http_transport

    def _request(
        self,
        method: str,
        resource: str,
        params: Dict[str, str],
        payload: Optional[Dict[str, Any]] = None,
        prefer: Optional[str] = None,
    ) -> Any:
        try:
            settings = self._settings or get_supabase_settings()
        except SupabaseConfigurationError as err:
            raise ServerlessStoreUnavailableError("Serverless database is not configured.") from err

        url = f"{settings.rest_url(resource)}?{urllib.parse.urlencode(params, safe='.,()')}"
        headers = settings.auth_headers(extra_headers={"Prefer": prefer} if prefer else None)
        body = json.dumps(payload).encode("utf-8") if payload is not None else None
        try:
            status_code, _headers, resp_body = self._transport(method, url, headers, body, self.timeout)
        except Exception as err:
            logger.error("Supabase serverless %s failed (%s).", method, type(err).__name__)
            raise ServerlessStoreUnavailableError("Serverless database is temporarily unavailable.") from err

        if status_code >= 400:
            pg_code, _msg, _details = _extract_sanitized_supabase_error(status_code, resp_body)
            logger.warning("Supabase serverless %s %s rejected (status=%s, code=%s).", method, resource, status_code, pg_code)
            if pg_code == "23505" or status_code == 409:
                raise ServerlessConflictError("Duplicate serverless resource or idempotency key.")
            if pg_code in ("PGRST205", "42P01") or status_code >= 500 or status_code in (401, 403):
                raise ServerlessStoreUnavailableError("Serverless storage is unavailable or migration 039 is not applied.")
            raise ServerlessStoreError("Serverless database rejected the request.")
        if not resp_body:
            return None
        try:
            return json.loads(resp_body.decode("utf-8"))
        except Exception as err:
            raise ServerlessStoreUnavailableError("Received invalid response from serverless database.") from err

    def _rows(self, data: Any) -> List[Dict[str, Any]]:
        if not isinstance(data, list):
            raise ServerlessStoreUnavailableError("Unexpected response from serverless database.")
        return [_serialize_row(r) for r in data if isinstance(r, dict)]

    def create_endpoint(self, row: Dict[str, Any]) -> Dict[str, Any]:
        clean = dict(row)
        clean["user_id"] = _clean_user_id(clean.get("user_id"))
        rows = self._rows(
            self._request("POST", "serverless_endpoints", {"select": ENDPOINT_COLUMNS}, payload=clean, prefer="return=representation")
        )
        if len(rows) != 1:
            raise ServerlessStoreUnavailableError("Unexpected response creating serverless endpoint.")
        return rows[0]

    def get_endpoint(self, user_id: str, endpoint_id: str, *, include_deleted: bool = False) -> Optional[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        as_uuid = _parse_uuid(endpoint_id)
        params: Dict[str, str] = {"select": ENDPOINT_COLUMNS, "user_id": f"eq.{clean_user}", "limit": "1"}
        if as_uuid:
            params["id"] = f"eq.{as_uuid}"
        else:
            params["provider_endpoint_id"] = f"eq.{endpoint_id.strip()}"
        if not include_deleted:
            params["status"] = "neq.deleted"
        rows = self._rows(self._request("GET", "serverless_endpoints", params))
        return rows[0] if rows else None

    def get_endpoint_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        rows = self._rows(
            self._request(
                "GET",
                "serverless_endpoints",
                {
                    "select": ENDPOINT_COLUMNS,
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "idempotency_key": f"eq.{key}",
                    "limit": "1",
                },
            )
        )
        return rows[0] if rows else None

    def list_endpoints(self, user_id: str, *, include_deleted: bool = False) -> List[Dict[str, Any]]:
        params = {
            "select": ENDPOINT_COLUMNS,
            "user_id": f"eq.{_clean_user_id(user_id)}",
            "order": "created_at.desc",
        }
        if not include_deleted:
            params["status"] = "neq.deleted"
        return self._rows(self._request("GET", "serverless_endpoints", params))

    def update_endpoint(self, user_id: str, endpoint_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean_id = _parse_uuid(endpoint_id)
        if not clean_id:
            return None
        payload = {k: v for k, v in fields.items() if k in _UPDATABLE_EP_COLS}
        payload.setdefault("updated_at", datetime.now(timezone.utc).isoformat())
        rows = self._rows(
            self._request(
                "PATCH",
                "serverless_endpoints",
                {"select": ENDPOINT_COLUMNS, "id": f"eq.{clean_id}", "user_id": f"eq.{_clean_user_id(user_id)}"},
                payload=payload,
                prefer="return=representation",
            )
        )
        return rows[0] if rows else None

    def record_event(self, user_id: str, endpoint_id: str, event_type: str, message: str) -> Optional[Dict[str, Any]]:
        clean_id = _parse_uuid(endpoint_id)
        if not clean_id:
            return None
        rows = self._rows(
            self._request(
                "POST",
                "serverless_endpoint_events",
                {"select": EVENT_COLUMNS},
                payload={
                    "endpoint_id": clean_id,
                    "user_id": _clean_user_id(user_id),
                    "event_type": event_type,
                    "message": message[:500],
                },
                prefer="return=representation",
            )
        )
        return rows[0] if rows else None

    def list_events(self, user_id: str, endpoint_id: str, limit: int = 20) -> List[Dict[str, Any]]:
        clean_id = _parse_uuid(endpoint_id)
        if not clean_id:
            return []
        return self._rows(
            self._request(
                "GET",
                "serverless_endpoint_events",
                {
                    "select": EVENT_COLUMNS,
                    "endpoint_id": f"eq.{clean_id}",
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "order": "created_at.desc",
                    "limit": str(max(1, min(int(limit), 100))),
                },
            )
        )

    def create_job(self, row: Dict[str, Any]) -> Dict[str, Any]:
        clean = dict(row)
        clean["user_id"] = _clean_user_id(clean.get("user_id"))
        rows = self._rows(
            self._request("POST", "serverless_jobs", {"select": JOB_COLUMNS}, payload=clean, prefer="return=representation")
        )
        if len(rows) != 1:
            raise ServerlessStoreUnavailableError("Unexpected response creating serverless job.")
        return rows[0]

    def get_job(self, user_id: str, job_id: str) -> Optional[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        as_uuid = _parse_uuid(job_id)
        if as_uuid:
            rows = self._rows(
                self._request(
                    "GET",
                    "serverless_jobs",
                    {"select": JOB_COLUMNS, "id": f"eq.{as_uuid}", "user_id": f"eq.{clean_user}", "limit": "1"},
                )
            )
            if rows:
                return rows[0]
        rows = self._rows(
            self._request(
                "GET",
                "serverless_jobs",
                {
                    "select": JOB_COLUMNS,
                    "provider_job_id": f"eq.{str(job_id).strip()}",
                    "user_id": f"eq.{clean_user}",
                    "limit": "1",
                },
            )
        )
        return rows[0] if rows else None

    def get_job_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        rows = self._rows(
            self._request(
                "GET",
                "serverless_jobs",
                {
                    "select": JOB_COLUMNS,
                    "user_id": f"eq.{_clean_user_id(user_id)}",
                    "idempotency_key": f"eq.{key}",
                    "limit": "1",
                },
            )
        )
        return rows[0] if rows else None

    def list_jobs(self, user_id: str, endpoint_id: Optional[str] = None, limit: int = 100) -> List[Dict[str, Any]]:
        params: Dict[str, str] = {
            "select": JOB_COLUMNS,
            "user_id": f"eq.{_clean_user_id(user_id)}",
            "order": "submitted_at.desc",
            "limit": str(max(1, min(int(limit), 200))),
        }
        if endpoint_id:
            clean_ep = _parse_uuid(endpoint_id)
            if clean_ep:
                params["endpoint_id"] = f"eq.{clean_ep}"
            else:
                params["provider_endpoint_id"] = f"eq.{endpoint_id.strip()}"
        return self._rows(self._request("GET", "serverless_jobs", params))

    def update_job(self, user_id: str, job_row_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean_id = _parse_uuid(job_row_id)
        if not clean_id:
            return None
        payload = {k: v for k, v in fields.items() if k in _UPDATABLE_JOB_COLS}
        payload.setdefault("updated_at", datetime.now(timezone.utc).isoformat())
        rows = self._rows(
            self._request(
                "PATCH",
                "serverless_jobs",
                {"select": JOB_COLUMNS, "id": f"eq.{clean_id}", "user_id": f"eq.{_clean_user_id(user_id)}"},
                payload=payload,
                prefer="return=representation",
            )
        )
        return rows[0] if rows else None


class PostgresServerlessRepository:
    """SQLAlchemy PostgreSQL/SQLite repository mirroring `SupabaseServerlessRepository`."""

    def __init__(self, engine: Optional[Any] = None) -> None:
        if engine is None:
            from inference.database import engine as app_engine

            engine = app_engine
        self._engine = engine
        self._is_pg = getattr(getattr(engine, "dialect", None), "name", "") == "postgresql"

    def ensure_sqlite_schema(self) -> None:
        """Create local SQLite tables ONLY when running against an isolated SQLite engine (tests)."""
        if self._is_pg:
            return
        ddl = [
            """CREATE TABLE IF NOT EXISTS serverless_endpoints (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                name TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                provider_name TEXT NOT NULL,
                provider_endpoint_id TEXT,
                region TEXT NOT NULL,
                gpu_profile_id TEXT NOT NULL,
                gpu_model TEXT NOT NULL,
                endpoint_url TEXT,
                status TEXT NOT NULL,
                active_workers INTEGER NOT NULL DEFAULT 0,
                min_workers INTEGER NOT NULL DEFAULT 0,
                max_workers INTEGER NOT NULL DEFAULT 1,
                saved_min_workers INTEGER,
                saved_max_workers INTEGER,
                request_count INTEGER NOT NULL DEFAULT 0,
                container_image TEXT NOT NULL,
                workload_config TEXT,
                env_var_keys TEXT NOT NULL DEFAULT '[]',
                autoscaling TEXT NOT NULL DEFAULT '{}',
                execution_timeout_seconds INTEGER NOT NULL DEFAULT 300,
                error_message TEXT,
                idempotency_key TEXT,
                last_status_sync_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(user_id, idempotency_key)
            )""",
            """CREATE TABLE IF NOT EXISTS serverless_jobs (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                endpoint_id TEXT NOT NULL,
                provider_id TEXT NOT NULL,
                provider_endpoint_id TEXT,
                provider_job_id TEXT,
                endpoint_name TEXT NOT NULL,
                status TEXT NOT NULL,
                submitted_at TEXT NOT NULL,
                duration_seconds REAL,
                result TEXT,
                error TEXT,
                idempotency_key TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                UNIQUE(user_id, idempotency_key)
            )""",
            """CREATE TABLE IF NOT EXISTS serverless_endpoint_events (
                id TEXT PRIMARY KEY,
                endpoint_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                event_type TEXT NOT NULL,
                message TEXT NOT NULL,
                created_at TEXT NOT NULL
            )""",
        ]
        with self._engine.begin() as conn:
            for stmt in ddl:
                conn.execute(text(stmt))

    def _tbl(self, name: str) -> str:
        return f"public.{name}" if self._is_pg else name

    def _parse_ts(self, value: Any) -> Any:
        if not self._is_pg:
            if isinstance(value, datetime):
                return value.isoformat()
            return value
        if value is None or isinstance(value, datetime):
            return value
        if isinstance(value, str) and value.strip():
            return datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        return value

    def _json_bind(self, col: str, val: Any) -> Tuple[str, Any]:
        serialized = json.dumps(val) if val is not None else None
        if self._is_pg:
            return (f"CAST(:{col} AS jsonb)" if serialized is not None else f":{col}"), serialized
        return f":{col}", serialized

    def _handle_sql_error(self, op: str, err: SQLAlchemyError) -> None:
        if isinstance(err, IntegrityError):
            pgcode = getattr(getattr(err, "orig", None), "pgcode", None)
            msg = str(getattr(err, "orig", err)).lower()
            if pgcode == "23505" or "unique" in msg or "duplicate key" in msg:
                raise ServerlessConflictError("Duplicate serverless resource or idempotency key.") from err
            raise ServerlessStoreError(f"Serverless database rejected {op}.") from err
        logger.error("PostgreSQL serverless %s failed (%s).", op, type(err).__name__)
        raise ServerlessStoreUnavailableError("Serverless database is temporarily unavailable.") from err

    def create_endpoint(self, row: Dict[str, Any]) -> Dict[str, Any]:
        clean_user = _clean_user_id(row.get("user_id"))
        row_id = _parse_uuid(row.get("id")) or str(uuid.uuid4())
        now_dt = datetime.now(timezone.utc)
        cols = [c.strip() for c in ENDPOINT_COLUMNS.split(",")]
        insert_cols: List[str] = []
        placeholders: List[str] = []
        params: Dict[str, Any] = {}
        for col in cols:
            if col == "id":
                params[col] = row_id
            elif col == "user_id":
                params[col] = clean_user
            elif col in ("created_at", "updated_at"):
                params[col] = self._parse_ts(row.get(col) or now_dt)
            elif col in _JSON_COLS:
                expr, bound = self._json_bind(col, row.get(col, [] if col == "env_var_keys" else {}))
                params[col] = bound
                insert_cols.append(col)
                placeholders.append(expr)
                continue
            elif col in _TS_COLS:
                if row.get(col) is None:
                    continue
                params[col] = self._parse_ts(row.get(col))
            elif col in row:
                params[col] = row[col]
            else:
                continue
            insert_cols.append(col)
            placeholders.append(f":{col}")

        stmt = text(
            f"INSERT INTO {self._tbl('serverless_endpoints')} ({', '.join(insert_cols)}) "
            f"VALUES ({', '.join(placeholders)}) RETURNING {ENDPOINT_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                created = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("create_endpoint", err)
        if created is None:
            raise ServerlessStoreUnavailableError("Unexpected response creating serverless endpoint.")
        return _serialize_row(created)

    def get_endpoint(self, user_id: str, endpoint_id: str, *, include_deleted: bool = False) -> Optional[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        as_uuid = _parse_uuid(endpoint_id)
        deleted_filter = "" if include_deleted else " AND status != 'deleted'"
        if as_uuid:
            where = f"id = :target AND user_id = :user_id{deleted_filter}"
            target = as_uuid
        else:
            where = f"provider_endpoint_id = :target AND user_id = :user_id{deleted_filter}"
            target = endpoint_id.strip()
        stmt = text(f"SELECT {ENDPOINT_COLUMNS} FROM {self._tbl('serverless_endpoints')} WHERE {where} LIMIT 1")
        try:
            with self._engine.connect() as conn:
                row = conn.execute(stmt, {"target": target, "user_id": clean_user}).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get_endpoint", err)
        return _serialize_row(row) if row is not None else None

    def get_endpoint_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        stmt = text(
            f"SELECT {ENDPOINT_COLUMNS} FROM {self._tbl('serverless_endpoints')} "
            "WHERE user_id = :user_id AND idempotency_key = :key LIMIT 1"
        )
        try:
            with self._engine.connect() as conn:
                row = conn.execute(stmt, {"user_id": _clean_user_id(user_id), "key": key}).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get_endpoint_by_idempotency_key", err)
        return _serialize_row(row) if row is not None else None

    def list_endpoints(self, user_id: str, *, include_deleted: bool = False) -> List[Dict[str, Any]]:
        deleted_filter = "" if include_deleted else " AND status != 'deleted'"
        stmt = text(
            f"SELECT {ENDPOINT_COLUMNS} FROM {self._tbl('serverless_endpoints')} "
            f"WHERE user_id = :user_id{deleted_filter} ORDER BY created_at DESC"
        )
        try:
            with self._engine.connect() as conn:
                rows = conn.execute(stmt, {"user_id": _clean_user_id(user_id)}).mappings().all()
        except SQLAlchemyError as err:
            self._handle_sql_error("list_endpoints", err)
        return [_serialize_row(r) for r in rows]

    def update_endpoint(self, user_id: str, endpoint_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean_id = _parse_uuid(endpoint_id)
        if not clean_id:
            return None
        clean_user = _clean_user_id(user_id)
        payload = {k: v for k, v in fields.items() if k in _UPDATABLE_EP_COLS}
        payload.setdefault("updated_at", datetime.now(timezone.utc))
        assignments: List[str] = []
        params: Dict[str, Any] = {"id": clean_id, "user_id": clean_user}
        for col, val in payload.items():
            if col in _JSON_COLS:
                expr, bound = self._json_bind(col, val)
                params[col] = bound
                assignments.append(f"{col} = {expr}")
            elif col in _TS_COLS:
                params[col] = self._parse_ts(val)
                assignments.append(f"{col} = :{col}")
            else:
                params[col] = val
                assignments.append(f"{col} = :{col}")
        stmt = text(
            f"UPDATE {self._tbl('serverless_endpoints')} SET {', '.join(assignments)} "
            f"WHERE id = :id AND user_id = :user_id RETURNING {ENDPOINT_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("update_endpoint", err)
        return _serialize_row(row) if row is not None else None

    def record_event(self, user_id: str, endpoint_id: str, event_type: str, message: str) -> Optional[Dict[str, Any]]:
        clean_id = _parse_uuid(endpoint_id)
        if not clean_id:
            return None
        params = {
            "id": str(uuid.uuid4()),
            "endpoint_id": clean_id,
            "user_id": _clean_user_id(user_id),
            "event_type": event_type,
            "message": message[:500],
            "created_at": self._parse_ts(datetime.now(timezone.utc)),
        }
        stmt = text(
            f"INSERT INTO {self._tbl('serverless_endpoint_events')} ({EVENT_COLUMNS}) "
            f"VALUES (:id, :endpoint_id, :user_id, :event_type, :message, :created_at) RETURNING {EVENT_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("record_event", err)
        return _serialize_row(row) if row is not None else None

    def list_events(self, user_id: str, endpoint_id: str, limit: int = 20) -> List[Dict[str, Any]]:
        clean_id = _parse_uuid(endpoint_id)
        if not clean_id:
            return []
        stmt = text(
            f"SELECT {EVENT_COLUMNS} FROM {self._tbl('serverless_endpoint_events')} "
            "WHERE endpoint_id = :endpoint_id AND user_id = :user_id "
            "ORDER BY created_at DESC LIMIT :limit"
        )
        try:
            with self._engine.connect() as conn:
                rows = conn.execute(
                    stmt,
                    {
                        "endpoint_id": clean_id,
                        "user_id": _clean_user_id(user_id),
                        "limit": max(1, min(int(limit), 100)),
                    },
                ).mappings().all()
        except SQLAlchemyError as err:
            self._handle_sql_error("list_events", err)
        return [_serialize_row(r) for r in rows]

    def create_job(self, row: Dict[str, Any]) -> Dict[str, Any]:
        clean_user = _clean_user_id(row.get("user_id"))
        row_id = _parse_uuid(row.get("id")) or str(uuid.uuid4())
        ep_id = _parse_uuid(row.get("endpoint_id"))
        if not ep_id:
            raise ServerlessStoreError("endpoint_id must be a valid UUID.")
        now_dt = datetime.now(timezone.utc)
        cols = [c.strip() for c in JOB_COLUMNS.split(",")]
        insert_cols: List[str] = []
        placeholders: List[str] = []
        params: Dict[str, Any] = {}
        for col in cols:
            if col == "id":
                params[col] = row_id
            elif col == "user_id":
                params[col] = clean_user
            elif col == "endpoint_id":
                params[col] = ep_id
            elif col in ("submitted_at", "created_at", "updated_at"):
                params[col] = self._parse_ts(row.get(col) or now_dt)
            elif col == "result":
                expr, bound = self._json_bind(col, row.get("result"))
                params[col] = bound
                insert_cols.append(col)
                placeholders.append(expr)
                continue
            elif col in row:
                params[col] = row[col]
            else:
                continue
            insert_cols.append(col)
            placeholders.append(f":{col}")

        stmt = text(
            f"INSERT INTO {self._tbl('serverless_jobs')} ({', '.join(insert_cols)}) "
            f"VALUES ({', '.join(placeholders)}) RETURNING {JOB_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                created = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("create_job", err)
        if created is None:
            raise ServerlessStoreUnavailableError("Unexpected response creating serverless job.")
        return _serialize_row(created)

    def get_job(self, user_id: str, job_id: str) -> Optional[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        as_uuid = _parse_uuid(job_id)
        tbl = self._tbl("serverless_jobs")
        try:
            with self._engine.connect() as conn:
                if as_uuid:
                    row = conn.execute(
                        text(f"SELECT {JOB_COLUMNS} FROM {tbl} WHERE id = :target AND user_id = :user_id LIMIT 1"),
                        {"target": as_uuid, "user_id": clean_user},
                    ).mappings().first()
                    if row is not None:
                        return _serialize_row(row)
                row = conn.execute(
                    text(
                        f"SELECT {JOB_COLUMNS} FROM {tbl} "
                        "WHERE provider_job_id = :target AND user_id = :user_id LIMIT 1"
                    ),
                    {"target": str(job_id).strip(), "user_id": clean_user},
                ).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get_job", err)
        return _serialize_row(row) if row is not None else None

    def get_job_by_idempotency_key(self, user_id: str, key: str) -> Optional[Dict[str, Any]]:
        stmt = text(
            f"SELECT {JOB_COLUMNS} FROM {self._tbl('serverless_jobs')} "
            "WHERE user_id = :user_id AND idempotency_key = :key LIMIT 1"
        )
        try:
            with self._engine.connect() as conn:
                row = conn.execute(stmt, {"user_id": _clean_user_id(user_id), "key": key}).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("get_job_by_idempotency_key", err)
        return _serialize_row(row) if row is not None else None

    def list_jobs(self, user_id: str, endpoint_id: Optional[str] = None, limit: int = 100) -> List[Dict[str, Any]]:
        clean_user = _clean_user_id(user_id)
        params: Dict[str, Any] = {"user_id": clean_user, "limit": max(1, min(int(limit), 200))}
        ep_clause = ""
        if endpoint_id:
            clean_ep = _parse_uuid(endpoint_id)
            if clean_ep:
                ep_clause = " AND endpoint_id = :ep_target"
                params["ep_target"] = clean_ep
            else:
                ep_clause = " AND provider_endpoint_id = :ep_target"
                params["ep_target"] = endpoint_id.strip()
        stmt = text(
            f"SELECT {JOB_COLUMNS} FROM {self._tbl('serverless_jobs')} "
            f"WHERE user_id = :user_id{ep_clause} ORDER BY submitted_at DESC LIMIT :limit"
        )
        try:
            with self._engine.connect() as conn:
                rows = conn.execute(stmt, params).mappings().all()
        except SQLAlchemyError as err:
            self._handle_sql_error("list_jobs", err)
        return [_serialize_row(r) for r in rows]

    def update_job(self, user_id: str, job_row_id: str, fields: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        clean_id = _parse_uuid(job_row_id)
        if not clean_id:
            return None
        payload = {k: v for k, v in fields.items() if k in _UPDATABLE_JOB_COLS}
        payload.setdefault("updated_at", datetime.now(timezone.utc))
        assignments: List[str] = []
        params: Dict[str, Any] = {"id": clean_id, "user_id": _clean_user_id(user_id)}
        for col, val in payload.items():
            if col == "result":
                expr, bound = self._json_bind(col, val)
                params[col] = bound
                assignments.append(f"{col} = {expr}")
            elif col in _TS_COLS:
                params[col] = self._parse_ts(val)
                assignments.append(f"{col} = :{col}")
            else:
                params[col] = val
                assignments.append(f"{col} = :{col}")
        stmt = text(
            f"UPDATE {self._tbl('serverless_jobs')} SET {', '.join(assignments)} "
            f"WHERE id = :id AND user_id = :user_id RETURNING {JOB_COLUMNS}"
        )
        try:
            with self._engine.begin() as conn:
                row = conn.execute(stmt, params).mappings().first()
        except SQLAlchemyError as err:
            self._handle_sql_error("update_job", err)
        return _serialize_row(row) if row is not None else None


def get_serverless_repository():
    """Return authoritative serverless persistence store (PostgreSQL direct or Supabase PostgREST)."""
    if is_postgres_deployment_store_configured():
        return PostgresServerlessRepository()
    return SupabaseServerlessRepository()
