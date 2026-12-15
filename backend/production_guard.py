"""
Runtime production isolation for local development (Python services).

Active when INFERXE_ENV=development, or whenever INFERXE_DEVELOPMENT_SUPABASE_REF is set. Render sets
INFERXE_ENV=production and neither guard variable (render.yaml), so deployed services are unaffected.

While active, every Supabase REST URL and PostgreSQL target must belong to exactly one project: the
development project named in INFERXE_DEVELOPMENT_SUPABASE_REF. Anything else is refused before any network
I/O: the production project(s) listed in INFERXE_PRODUCTION_SUPABASE_HOSTS, every other project, unknown or
malformed hosts, insecure remote database connections, URL parameters and PG* variables that could redirect a
connection. A missing or invalid guard configuration refuses every connection (fail closed).

Hosts are parsed and compared exactly (no substring matching). Messages name variables and categories only,
never URLs, hosts, users, keys or passwords.
"""

import os
import re
from typing import Iterable, Mapping, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlsplit

DEV_REF_VAR = "INFERXE_DEVELOPMENT_SUPABASE_REF"
PRODUCTION_HOSTS_VAR = "INFERXE_PRODUCTION_SUPABASE_HOSTS"

_REF = r"[a-z0-9]{20}"
_PROJECT_HOST = re.compile(rf"({_REF})\.supabase\.co")
_DIRECT_DB_HOST = re.compile(rf"db\.({_REF})\.supabase\.co")
_POOLER_HOST = re.compile(r"aws-\d+-[a-z]{2}(?:-[a-z]+)+-\d+\.pooler\.supabase\.com")
_POOLER_USER = re.compile(rf"[a-z_][a-z0-9_]*\.({_REF})")
_PLAIN_ROLE = re.compile(r"[a-z_][a-z0-9_]*")
LOOPBACK_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})
SECURE_SSLMODES = frozenset({"require", "verify-ca", "verify-full"})
DIRECT_PORTS = frozenset({5432})
POOLER_PORTS = frozenset({5432, 6543})  # session mode, transaction mode
# libpq reads these when a parameter is not given explicitly (PGHOSTADDR even when host is given): any of them
# could send a connection somewhere other than the checked target.
REDIRECT_ENV_VARS = ("PGHOST", "PGHOSTADDR", "PGPORT", "PGUSER", "PGDATABASE", "PGSERVICE", "PGSERVICEFILE",
                     "PGOPTIONS", "PGSSLMODE", "PGREQUIRESSL", "PGTARGETSESSIONATTRS")


class ProductionGuardError(RuntimeError):
    """A connection target or the guard configuration is not allowed in local development."""


def _env(env: Optional[Mapping[str, str]]) -> Mapping[str, str]:
    return os.environ if env is None else env


def is_active(env: Optional[Mapping[str, str]] = None) -> bool:
    e = _env(env)
    return (e.get("INFERXE_ENV") or "").strip().lower() == "development" or bool((e.get(DEV_REF_VAR) or "").strip())


def guard_config(env: Optional[Mapping[str, str]] = None) -> Tuple[str, frozenset]:
    """(development ref, production refs). Raises ProductionGuardError when missing or invalid."""
    e = _env(env)
    dev_ref = (e.get(DEV_REF_VAR) or "").strip()
    if not re.fullmatch(_REF, dev_ref):
        raise ProductionGuardError(
            f"[production-guard] {DEV_REF_VAR} is missing or is not a 20-character project reference; "
            "refusing every Supabase and database connection in development.")
    entries = [h.strip() for h in (e.get(PRODUCTION_HOSTS_VAR) or "").split(",") if h.strip()]
    prod_refs = set()
    for entry in entries:
        m = _PROJECT_HOST.fullmatch(entry)
        if not m:
            raise ProductionGuardError(
                f"[production-guard] {PRODUCTION_HOSTS_VAR} must list <ref>.supabase.co hostnames only; "
                "refusing every Supabase and database connection in development.")
        prod_refs.add(m.group(1))
    if not prod_refs:
        raise ProductionGuardError(
            f"[production-guard] {PRODUCTION_HOSTS_VAR} is missing; refusing every Supabase and database "
            "connection in development.")
    if dev_ref in prod_refs:
        raise ProductionGuardError(
            f"[production-guard] {DEV_REF_VAR} names a production project; refusing every connection.")
    return dev_ref, frozenset(prod_refs)


def _check_ref(ref: str, dev_ref: str, prod_refs: Iterable[str], label: str) -> None:
    if ref in prod_refs:
        raise ProductionGuardError(f"[production-guard] {label}: the PRODUCTION Supabase project is not allowed "
                                   "in development.")
    if ref != dev_ref:
        raise ProductionGuardError(f"[production-guard] {label}: only the configured development Supabase project "
                                   f"({DEV_REF_VAR}) is allowed in development.")


def _normal_host(host: str) -> str:
    h = (host or "").strip().lower()
    return h[:-1] if h.endswith(".") else h


def assert_rest_url_allowed(url: str, label: str = "Supabase REST", env: Optional[Mapping[str, str]] = None) -> None:
    """Allow only https://<development ref>.supabase.co, or a loopback URL (the explicit local REST mock)."""
    if not is_active(env):
        return
    dev_ref, prod_refs = guard_config(env)
    raw = (url or "").strip()
    try:
        parts = urlsplit(raw)
        host = _normal_host(parts.hostname or "")
        port = parts.port
    except ValueError:
        raise ProductionGuardError(f"[production-guard] {label}: URL is malformed.") from None
    if "@" in parts.netloc or "%" in parts.netloc or not host:
        raise ProductionGuardError(f"[production-guard] {label}: URL host is malformed or carries credentials.")
    if host in LOOPBACK_HOSTS:
        if parts.scheme not in ("http", "https"):
            raise ProductionGuardError(f"[production-guard] {label}: loopback URL must use http or https.")
        return  # the local REST mock (INFERXE_LOCAL_MOCK_SUPABASE=1) never leaves this machine
    m = _PROJECT_HOST.fullmatch(host)
    if not m:
        raise ProductionGuardError(f"[production-guard] {label}: host is not a Supabase project host.")
    _check_ref(m.group(1), dev_ref, prod_refs, label)
    if parts.scheme != "https" or port not in (None, 443):
        raise ProductionGuardError(f"[production-guard] {label}: remote Supabase URLs must use https on port 443.")


def assert_database_target_allowed(host: Optional[str], user: Optional[str], port, dbname: Optional[str],
                                   sslmode: Optional[str], query_keys: Iterable[str] = (),
                                   label: str = "PostgreSQL", env: Optional[Mapping[str, str]] = None) -> None:
    """Check the final connection parameters (not the URL text) of a PostgreSQL connection."""
    if not is_active(env):
        return
    e = _env(env)
    dev_ref, prod_refs = guard_config(env)
    set_vars = [name for name in REDIRECT_ENV_VARS if (e.get(name) or "").strip()]
    if set_vars:
        raise ProductionGuardError(f"[production-guard] {label}: unset {', '.join(set_vars)}; libpq could use "
                                   "them to redirect the connection.")
    extra = sorted(set(query_keys) - {"sslmode"})
    if extra:
        raise ProductionGuardError(f"[production-guard] {label}: connection parameters {extra} are not allowed "
                                   "(they can redirect the connection).")
    h = _normal_host(str(host or ""))
    if not h or any(c in h for c in ",%/@ ") or h.startswith("["):
        raise ProductionGuardError(f"[production-guard] {label}: database host is missing or malformed.")
    if h in LOOPBACK_HOSTS:
        raise ProductionGuardError(f"[production-guard] {label}: only the development Supabase database is "
                                   "allowed in development (no local database is configured for it).")
    if (sslmode or "").strip().lower() not in SECURE_SSLMODES:
        raise ProductionGuardError(f"[production-guard] {label}: sslmode must be require, verify-ca or verify-full.")
    try:
        port_number = 5432 if port in (None, "") else int(port)
    except (TypeError, ValueError):
        raise ProductionGuardError(f"[production-guard] {label}: database port is invalid.") from None
    if not (dbname or "").strip():
        raise ProductionGuardError(f"[production-guard] {label}: database name is missing.")
    u = (user or "").strip().lower()
    direct = _DIRECT_DB_HOST.fullmatch(h)
    if direct:
        _check_ref(direct.group(1), dev_ref, prod_refs, label)
        user_ref = _POOLER_USER.fullmatch(u)
        if user_ref:
            _check_ref(user_ref.group(1), dev_ref, prod_refs, label)
        elif not _PLAIN_ROLE.fullmatch(u):
            raise ProductionGuardError(f"[production-guard] {label}: database user is missing or malformed.")
        if port_number not in DIRECT_PORTS:
            raise ProductionGuardError(f"[production-guard] {label}: unexpected port for a direct connection.")
        return
    if _POOLER_HOST.fullmatch(h):
        user_ref = _POOLER_USER.fullmatch(u)
        if not user_ref:
            raise ProductionGuardError(f"[production-guard] {label}: pooler user must be <role>.<project ref>.")
        _check_ref(user_ref.group(1), dev_ref, prod_refs, label)
        if port_number not in POOLER_PORTS:
            raise ProductionGuardError(f"[production-guard] {label}: unexpected port for the Supabase pooler.")
        return
    raise ProductionGuardError(f"[production-guard] {label}: host is not a Supabase database host.")


def assert_database_url_allowed(url: str, label: str = "PostgreSQL", default_sslmode: str = "require",
                                env: Optional[Mapping[str, str]] = None) -> None:
    """URL form of assert_database_target_allowed. SQLite (no network) is always allowed."""
    if not is_active(env):
        return
    raw = (url or "").strip()
    try:
        parts = urlsplit(raw)
        scheme = parts.scheme.split("+")[0].lower()
        if scheme == "sqlite":
            return
        if scheme not in ("postgres", "postgresql"):
            raise ProductionGuardError(f"[production-guard] {label}: only PostgreSQL URLs are allowed.")
        query = parse_qs(parts.query, keep_blank_values=True)
        sslmode = query["sslmode"][-1] if "sslmode" in query else default_sslmode
        assert_database_target_allowed(parts.hostname, unquote(parts.username or ""), parts.port,
                                       (parts.path or "").lstrip("/"), sslmode, query.keys(), label, env)
    except ValueError:
        raise ProductionGuardError(f"[production-guard] {label}: database URL is malformed.") from None
