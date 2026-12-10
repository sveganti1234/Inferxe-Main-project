"""
Database recovery test suite: builds fresh local databases from database/migrations and checks the result.

    py -3.12 database/scripts/test_migrations.py

Never touches production. By default it creates a throwaway PostgreSQL cluster (initdb) in a temporary directory,
listening only on 127.0.0.1 on a free port, and deletes it afterwards. With --port it uses an existing server, which
must be on a loopback address. It never reads .env files or DATABASE_URL/SUPABASE_* variables, and it creates and
drops only databases named inferxe_migtest_*. See docs/DATABASE_RECOVERY_CHECKLIST.md, section F.

Sections:
  1. Recovery: 000 baseline + every applied migration + the proposed ones (007, 008, 013, 014, 015), applied twice;
     end state (tables, RLS, grants, function privileges, indexes); behaviour per role; rollbacks.
  2. Migration 014 on a production-shaped gpu_health_history (made by the ORM, as in production).
  3. Migration 014 on a gpu_health_history made by migration 010 (a fresh environment).
  4. Baseline 000 is a no-op on a fully migrated schema (pg_dump before/after identical).
  5. Optional: --production-schema-dump FILE (a read-only `pg_dump --schema-only --schema=public` of production):
     000 run against that schema changes nothing. Skipped when no file is given.
  6. Optional, same file: the pending migrations 015, 014, 008, 007 and 013 applied (twice) to that copy of production's
     schema, with 4 document rows shaped like production's; their effects; and the production rollbacks.

Requires: PostgreSQL 15+ client and server binaries (psql, pg_dump, initdb, pg_ctl) and the backend's Python
dependencies (psycopg2, SQLAlchemy). Exit code 0 only when nothing failed.
"""

import argparse
import asyncio
import ipaddress
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / "database" / "migrations"
sys.path.insert(0, str(ROOT / "backend"))

# Test isolation first (backend/isolation_guard.py): this file is a test_*.py script, so the guard clears database and
# Supabase credentials from the environment and the backend modules imported below never load the project .env.
import isolation_guard  # noqa: E402

isolation_guard.install_guard()
import psycopg2  # noqa: E402

LOOPBACK = {"127.0.0.1", "localhost", "::1"}
DB_PREFIX = "inferxe_migtest_"
ROLES_SQL = """DO $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$; GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;"""
# Supabase's default privileges for objects postgres creates in public (why 009 needs 015, and 013 matters)
SUPABASE_DEFAULTS_SQL = """ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;"""
SEED_ADMIN = ("INSERT INTO public.admin_users (id, email, password_hash, role) VALUES "  # 004's data step expects this row
              "('d9a494cb-1e8d-4bca-8142-19687fa9138b', 'admin@inferxe.com', 'local-placeholder-not-a-hash', 'admin')")
APPLIED = ["000_baseline_schema.sql", "003_supabase_rag_tables.sql", "SEED", "004_admin_users_role_and_sessions.sql",
           "004_deployment_currency_and_customer_plans.sql", "004_extend_profiles_customer_management.sql",
           "004_notifications_wallet_indexes.sql", "005_admin_customer_plan_audit.sql",
           "005_supabase_access_pattern_indexes.sql", "006_enable_rls_service_only_tables.sql",
           "009_deployment_provider_instances.sql", "009_customer_workspace_files.sql", "010_gpu_health_history.sql",
           "011_reenable_rls_backend_tables.sql", "012_deployments_access_indexes.sql"]
PROPOSED = ["005_admin_permissions.sql",  # diyal05, 2026-12-07; no dependencies (the dev package runs it last, step 24)
            "007_document_metadata_tenant_isolation.sql", "008_routing_decisions.sql",
            "013_revoke_public_function_execute.sql", "014_gpu_health_history_cleanup.sql",
            "015_customer_workspace_files_revoke_public.sql", "016_customer_storage_usage.sql",
            "017_rate_limit_counters.sql", "018_payment_orders.sql",
            # Persistent volumes and API-key scopes (teammates, 2026-12-01): same numbers as other files, ordered here
            # as in database/migrations/MIGRATIONS.md.
            "013_persistent_storage_volumes.sql", "015_persistent_volume_files.sql", "016_api_key_scopes.sql",
            "017_persistent_volume_limits.sql", "018_persistent_volume_download_refund.sql",
            "019_inference_request_cost_precision.sql", "020_llm_model_endpoints.sql"]
GPU_INDEXES_AFTER_014 = ["gpu_health_history_pkey", "idx_gpu_health_history_gpu_created",
                         "idx_gpu_health_history_status", "ix_gpu_health_history_created_at"]


# ── results ──────────────────────────────────────────────────────────────────────────────────────────────────────────

class Results:
    def __init__(self):
        self.passed = self.failed = self.skipped = 0

    def ok(self, name, got, want):
        if got == want:
            self.passed += 1
            print("  PASS", name)
        else:
            self.failed += 1
            print(f"  FAIL {name}: expected {want!r} got {got!r}")

    def skip(self, name, reason):
        self.skipped += 1
        print(f"  SKIP {name}: {reason}")


# ── local server and safety ──────────────────────────────────────────────────────────────────────────────────────────

def find_bin(name, pg_bin):
    candidates = [Path(pg_bin) / name] if pg_bin else []
    candidates += [Path(p) / name for p in os.environ.get("PG_BIN", "").split(os.pathsep) if p]
    found = shutil.which(name)
    if found:
        candidates.append(Path(found))
    if os.name == "nt":
        candidates += sorted(Path(r"C:\Program Files\PostgreSQL").glob(rf"*\bin\{name}.exe"), reverse=True)
    for c in candidates:
        for p in (c, c.with_suffix(".exe")):
            if p.is_file():
                return str(p)
    sys.exit(f"[migtest] {name} not found: pass --pg-bin <PostgreSQL bin directory> or set PG_BIN.")


def clean_env():
    """Subprocess environment without any inherited libpq or project database settings."""
    env = {k: v for k, v in os.environ.items()
           if not k.startswith("PG") and k not in ("DATABASE_URL", "SUPABASE_DATABASE_URL", "NOTIFICATIONS_DATABASE_URL")}
    return env


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server:
    def __init__(self, args):
        self.args = args
        self.host = args.host
        self.user = args.user
        self.tmp = None
        if args.host not in LOOPBACK:
            sys.exit(f"[migtest] refusing non-loopback host {args.host!r}: this suite only runs against a local server.")
        self.bins = {n: find_bin(n, args.pg_bin) for n in ("psql", "pg_dump")}
        if args.port:
            self.port = args.port
        else:
            self.bins.update({n: find_bin(n, args.pg_bin) for n in ("initdb", "pg_ctl")})
            self.tmp = Path(tempfile.mkdtemp(prefix="inferxe_migtest_"))
            self.port = free_port()
            data = self.tmp / "data"
            subprocess.run([self.bins["initdb"], "-D", str(data), "-U", self.user, "-A", "trust", "-E", "UTF8",
                            "--no-instructions"], check=True, capture_output=True, env=clean_env())
            opts = f"-p {self.port} -c listen_addresses=127.0.0.1"
            if os.name != "nt":
                opts += f" -k {self.tmp}"
            # No pipes: the server process inherits pg_ctl's handles, and a captured pipe would never close.
            subprocess.run([self.bins["pg_ctl"], "-D", str(data), "-o", opts, "-l", str(self.tmp / "server.log"), "-w",
                            "start"], check=True, env=clean_env(), stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=120)
            print(f"[migtest] temporary cluster on 127.0.0.1:{self.port} ({self.tmp})")
        self.assert_local()

    def connect(self, dbname="postgres"):
        conn = psycopg2.connect(host=self.host, port=self.port, user=self.user, dbname=dbname, connect_timeout=5,
                                sslmode="disable", application_name="inferxe-migtest")
        conn.autocommit = True
        return conn

    def assert_local(self):
        with self.connect() as conn, conn.cursor() as cur:
            cur.execute("SELECT inet_server_addr()")
            addr = cur.fetchone()[0]
        if addr is not None and not ipaddress.ip_address(str(addr).split("/")[0]).is_loopback:
            sys.exit(f"[migtest] the server reports a non-loopback address ({addr}); refusing to continue.")

    def fresh_db(self, name, supabase_defaults=True):
        assert name.startswith(DB_PREFIX), name
        admin = self.connect()
        admin.cursor().execute(f'DROP DATABASE IF EXISTS "{name}"')
        admin.cursor().execute(f'CREATE DATABASE "{name}"')
        admin.close()
        conn = self.connect(name)
        conn.cursor().execute(ROLES_SQL + ("\n" + SUPABASE_DEFAULTS_SQL if supabase_defaults else ""))
        return conn

    def drop_db(self, name):
        assert name.startswith(DB_PREFIX), name
        admin = self.connect()
        admin.cursor().execute(f'DROP DATABASE IF EXISTS "{name}"')
        admin.close()

    def psql_file(self, db, path):
        r = subprocess.run([self.bins["psql"], "-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", self.host, "-p", str(self.port),
                            "-U", self.user, "-d", db, "-f", str(path)], capture_output=True, text=True, env=clean_env())
        return r.returncode, (r.stderr.strip().splitlines() or [""])[-1]

    def schema_dump(self, db, out):
        subprocess.run([self.bins["pg_dump"], "-h", self.host, "-p", str(self.port), "-U", self.user, "--schema-only",
                        "--schema=public", "--no-owner", "--no-comments", "-d", db, "-f", str(out)],
                       check=True, capture_output=True, env=clean_env())

    def url(self, db):
        return f"postgresql+psycopg2://{self.user}@{self.host}:{self.port}/{db}"

    def close(self):
        if self.tmp and not self.args.keep:
            subprocess.run([self.bins["pg_ctl"], "-D", str(self.tmp / "data"), "-m", "fast", "-w", "stop"],
                           capture_output=True, env=clean_env())
            shutil.rmtree(self.tmp, ignore_errors=True)


# ── helpers ──────────────────────────────────────────────────────────────────────────────────────────────────────────

def one(cur, sql):
    cur.execute(sql)
    return cur.fetchone()[0]


def as_role(cur, role, sql):
    """Run sql as a role inside a rolled-back transaction; 'allowed' or the psycopg2 error class name."""
    try:
        cur.execute("BEGIN")
        cur.execute(f"SET LOCAL ROLE {role}")
        cur.execute(sql)
        cur.execute("ROLLBACK")
        return "allowed"
    except psycopg2.Error as e:
        cur.execute("ROLLBACK")
        return type(e).__name__


def rollback_sql(name, marker):
    """The commented rollback section of a migration file, uncommented (the operator's copy-paste text)."""
    text = (MIGRATIONS / name).read_text(encoding="utf-8")
    lines = text[text.index(marker):].splitlines()[1:]
    return "\n".join(l[3:] for l in lines if l.startswith("-- ") and not l.startswith("-- (") and not l.startswith("-- ──"))


def statements(path):
    """A schema dump as a set of whitespace-normalized statements (order-independent comparison)."""
    keep = [l for l in Path(path).read_text(encoding="utf-8").splitlines()
            if not l.startswith(("--", "\\", "SET ", "SELECT pg_catalog"))]
    out, buf, in_dollar = set(), [], False
    for line in keep:
        buf.append(line)
        if len(re.findall(r"\$[A-Za-z_]*\$", line)) % 2:
            in_dollar = not in_dollar
        if not in_dollar and line.rstrip().endswith(";"):
            s = re.sub(r"\s+", " ", "\n".join(buf)).strip()
            if s:
                out.add(s)
            buf = []
    return out


# ── 1. recovery ──────────────────────────────────────────────────────────────────────────────────────────────────────

def recovery(srv, r):
    db = DB_PREFIX + "recovery"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1. Recovery: fresh build (applied chain + proposed migrations), then the whole list again")
    for run in (1, 2):
        for m in APPLIED + PROPOSED:
            if m == "SEED":
                if run == 1:
                    cur.execute(SEED_ADMIN)
                continue
            rc, err = srv.psql_file(db, MIGRATIONS / m)
            r.ok(f"run {run}: {m}", (rc, err if rc else ""), (0, ""))

    print("### 1b. End state")
    r.ok("47 public tables (31 baseline + 9 from migrations incl. routing_decisions, rate_limit_counters, payment_orders,"
         " llm_model_endpoints + 5 persistent-volume tables + 2 admin-permission tables)",
         one(cur, "select count(*) from pg_tables where schemaname='public'"), 47)
    r.ok("RLS on every public table", one(cur, "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace "
                                               "where n.nspname='public' and c.relkind='r' and not c.relrowsecurity"), 0)
    r.ok("no anon/authenticated table grants", one(cur, "select count(*) from information_schema.role_table_grants "
                                                        "where table_schema='public' and grantee in ('anon','authenticated')"), 0)
    r.ok("no anon/authenticated EXECUTE on public non-extension functions (013)",
         one(cur, "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and "
                  "not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e') and "
                  "(has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))"), 0)
    cur.execute("select column_name from information_schema.columns where table_name='document_metadata' "
                "and column_name in ('visibility','uploaded_by_admin_id')")
    r.ok("007 columns present", sorted(x[0] for x in cur.fetchall()), ["uploaded_by_admin_id", "visibility"])
    cur.execute("select indexrelname from pg_stat_user_indexes where relname='gpu_health_history'")
    r.ok("014 gpu_health_history indexes", sorted(x[0] for x in cur.fetchall()), GPU_INDEXES_AFTER_014)
    # added when the suite moved into the repository
    r.ok("the 3 baseline functions exist", one(cur, "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace "
         "where n.nspname='public' and p.proname in ('set_updated_at','bump_admin_session_version','sync_customer_profile')"), 3)
    r.ok("14 triggers (production's 12: 11 set_updated_at incl. customer_plans from 004, 1 session-version; + 2 on persistent volumes)",
         one(cur, "select count(*) from pg_trigger where not tgisinternal and tgname in ('set_updated_at','admin_users_update_session_version')"), 14)
    r.ok("013: service_role keeps EXECUTE on admin_set_customer_plan",
         one(cur, "select has_function_privilege('service_role', 'public.admin_set_customer_plan(text,text,timestamptz,timestamptz,text,text)', 'EXECUTE')"), True)
    cur.execute("select conname, contype, pg_get_constraintdef(oid) from pg_constraint where conrelid in "
                "('public.admin_permissions'::regclass, 'public.admin_role_permissions'::regclass) "
                "and contype in ('p','f','c') order by conname")  # PostgreSQL 18 also lists NOT NULL as contype 'n'
    r.ok("005: constraints (2 primary keys, role check, permission FK with ON DELETE CASCADE)", cur.fetchall(), [
        ("admin_permissions_pkey", "p", "PRIMARY KEY (id)"),
        ("admin_role_permissions_permission_id_fkey", "f",
         "FOREIGN KEY (permission_id) REFERENCES admin_permissions(id) ON DELETE CASCADE"),
        ("admin_role_permissions_pkey", "p", "PRIMARY KEY (role, permission_id)"),
        ("admin_role_permissions_role_check", "c",
         "CHECK ((role = ANY (ARRAY['superadmin'::text, 'admin'::text])))")])
    cur.execute("select indexrelname from pg_stat_user_indexes where relname in ('admin_permissions','admin_role_permissions') "
                "order by 1")
    r.ok("005: indexes", [x[0] for x in cur.fetchall()],
         ["admin_permissions_pkey", "admin_role_permissions_pkey", "idx_admin_permissions_category",
          "idx_admin_role_permissions_permission", "idx_admin_role_permissions_role"])
    cur.execute("select tablename, roles::text[], cmd from pg_policies where schemaname='public' "
                "and tablename in ('admin_permissions','admin_role_permissions') order by 1")
    r.ok("005: one policy per table, service_role only", cur.fetchall(),
         [("admin_permissions", ["service_role"], "ALL"), ("admin_role_permissions", ["service_role"], "ALL")])
    r.ok("005: service_role has SELECT on both tables",
         one(cur, "select has_table_privilege('service_role','public.admin_permissions','SELECT') and "
                  "has_table_privilege('service_role','public.admin_role_permissions','SELECT')"), True)
    cur.execute("select (select count(*) from public.admin_permissions), "
                "(select count(*) from public.admin_role_permissions where role='superadmin'), "
                "(select array_agg(permission_id order by permission_id) from public.admin_role_permissions where role='admin'), "
                "(select count(*) from public.admin_role_permissions)")
    r.ok("005: seed after two runs (21 permissions, superadmin 21, admin the 10 operational ones, 31 role rows)",
         cur.fetchone(), (21, 21, ["api:keys:view", "billing:invoices:view", "dashboard:view", "infra:nodes:view",
                                   "infra:telemetry:view", "infra:workloads:view", "notebooks:view", "ssh:keys:view",
                                   "users:manage", "users:view"], 31))
    cur.execute("CREATE FUNCTION public._migtest_new_fn() RETURNS int LANGUAGE sql AS 'select 1'")
    r.ok("013: a function created afterwards is not executable by anon",
         one(cur, "select has_function_privilege('anon', 'public._migtest_new_fn()', 'EXECUTE')"), False)
    cur.execute("DROP FUNCTION public._migtest_new_fn()")

    print("### 1c. Behaviour")
    cur.execute("INSERT INTO public.profiles (user_id, email, full_name) VALUES ('sub-recovery-test', 'recovery@example.test', 'R')")
    before = one(cur, "SELECT updated_at FROM public.profiles WHERE user_id='sub-recovery-test'")
    after = one(cur, "UPDATE public.profiles SET full_name='X' WHERE user_id='sub-recovery-test' RETURNING updated_at")
    r.ok("set_updated_at trigger fires on profiles", after >= before, True)
    r.ok("008: service_role can record a routing decision", as_role(cur, "service_role",
         "INSERT INTO public.routing_decisions (user_id, workload, mode) VALUES ('sub-recovery-test', '{}', 'cost')"), "allowed")
    r.ok("008: anon cannot read routing_decisions", as_role(cur, "anon", "SELECT * FROM public.routing_decisions"), "InsufficientPrivilege")
    r.ok("008: invalid mode rejected", as_role(cur, "service_role",
         "INSERT INTO public.routing_decisions (user_id, workload, mode) VALUES ('sub-recovery-test', '{}', 'fastest')"), "CheckViolation")
    r.ok("007: organization visibility requires organization_id", as_role(cur, "postgres",
         "INSERT INTO public.document_metadata (document_id, filename, visibility) VALUES ('d-rec', 'f.pdf', 'organization')"), "CheckViolation")
    r.ok("018: a paid order needs a gateway transaction and a credit time", as_role(cur, "service_role",
         "INSERT INTO public.payment_orders (id, user_id, amount, status) VALUES ('IXWtest000001', 'u', 10, 'success')"), "CheckViolation")
    r.ok("018: non-positive amounts refused", as_role(cur, "service_role",
         "INSERT INTO public.payment_orders (id, user_id, amount) VALUES ('IXWtest000002', 'u', 0)"), "CheckViolation")
    r.ok("018: malformed order ids refused", as_role(cur, "service_role",
         "INSERT INTO public.payment_orders (id, user_id, amount) VALUES ('bad id;', 'u', 5)"), "CheckViolation")
    r.ok("018: one Paytm transaction cannot settle two orders", as_role(cur, "service_role",
         "INSERT INTO public.payment_orders (id, user_id, amount, gateway_txn_id) VALUES ('IXWtest000003', 'u', 5, 'T1'), "
         "('IXWtest000004', 'u', 5, 'T1')"), "UniqueViolation")
    r.ok("018: authenticated cannot read payment_orders", as_role(cur, "authenticated",
         "SELECT * FROM public.payment_orders"), "InsufficientPrivilege")
    r.ok("015: authenticated cannot read customer_workspace_files", as_role(cur, "authenticated",
         "SELECT * FROM public.customer_workspace_files"), "InsufficientPrivilege")
    r.ok("013: anon cannot call admin_set_customer_plan", as_role(cur, "anon",
         "SELECT public.admin_set_customer_plan('x','free',null,null,'a@b.c','t')"), "InsufficientPrivilege")
    r.ok("005: service_role can read role permissions (adminSessionStore's query)", as_role(cur, "service_role",
         "SELECT permission_id FROM public.admin_role_permissions WHERE role = 'admin'"), "allowed")
    for role in ("anon", "authenticated"):
        r.ok(f"005: {role} cannot read admin_role_permissions", as_role(cur, role,
             "SELECT * FROM public.admin_role_permissions"), "InsufficientPrivilege")
    r.ok("005: unknown role refused", as_role(cur, "postgres",
         "INSERT INTO public.admin_role_permissions (role, permission_id) VALUES ('owner', 'dashboard:view')"), "CheckViolation")
    r.ok("005: unknown permission refused", as_role(cur, "postgres",
         "INSERT INTO public.admin_role_permissions (role, permission_id) VALUES ('admin', 'nope:view')"), "ForeignKeyViolation")
    cur.execute("DELETE FROM public.profiles WHERE user_id='sub-recovery-test'")

    print("### 1d. Rollbacks (newest first)")
    for name, marker in (("018_payment_orders.sql", "-- ── D. Rollback"),
                         ("017_rate_limit_counters.sql", "-- ── D. Rollback"),
                         ("016_customer_storage_usage.sql", "-- ── D. Rollback"),
                         ("015_customer_workspace_files_revoke_public.sql", "-- ── D. Rollback"),
                         ("014_gpu_health_history_cleanup.sql", "-- ── D. Rollback"),
                         ("013_revoke_public_function_execute.sql", "-- E. Rollback"),
                         ("007_document_metadata_tenant_isolation.sql", "-- Rollback")):
        try:
            cur.execute(rollback_sql(name, marker))
            r.ok(f"rollback {name}", "ok", "ok")
        except (psycopg2.Error, ValueError) as e:
            r.ok(f"rollback {name}", str(e).splitlines()[0], "ok")
    r.ok("after 018 rollback: payment_orders gone", one(cur, "select to_regclass('public.payment_orders') is null"), True)
    r.ok("after 017 rollback: rate_limit_counters and rate_limit_hit gone",
         one(cur, "select to_regclass('public.rate_limit_counters') is null and "
                  "to_regprocedure('public.rate_limit_hit(text[],integer[])') is null"), True)
    r.ok("after 016 rollback: customer_storage_used_bytes gone",
         one(cur, "select to_regprocedure('public.customer_storage_used_bytes(text)') is null"), True)
    r.ok("after 015 rollback: authenticated has default grants again",
         one(cur, "select has_table_privilege('authenticated', 'public.customer_workspace_files', 'SELECT')"), True)
    r.ok("after 014 rollback: 8 indexes (4 kept + 4 recreated)",
         one(cur, "select count(*) from pg_stat_user_indexes where relname='gpu_health_history'"), 8)
    r.ok("after 013 rollback: anon EXECUTE on admin_set_customer_plan restored",
         one(cur, "select has_function_privilege('anon', 'public.admin_set_customer_plan(text,text,timestamptz,timestamptz,text,text)', 'EXECUTE')"), True)
    r.ok("after 007 rollback: columns gone", one(cur, "select count(*) from information_schema.columns where "
         "table_name='document_metadata' and column_name in ('visibility','uploaded_by_admin_id')"), 0)
    cur.execute("DROP TABLE IF EXISTS public.routing_decisions")  # 008 rollback (the file has none): new table only
    r.ok("after 008 rollback: routing_decisions gone", one(cur, "select to_regclass('public.routing_decisions') is null"), True)
    cur.execute("DROP TABLE IF EXISTS public.admin_role_permissions, public.admin_permissions")  # 005 has no rollback section
    r.ok("after 005 rollback: admin permission tables gone",
         one(cur, "select to_regclass('public.admin_permissions') is null and to_regclass('public.admin_role_permissions') is null"), True)
    conn.close()


# ── 1e. migration 016 against a Supabase-shaped storage schema ───────────────────────────────────────────────────────

def storage_016(srv, r):
    """016 on a database with a minimal stand-in for Supabase's storage schema (objects and buckets)."""
    db = DB_PREFIX + "016"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1e. Migration 016: storage usage function and bucket limits (stand-in storage schema)")
    cur.execute("""CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, file_size_limit bigint);
CREATE TABLE storage.objects (bucket_id text, name text, metadata jsonb);
INSERT INTO storage.buckets VALUES ('workspace-files', NULL), ('profile-avatars', 1048576), ('notebook-files', 999999999999),
  ('private-admin', NULL);
INSERT INTO storage.objects VALUES
  ('workspace-files', 'sub-a/report.pdf', '{"size": 1000}'), ('notebook-files', 'sub-a/nb/x.ipynb', '{"size": 234}'),
  ('profile-avatars', 'sub-a/avatar.png', '{"size": 66}'), ('workspace-files', 'sub-ab/other.bin', '{"size": 5000}'),
  ('workspace-files', 'sub-b/sub-a/nested.bin', '{"size": 7000}'), ('private-admin', 'sub-a/secret', '{"size": 9000}'),
  ('workspace-files', 'sub-a/no-metadata', NULL), ('workspace-files', 'sub-a/negative', '{"size": -500}')""")
    for run in (1, 2):
        rc, err = srv.psql_file(db, MIGRATIONS / "016_customer_storage_usage.sql")
        r.ok(f"016 run {run}", (rc, err if rc else ""), (0, ""))
    r.ok("016: usage counts only sub-a's objects in customer buckets (prefix-exact, negatives and NULLs as 0)",
         one(cur, "select public.customer_storage_used_bytes('sub-a')"), 1300)
    r.ok("016: unknown user has 0", one(cur, "select public.customer_storage_used_bytes('nobody')"), 0)
    r.ok("016: a user id containing / is refused", as_role(cur, "postgres",
         "select public.customer_storage_used_bytes('sub-a/..')"), "InvalidParameterValue")
    r.ok("016: service_role may execute", as_role(cur, "service_role", "select public.customer_storage_used_bytes('sub-a')"), "allowed")
    r.ok("016: anon may not execute", as_role(cur, "anon", "select public.customer_storage_used_bytes('sub-a')"), "InsufficientPrivilege")
    r.ok("016: authenticated may not execute", as_role(cur, "authenticated",
         "select public.customer_storage_used_bytes('sub-a')"), "InsufficientPrivilege")
    cur.execute("select id, file_size_limit from storage.buckets order by id")
    r.ok("016: bucket limits (unset/over 500 MB lowered; smaller kept; other buckets untouched)", cur.fetchall(),
         [("notebook-files", 524288000), ("private-admin", None), ("profile-avatars", 1048576), ("workspace-files", 524288000)])
    conn.close()


# ── 1f. migration 017: shared rate-limit counters, under concurrency ──────────────────────────────────────────────

def rate_limit_017(srv, r):
    """017's counters as several gateway instances use them: separate connections hitting one key at once."""
    import threading
    db = DB_PREFIX + "017"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1f. Migration 017: rate-limit counters (atomicity across connections, windows, grants)")
    for run in (1, 2):
        rc, err = srv.psql_file(db, MIGRATIONS / "017_rate_limit_counters.sql")
        r.ok(f"017 run {run}", (rc, err if rc else ""), (0, ""))

    counts, errors = [], []
    lock = threading.Lock()

    def instance():
        c = psycopg2.connect(srv.url(db).replace("postgresql+psycopg2://", "postgresql://"), options="-c role=service_role")
        c.autocommit = True
        try:
            k = c.cursor()
            for _ in range(25):
                k.execute("SELECT hit_count FROM public.rate_limit_hit(ARRAY['chat|ip:203.0.113.9'], ARRAY[60000])")
                with lock:
                    counts.append(k.fetchone()[0])
        except psycopg2.Error as e:  # pragma: no cover - reported below
            errors.append(type(e).__name__)
        finally:
            c.close()

    threads = [threading.Thread(target=instance) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    r.ok("017: 4 instances x 25 concurrent hits, no errors", errors, [])
    r.ok("017: every hit counted exactly once (counts 1..100, no duplicates or gaps)", sorted(counts), list(range(1, 101)))

    cur.execute("SELECT key, hit_count FROM public.rate_limit_hit(ARRAY['ip-ceiling|ip:a','chat|ip:a'], ARRAY[60000, 60000])")
    r.ok("017: several keys in one call, results in input order", cur.fetchall(), [("ip-ceiling|ip:a", 1), ("chat|ip:a", 1)])
    cur.execute("UPDATE public.rate_limit_counters SET hit_count = 7, reset_at = now() - interval '1 second' WHERE key = 'chat|ip:a'")
    r.ok("017: an ended window restarts at 1",
         one(cur, "SELECT hit_count FROM public.rate_limit_hit(ARRAY['chat|ip:a'], ARRAY[60000])"), 1)
    r.ok("017: window end is about the window length ahead",
         one(cur, "SELECT reset_at - now() BETWEEN interval '55 seconds' AND interval '61 seconds' FROM public.rate_limit_counters "
                  "WHERE key = 'chat|ip:a'"), True)
    r.ok("017: mismatched arrays refused", as_role(cur, "service_role",
         "SELECT * FROM public.rate_limit_hit(ARRAY['a','b'], ARRAY[60000])"), "InvalidParameterValue")
    r.ok("017: a zero window refused", as_role(cur, "service_role",
         "SELECT * FROM public.rate_limit_hit(ARRAY['a'], ARRAY[0])"), "InvalidParameterValue")
    r.ok("017: anon cannot call rate_limit_hit", as_role(cur, "anon",
         "SELECT * FROM public.rate_limit_hit(ARRAY['a'], ARRAY[60000])"), "InsufficientPrivilege")
    r.ok("017: authenticated cannot read the counters", as_role(cur, "authenticated",
         "SELECT * FROM public.rate_limit_counters"), "InsufficientPrivilege")
    r.ok("017: RLS on", one(cur, "SELECT relrowsecurity FROM pg_class WHERE oid = 'public.rate_limit_counters'::regclass"), True)
    conn.close()


# ── 1g. database/scripts/migrate.py: status and one-at-a-time apply ─────────────────────────────────────────────────

def migrate_tool(srv, r):
    """The operator tool against a database in production's state: applied chain only, pending migrations not yet."""
    db = DB_PREFIX + "tool"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1g. migrate.py (status is read-only; apply needs confirmation, refuses repeats)")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import migrate  # noqa: E402  (the markers only; the CLI runs as a subprocess below)
    r.ok("019 marker reads 'not applied' (no crash) before inference_requests exists",
         one(cur, migrate.PENDING["019_inference_request_cost_precision.sql"][0]), False)
    for m in APPLIED:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    tool = Path(__file__).resolve().parent / "migrate.py"
    env = {**clean_env(), "MIGRATION_DATABASE_URL": srv.url(db).replace("postgresql+psycopg2://", "postgresql://")}
    if getattr(srv, "bins", None) and srv.bins.get("psql"):
        env["PG_BIN"] = str(Path(srv.bins["psql"]).parent)

    def run(*args):
        res = subprocess.run([sys.executable, str(tool), *args], env=env, capture_output=True, text=True)
        return res.returncode, res.stdout + res.stderr

    rc, out = run("status")
    r.ok("status: all 16 pending migrations (both chains, 005, 019, 020) reported NOT applied", (rc, out.count("NOT applied")), (0, 16))
    rc, out = run("apply", "015_persistent_volume_files.sql", "--confirm", "015_persistent_volume_files.sql")
    r.ok("apply refuses a migration whose dependency is missing (015 volumes before 013 volumes)",
         (rc != 0, "needs 013_persistent_storage_volumes.sql" in out), (True, True))
    rc, out = run("apply", "016_customer_storage_usage.sql", "--confirm", "016")
    r.ok("apply refuses without the exact file name as confirmation", (rc != 0, "Refusing" in out), (True, True))
    rc, out = run("apply", "009_customer_workspace_files.sql", "--confirm", "009_customer_workspace_files.sql")
    r.ok("apply refuses files outside the pending list", rc != 0, True)
    rc, out = run("apply", "016_customer_storage_usage.sql", "--confirm", "016_customer_storage_usage.sql")
    r.ok("apply 016: applied and verified", (rc, "applied and verified" in out), (0, True))
    rc, out = run("apply", "008_routing_decisions.sql", "--confirm", "008_routing_decisions.sql")
    r.ok("apply 008: applied and verified", (rc, "applied and verified" in out), (0, True))
    rc, out = run("apply", "008_routing_decisions.sql", "--confirm", "008_routing_decisions.sql")
    r.ok("apply again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    rc, out = run("status")
    for name in ("005_admin_permissions.sql", "019_inference_request_cost_precision.sql", "020_llm_model_endpoints.sql"):
        rc, out = run("apply", name, "--confirm", name)
        r.ok(f"apply {name[:3]}: applied and verified", (rc, "applied and verified" in out), (0, True))
    r.ok("019 applied by the tool: cost is numeric(18,8)",
         one(cur, "select numeric_precision || ',' || numeric_scale from information_schema.columns "
                  "where table_name = 'inference_requests' and column_name = 'cost'"), "18,8")
    rc, out = run("apply", "020_llm_model_endpoints.sql", "--confirm", "020_llm_model_endpoints.sql")
    r.ok("apply 020 again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    rc, out = run("status")
    r.ok("status after: 5 applied, 11 pending", (out.count("NOT applied"), out.count("  applied ")), (11, 5))
    r.ok("status shows 019's low-traffic warning", "apply at low traffic" in out, True)
    r.ok("status never writes: no new objects from a status run",
         one(cur, "select count(*) from pg_proc where proname = 'rate_limit_hit'"), 0)
    env.pop("MIGRATION_DATABASE_URL")
    rc, out = run("status")
    r.ok("without MIGRATION_DATABASE_URL the tool stops (it never reads .env)", (rc != 0, "MIGRATION_DATABASE_URL" in out), (True, True))
    conn.close()


# ── 2. migration 014 on a production-shaped table ────────────────────────────────────────────────────────────────────

def gpu_014_production_shaped(srv, r):
    print("### 2. Migration 014 on a production-shaped gpu_health_history (ORM-created, as in production)")
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker
    from gpu_health.models import GpuHealthRecord
    from gpu_health.service import GpuHealthService

    db = DB_PREFIX + "014"
    mig = (MIGRATIONS / "014_gpu_health_history_cleanup.sql").read_text(encoding="utf-8")
    rollback = rollback_sql("014_gpu_health_history_cleanup.sql", "-- ── D. Rollback")
    conn = srv.fresh_db(db, supabase_defaults=False)
    cur = conn.cursor()
    eng = create_engine(srv.url(db))
    GpuHealthRecord.__table__.create(bind=eng)
    eng.dispose()
    cur.execute("""CREATE INDEX idx_gpu_health_history_gpu_created ON gpu_health_history (gpu_id, created_at DESC);
CREATE INDEX idx_gpu_health_history_status ON gpu_health_history (health_status);
ALTER TABLE gpu_health_history ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Service role full access on gpu_health_history" ON gpu_health_history FOR ALL TO service_role USING (true) WITH CHECK (true);
GRANT ALL ON gpu_health_history TO service_role;""")

    def indexes():
        cur.execute("SELECT indexrelname FROM pg_stat_user_indexes WHERE relname='gpu_health_history' ORDER BY 1")
        return [x[0] for x in cur.fetchall()]

    def grants(role):
        cur.execute("SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants "
                    "WHERE table_name='gpu_health_history' AND grantee=%s", (role,))
        return cur.fetchone()[0]

    before_idx, before_grants = indexes(), grants("service_role")
    r.ok("reproduces production: 8 indexes", len(before_idx), 8)
    r.ok("reproduces production: service_role has all 7", before_grants, "DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE")
    for run in (1, 2):
        cur.execute(mig)
        r.ok(f"run {run}: indexes kept", indexes(), sorted(GPU_INDEXES_AFTER_014))
    r.ok("service_role SELECT,INSERT only", grants("service_role"), "INSERT,SELECT")
    r.ok("anon none", grants("anon"), None)
    r.ok("authenticated none", grants("authenticated"), None)
    svc_eng = create_engine(srv.url(db), connect_args={"options": "-c role=service_role"})
    svc = GpuHealthService(db_session_factory=sessionmaker(bind=svc_eng))
    with svc_eng.begin() as c:
        c.execute(text("INSERT INTO gpu_health_history (id, gpu_id, health_status, availability_status, is_deployment_ready, "
                       "check_results, recommendations, metrics, created_at) VALUES (:i, 'gpu-0', 'healthy', 'available', true, "
                       "'[]', '[]', '{}', now())"), {"i": str(uuid.uuid4())})
    hist = asyncio.run(svc.get_health_history(gpu_id="gpu-0"))
    r.ok("service reads history as service_role", (hist["total"], hist["history"][0]["gpu_id"] if hist["history"] else None), (1, "gpu-0"))
    try:
        with svc_eng.begin() as c:
            c.execute(text("UPDATE gpu_health_history SET summary='x'"))
        r.ok("service_role UPDATE refused", "allowed", "refused")
    except Exception:
        r.ok("service_role UPDATE refused", "refused", "refused")
    svc_eng.dispose()
    bogus = ("INSERT INTO gpu_health_history (id, gpu_id, health_status, availability_status, is_deployment_ready, created_at) "
             "VALUES (gen_random_uuid(), 'g', 'bogus', 'available', true, now())")
    try:
        cur.execute(bogus)
        r.ok("invalid health_status rejected", "accepted", "rejected")
    except psycopg2.errors.CheckViolation:
        r.ok("invalid health_status rejected", "rejected", "rejected")
    cur.execute(rollback)
    r.ok("rollback restores the 8 indexes", indexes(), before_idx)
    r.ok("rollback restores service_role grants", grants("service_role"), before_grants)
    try:
        cur.execute(bogus)
        r.ok("rollback removes the CHECK", "accepted", "accepted")
    except psycopg2.errors.CheckViolation:
        r.ok("rollback removes the CHECK", "rejected", "accepted")
    conn.close()


# ── 3. migration 014 on a table made by 010 ──────────────────────────────────────────────────────────────────────────

def gpu_014_from_010(srv, r):
    print("### 3. Migration 014 on a gpu_health_history made by migration 010 (fresh environment)")
    db = DB_PREFIX + "014b"
    conn = srv.fresh_db(db, supabase_defaults=False)
    cur = conn.cursor()
    cur.execute((MIGRATIONS / "010_gpu_health_history.sql").read_text(encoding="utf-8"))
    mig = (MIGRATIONS / "014_gpu_health_history_cleanup.sql").read_text(encoding="utf-8")
    for run in (1, 2):
        try:
            cur.execute(mig)
            r.ok(f"014 run {run} on a 010-created table", "ok", "ok")
        except psycopg2.Error as e:
            r.ok(f"014 run {run} on a 010-created table", type(e).__name__ + str(e), "ok")
    r.ok("exactly one status CHECK (010's inline check is reused, not duplicated)",
         one(cur, "SELECT count(*) FROM pg_constraint WHERE conrelid='gpu_health_history'::regclass AND contype='c'"), 1)
    cur.execute("SELECT indexrelname FROM pg_stat_user_indexes WHERE relname='gpu_health_history' ORDER BY 1")
    r.ok("010 indexes kept, created_at index added", [x[0] for x in cur.fetchall()], GPU_INDEXES_AFTER_014)
    r.ok("service_role INSERT,SELECT", one(cur, "SELECT string_agg(privilege_type, ',' ORDER BY privilege_type) FROM "
         "information_schema.role_table_grants WHERE table_name='gpu_health_history' AND grantee='service_role'"), "INSERT,SELECT")
    conn.close()


# ── 4. baseline is a no-op on a migrated schema ──────────────────────────────────────────────────────────────────────

def baseline_noop(srv, r, workdir):
    print("### 4. Baseline 000 is a no-op on a fully migrated schema")
    db = DB_PREFIX + "noop"
    conn = srv.fresh_db(db)
    for m in APPLIED:
        if m == "SEED":
            conn.cursor().execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        if rc:
            r.ok(f"build {m}", err, "ok")
            return
    conn.close()
    before, after = workdir / "noop_before.sql", workdir / "noop_after.sql"
    srv.schema_dump(db, before)
    rc, err = srv.psql_file(db, MIGRATIONS / "000_baseline_schema.sql")
    r.ok("000 runs again on the migrated schema", (rc, err if rc else ""), (0, ""))
    srv.schema_dump(db, after)
    a, b = statements(before), statements(after)
    r.ok("schema unchanged by the second 000 run (statements only before / only after)", (len(a - b), len(b - a)), (0, 0))


# ── 5. optional: baseline against production's schema ────────────────────────────────────────────────────────────────

def baseline_on_production_schema(srv, r, dump, workdir):
    print("### 5. Baseline 000 against a copy of production's schema")
    if not dump:
        r.skip("000 is a no-op on production's schema", "no --production-schema-dump given")
        return
    db = DB_PREFIX + "prodcopy"
    conn = srv.fresh_db(db, supabase_defaults=False)
    conn.cursor().execute("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='supabase_admin') "
                          "THEN CREATE ROLE supabase_admin NOLOGIN; END IF; END $$;")
    conn.close()
    restore = workdir / "prod_restore.sql"  # the dump minus 'CREATE SCHEMA public;' (every database already has it)
    lines = dump.read_text(encoding="utf-8").splitlines()
    restore.write_text("\n".join(l for l in lines if l.strip() != "CREATE SCHEMA public;"), encoding="utf-8")
    rc, err = srv.psql_file(db, restore)
    r.ok("production schema dump restores cleanly", (rc, err if rc else ""), (0, ""))
    if rc:
        return
    before, after = workdir / "prod_before.sql", workdir / "prod_after.sql"
    srv.schema_dump(db, before)
    rc, err = srv.psql_file(db, MIGRATIONS / "000_baseline_schema.sql")
    r.ok("000 runs on production's schema", (rc, err if rc else ""), (0, ""))
    srv.schema_dump(db, after)
    a, b = statements(before), statements(after)
    r.ok(f"production's schema unchanged by 000 ({len(a)} statements)", (len(a - b), len(b - a)), (0, 0))


# ── 6. optional: the pending migrations on production's exact schema ────────────────────────────────────────────────

def pending_on_production_schema(srv, r, dump):
    """Rehearsal of docs/MIGRATION_EXECUTION_PLAN.md on a local copy of production's schema (made by section 5)."""
    print("### 6. Pending migrations (007, 008, 013, 014, 015) on a copy of production's schema")
    if not dump:
        r.skip("pending migrations on production's schema", "no --production-schema-dump given")
        return
    db = DB_PREFIX + "prodcopy"
    conn = srv.connect(db)
    cur = conn.cursor()
    if not one(cur, "select to_regclass('public.document_metadata') is not null"):
        r.ok("production schema copy available", False, True)
        return
    # Production has 4 document rows: status 'reindexed', no organization (read-only count, 2026-11-30).
    for i in range(4):
        cur.execute("INSERT INTO public.document_metadata (document_id, filename, status) VALUES (%s, %s, 'reindexed')",
                    (f"migtest-doc-{i}", f"doc-{i}.pdf"))
    cur.execute("INSERT INTO public.profiles (user_id, email, full_name) VALUES ('sub-migtest', 'migtest@example.test', 'M')")
    before_wsf = one(cur, "select count(*) from information_schema.role_table_grants where table_name='customer_workspace_files'")
    order = ["015_customer_workspace_files_revoke_public.sql", "014_gpu_health_history_cleanup.sql",
             "008_routing_decisions.sql", "007_document_metadata_tenant_isolation.sql",
             "013_revoke_public_function_execute.sql"]
    for run in (1, 2):
        for m in order:
            rc, err = srv.psql_file(db, MIGRATIONS / m)
            r.ok(f"production schema, run {run}: {m}", (rc, err if rc else ""), (0, ""))
    r.ok("015: no-op on production (customer_workspace_files grants unchanged)",
         one(cur, "select count(*) from information_schema.role_table_grants where table_name='customer_workspace_files'"), before_wsf)
    cur.execute("select indexrelname from pg_stat_user_indexes where relname='gpu_health_history'")
    r.ok("014: production's 8 gpu_health_history indexes become the 4 kept", sorted(x[0] for x in cur.fetchall()), GPU_INDEXES_AFTER_014)
    r.ok("014: service_role INSERT,SELECT", one(cur, "select string_agg(privilege_type, ',' order by privilege_type) from "
         "information_schema.role_table_grants where table_name='gpu_health_history' and grantee='service_role'"), "INSERT,SELECT")
    r.ok("008: service_role can record a decision for an existing profile", as_role(cur, "service_role",
         "INSERT INTO public.routing_decisions (user_id, workload, mode) VALUES ('sub-migtest', '{}', 'balanced')"), "allowed")
    r.ok("008: unknown profile rejected by the foreign key", as_role(cur, "service_role",
         "INSERT INTO public.routing_decisions (user_id, workload, mode) VALUES ('no-such-user', '{}', 'cost')"), "ForeignKeyViolation")
    cur.execute("select visibility, count(*) from public.document_metadata where document_id like 'migtest-doc-%' group by 1")
    r.ok("007: the 4 existing documents become 'quarantined'", cur.fetchall(), [("quarantined", 4)])
    r.ok("007: their other columns are untouched", one(cur, "select count(*) from public.document_metadata where "
         "document_id like 'migtest-doc-%' and status='reindexed' and organization_id is null"), 4)
    r.ok("007: customer listing query (visibility='organization') returns none of them",
         one(cur, "select count(*) from public.document_metadata where visibility='organization'"), 0)
    r.ok("013: anon cannot execute admin_set_customer_plan (production grants it today)",
         one(cur, "select has_function_privilege('anon', 'public.admin_set_customer_plan(text,text,timestamptz,timestamptz,text,text)', 'EXECUTE')"), False)
    # Rollbacks as written in the plan (015 has none on production: it is a no-op there).
    for name, marker in (("013_revoke_public_function_execute.sql", "-- E. Rollback"),
                         ("007_document_metadata_tenant_isolation.sql", "-- Rollback"),
                         ("014_gpu_health_history_cleanup.sql", "-- ── D. Rollback")):
        try:
            cur.execute(rollback_sql(name, marker))
            r.ok(f"production schema rollback {name}", "ok", "ok")
        except (psycopg2.Error, ValueError) as e:
            r.ok(f"production schema rollback {name}", str(e).splitlines()[0], "ok")
    cur.execute("DROP TABLE IF EXISTS public.routing_decisions")
    r.ok("after rollback: the 4 documents keep their rows", one(cur, "select count(*) from public.document_metadata "
         "where document_id like 'migtest-doc-%' and status='reindexed'"), 4)
    r.ok("after rollback: 8 gpu_health_history indexes again",
         one(cur, "select count(*) from pg_stat_user_indexes where relname='gpu_health_history'"), 8)
    r.ok("after rollback: anon EXECUTE restored exactly as production had it",
         one(cur, "select has_function_privilege('anon', 'public.admin_set_customer_plan(text,text,timestamptz,timestamptz,text,text)', 'EXECUTE')"), True)
    conn.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--port", type=int, help="use an existing local server on this port instead of a temporary cluster")
    ap.add_argument("--host", default="127.0.0.1", help="loopback host of the existing server (default 127.0.0.1)")
    ap.add_argument("--user", default="postgres", help="superuser for the local server (default postgres)")
    ap.add_argument("--pg-bin", help="PostgreSQL bin directory (psql, pg_dump, initdb, pg_ctl)")
    ap.add_argument("--production-schema-dump", type=Path, help="schema-only dump of production for check 5")
    ap.add_argument("--keep", action="store_true", help="keep the test databases / temporary cluster for inspection")
    args = ap.parse_args()

    results = Results()
    srv = Server(args)
    workdir = Path(tempfile.mkdtemp(prefix="inferxe_migtest_dumps_"))
    try:
        recovery(srv, results)
        storage_016(srv, results)
        rate_limit_017(srv, results)
        migrate_tool(srv, results)
        gpu_014_production_shaped(srv, results)
        gpu_014_from_010(srv, results)
        baseline_noop(srv, results, workdir)
        baseline_on_production_schema(srv, results, args.production_schema_dump, workdir)
        pending_on_production_schema(srv, results, args.production_schema_dump)
    finally:
        if not args.keep:
            for name in ("recovery", "016", "017", "tool", "014", "014b", "noop", "prodcopy"):
                try:
                    srv.drop_db(DB_PREFIX + name)
                except psycopg2.Error:
                    pass
        shutil.rmtree(workdir, ignore_errors=True)
        srv.close()
    print(f"\n{results.passed} passed, {results.failed} failed, {results.skipped} skipped")
    sys.exit(1 if results.failed else 0)


if __name__ == "__main__":
    main()
