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
            "019_inference_request_cost_precision.sql", "020_llm_model_endpoints.sql",
            "021_deployment_events.sql", "021_deployments_hourly_rate_precision.sql",
            # Provider-level LLM health history (Sathvik, 2026-12-15); registered in the chain 2026-12-24.
            "021_llm_health_check_history.sql",
            "022_fk_indexes_and_numeric_nan_guards.sql",
            "023_inference_billing_detail_and_wallet_integrity.sql",
            # Approved 2026-12-12 (Anjana); 028 (orders) is held for business decisions.
            "024_wallet_balance_floor_and_append_only_ledger.sql", "025_wallet_reservations.sql",
            "026_model_free_flag_and_positive_gpu_prices.sql", "027_gpu_usage_billing.sql",
            "029_wallet_transaction_currency_audit.sql",
            # Authorized 2026-12-12 (Anjana) for local tests and a rehearsal only; not applied anywhere.
            "030_llm_request_billing_links.sql", "031_notebook_usage_integrity.sql", "032_wallet_hold_protection.sql",
            "033_financial_integrity_hardening.sql",
            # Final completion task 2026-12-12 (Anjana): API key hash format; reservation expiry schedule (pg_cron).
            "034_api_key_hash_format.sql", "035_wallet_reservation_expiry_schedule.sql",
            # 036: found by the live HTTP validation (failed refund records were refused by 033's trigger).
            "036_refund_link_counts_only_effective_credits.sql",
            # 037: Phase 2 Stage 1 LLM reservation source & persistent sub-paisa carry.
            "037_llm_reservation_source_and_subpaisa_carry.sql",
            # GPU prepaid billing, provider onboarding and archival (upstream); 042-045 GPU catalogue reconciliation
            # (Anjana, 2026-12-17). The full chain in file order, so every section runs against it.
            "038_gpu_prepaid_billing_and_coupons.sql", "038_saved_llm_models.sql", "039_provider_onboarding.sql",
            "040_provider_archival.sql", "041_serverless_endpoints_and_jobs.sql",
            "042_provider_operational_status.sql", "043_gpu_catalogue_listing_source.sql",
            "044_gpu_order_projection.sql", "045_coupon_reserve.sql",
            # 046: monthly_spend_limit enforced on wallet holds.
            "046_enforce_monthly_spend_limit.sql",
            "048_gpu_capacity_overrides.sql",  # 047 is reserved (settlement) and not in this chain
            "049_llm_model_health_check_history.sql",
            # 050 (applied to inferxe_Development 2026-12-25): narrows 021's table to SELECT, INSERT for service_role.
            # Two files use 050 (as 013-018 and 021); migrate.py tracks them by file name.
            "050_llm_health_check_history_service_role_grants.sql",
            "050_support_tickets.sql"]  # LLM portal support tickets, 2026-12-23; needs 000 only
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


def as_pgcode(cur, role, sql):
    """Run sql as a role inside a rolled-back transaction; 'allowed' or SQLSTATE pgcode."""
    try:
        cur.execute("BEGIN")
        cur.execute(f"SET LOCAL ROLE {role}")
        cur.execute(sql)
        cur.execute("ROLLBACK")
        return "allowed"
    except psycopg2.Error as e:
        cur.execute("ROLLBACK")
        return e.pgcode or type(e).__name__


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
    r.ok("64 public tables (32 baseline + 13 from migrations incl. routing_decisions, rate_limit_counters, payment_orders,"
         " llm_model_endpoints, deployment_events, llm_health_check_history (021), wallet_subpaisa_balances,"
         " wallet_subpaisa_entries + 5 persistent-volume tables + 2 admin-permission tables + 2 wallet-reservation tables"
         " + 3 serverless tables + 2 coupon tables from 038_gpu + 2 capacity-override tables from 048"
         " + llm_model_health_check_history from 049 + 2 support tables from 050_support_tickets)",
         one(cur, "select count(*) from pg_tables where schemaname='public'"), 64)
    # 021 grants SELECT, INSERT but never revokes Supabase's default ALL from service_role (048/049 revoke first);
    # 050 (later in the chain) narrows it. 021's reviewed SQL is not changed.
    r.ok("021 + 050: llm_health_check_history has RLS, its one service_role policy, service_role has SELECT and INSERT "
         "only, nothing for anon/authenticated, and its 2 indexes",
         (one(cur, "select relrowsecurity from pg_class where oid = 'public.llm_health_check_history'::regclass"),
          one(cur, "select string_agg(policyname || ':' || array_to_string(roles, ',') || ':' || cmd, ';') from pg_policies "
                   "where schemaname = 'public' and tablename = 'llm_health_check_history'"),
          one(cur, "select string_agg(p, ',' order by p) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE',"
                   "'REFERENCES','TRIGGER']) p where has_table_privilege('service_role', 'public.llm_health_check_history', p)"),
          one(cur, "select has_table_privilege('anon', 'public.llm_health_check_history', 'SELECT') or "
                   "has_table_privilege('authenticated', 'public.llm_health_check_history', 'SELECT')"),
          one(cur, "select string_agg(indexname, ',' order by indexname) from pg_indexes where schemaname = 'public' "
                   "and tablename = 'llm_health_check_history'")),
         (True, "Service role full access on llm_health_check_history:service_role:ALL",
          "INSERT,SELECT", False,
          "idx_llm_health_check_history_provider_checked,idx_llm_health_check_history_status,llm_health_check_history_pkey"))
    import migrate  # noqa: E402  (markers only)
    r.ok("021_llm_health_check_history marker (table and its policy) reads applied after the chain",
         one(cur, migrate.PENDING["021_llm_health_check_history.sql"][0]), True)
    r.ok("050 and the shape-based 038_saved_llm_models markers read applied after the chain",
         (one(cur, migrate.PENDING["050_llm_health_check_history_service_role_grants.sql"][0]),
          one(cur, migrate.PENDING["038_saved_llm_models.sql"][0])), (True, True))
    r.ok("RLS on every public table", one(cur, "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace "
                                               "where n.nspname='public' and c.relkind='r' and not c.relrowsecurity"), 0)
    r.ok("no anon/authenticated table grants", one(cur, "select count(*) from information_schema.role_table_grants "
                                                        "where table_schema='public' and grantee in ('anon','authenticated')"), 0)
    r.ok("no anon/authenticated EXECUTE on public non-extension functions (013)",
         one(cur, "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and "
                  "not exists (select 1 from pg_depend d where d.objid=p.oid and d.deptype='e') and "
                  "(has_function_privilege('anon', p.oid, 'EXECUTE') or has_function_privilege('authenticated', p.oid, 'EXECUTE'))"), 0)
    r.ok("022: every foreign key has a covering index",
         one(cur, "select count(*) from pg_constraint c where c.contype='f' and c.connamespace='public'::regnamespace and not exists "
                  "(select 1 from pg_index i where i.indrelid=c.conrelid and cardinality(c.conkey) <= i.indnkeyatts "
                  "and (i.indkey::int2[])[0:cardinality(c.conkey)-1] @> c.conkey)"), 0)
    r.ok("022-037: every numeric column of a public table has a validated check that refuses NaN "
         "(19 + 3 from 023 + 5 from 025 + 3 from 027 + 2 from 029 + 5 from 037 + 4 from 038_gpu; still 19 named *_not_nan)",
         (one(cur, "select count(*) from information_schema.columns c join information_schema.tables t using (table_schema, table_name) "
                   "where c.table_schema='public' and t.table_type='BASE TABLE' and c.data_type='numeric'"),
          one(cur, "select count(*) from information_schema.columns c join information_schema.tables t using (table_schema, table_name) "
                   "where c.table_schema='public' and t.table_type='BASE TABLE' and c.data_type='numeric' and exists ("
                   "select 1 from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey) "
                   "where k.contype = 'c' and k.convalidated and k.conrelid = format('public.%I', c.table_name)::regclass "
                   "and a.attname = c.column_name and pg_get_constraintdef(k.oid) like '%NaN%')"),
          one(cur, "select count(*) from pg_constraint where connamespace='public'::regnamespace and conname like '%\\_not\\_nan'")),
         (41, 41, 19))
    cur.execute("select column_name from information_schema.columns where table_name='inference_requests' and column_name in "
                "('requested_model','request_group_id','attempt_no','route','input_cost','output_cost','currency','usd_inr_rate')")
    r.ok("023: the 8 inference_requests columns", len(cur.fetchall()), 8)
    r.ok("023: wallet idempotency index is unique and partial; wallets reference profiles",
         (one(cur, "select indisunique and indpred is not null from pg_index where indexrelid = 'public.wallet_transactions_idempotency_key_unique'::regclass"),
          one(cur, "select pg_get_constraintdef(oid) from pg_constraint where conname = 'wallets_user_id_fkey'")),
         (True, "FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE RESTRICT"))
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
    r.ok("021 marker reads 'not applied' (no crash) before deployments exists",
         one(cur, migrate.PENDING["021_deployments_hourly_rate_precision.sql"][0]), False)
    r.ok("021 deployment events marker reads 'not applied' before deployment_events exists",
         one(cur, migrate.PENDING["021_deployment_events.sql"][0]), False)
    r.ok("022 marker reads 'not applied' (no crash) on an empty database",
         one(cur, migrate.PENDING["022_fk_indexes_and_numeric_nan_guards.sql"][0]), False)
    dep_db = DB_PREFIX + "migration021_dep"
    dep_conn = srv.fresh_db(dep_db)
    dep_cur = dep_conn.cursor()
    rc, err = srv.psql_file(dep_db, MIGRATIONS / "000_baseline_schema.sql")
    r.ok("throwaway 021 dependency database baseline applies",
         (rc, err), (0, ""))
    r.ok("021 dependency registration includes 009 deployment provider instances",
         migrate.PENDING["021_deployment_events.sql"][1],
         ["009_deployment_provider_instances.sql"])
    r.ok("021 is not applied before 009 is applied",
         one(dep_cur, migrate.PENDING["021_deployment_events.sql"][0]), False)
    rc, err = srv.psql_file(dep_db, MIGRATIONS / "009_deployment_provider_instances.sql")
    r.ok("009 dependency applies in the throwaway 021 dependency database",
         (rc, err == "" or "NOTICE:" in err), (0, True))
    rc, err = srv.psql_file(dep_db, MIGRATIONS / "021_deployment_events.sql")
    r.ok("021 deployment events applies after 009",
         (rc, err), (0, ""))
    r.ok("021 deployment events marker succeeds after dependency",
         one(dep_cur, migrate.PENDING["021_deployment_events.sql"][0]), True)
    if one(dep_cur, "select exists (select 1 from pg_roles where rolname = 'service_role')"):
        r.ok("021: service_role may only SELECT and INSERT deployment events (append-only history)",
             [one(dep_cur, f"select has_table_privilege('service_role', 'public.deployment_events', '{p}')")
              for p in ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE")], [True, True, False, False, False])
    dep_conn.close()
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
    # 035 reads applied on a server without pg_cron (this local cluster): there is nothing to schedule here.
    r.ok("status: all 46 pending migrations (both chains, 005, 019-027 incl. 021_llm_health_check_history, 029-034, 036-037, "
         "038_gpu, 039-046, 048-050 incl. both 050 files) reported NOT applied; 035 reads "
         "applied without pg_cron and 038 is present from the baseline", (rc, out.count("NOT applied"), "applied      035" in out,
         "applied      038" in out), (0, 46, True, True))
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
    for name in ("005_admin_permissions.sql", "019_inference_request_cost_precision.sql", "020_llm_model_endpoints.sql",
                 "021_deployment_events.sql", "021_deployments_hourly_rate_precision.sql"):
        rc, out = run("apply", name, "--confirm", name)
        r.ok(f"apply {name[:3]}: applied and verified", (rc, "applied and verified" in out), (0, True))
    r.ok("019 applied by the tool: cost is numeric(18,8)",
         one(cur, "select numeric_precision || ',' || numeric_scale from information_schema.columns "
                  "where table_name = 'inference_requests' and column_name = 'cost'"), "18,8")
    r.ok("021 applied by the tool: hourly_rate is numeric(14,4), its >= 0 check kept",
         (one(cur, "select numeric_precision || ',' || numeric_scale from information_schema.columns "
                   "where table_name = 'deployments' and column_name = 'hourly_rate'"),
          one(cur, "select count(*) from pg_constraint where conname = 'deployments_hourly_rate_check'")), ("14,4", 1))
    rc, out = run("apply", "020_llm_model_endpoints.sql", "--confirm", "020_llm_model_endpoints.sql")
    r.ok("apply 020 again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    rc, out = run("apply", "022_fk_indexes_and_numeric_nan_guards.sql", "--confirm", "022_fk_indexes_and_numeric_nan_guards.sql")
    r.ok("apply 022 refused while 018_payment_orders is missing", (rc != 0, "needs 018_payment_orders.sql" in out), (True, True))
    rc, out = run("apply", "023_inference_billing_detail_and_wallet_integrity.sql", "--confirm", "023_inference_billing_detail_and_wallet_integrity.sql")
    r.ok("apply 023 refused while 022 is missing", (rc != 0, "needs 022_fk_indexes_and_numeric_nan_guards.sql" in out), (True, True))
    rc, out = run("status")
    r.ok("status after: 10 applied including baseline 038, 39 pending", (out.count("NOT applied"), out.count("  applied ")), (39, 10))
    r.ok("status shows 019's low-traffic warning", "apply at low traffic" in out, True)
    r.ok("status never writes: no new objects from a status run",
         one(cur, "select count(*) from pg_proc where proname = 'rate_limit_hit'"), 0)
    for name in ("018_payment_orders.sql", "022_fk_indexes_and_numeric_nan_guards.sql"):
        rc, out = run("apply", name, "--confirm", name)
        r.ok(f"apply {name[:3]}: applied and verified", (rc, "applied and verified" in out), (0, True))
    r.ok("022 applied by the tool: 23 idx_*_fk indexes and 19 validated *_not_nan checks",
         (one(cur, "select count(*) from pg_index i join pg_class c on c.oid = i.indexrelid where i.indisvalid "
                   "and c.relname like 'idx\\_%\\_fk'"),
          one(cur, "select count(*) from pg_constraint where convalidated and conname like '%\\_not\\_nan'")), (23, 19))
    cur.execute("begin")
    cur.execute("savepoint s")
    try:
        cur.execute("insert into wallets (user_id, balance, updated_at) values ('mig-022', 'NaN', now()::text)")
        nan_state = "accepted"
    except Exception as exc:  # noqa: BLE001
        nan_state = getattr(exc, "pgcode", "?")
    cur.execute("rollback to savepoint s")
    cur.execute("insert into wallets (user_id, balance, updated_at) values ('mig-022', 12.5, now()::text)")
    r.ok("after 022: NaN refused (23514), 12.5 accepted", (nan_state, one(cur, "select balance::text from wallets where user_id='mig-022'")),
         ("23514", "12.50"))
    cur.execute("rollback")
    # dev gained idx_gpu_providers_reviewed_by_fk / archived_by_fk outside 022; the marker must still read applied
    cur.execute("begin")
    cur.execute("create index idx_wallets_currency_fk on wallets (currency)")
    r.ok("022 marker still reads applied with an extra unrelated idx_*_fk index",
         one(cur, migrate.PENDING["022_fk_indexes_and_numeric_nan_guards.sql"][0]), True)
    cur.execute("rollback")
    rc, out = run("apply", "022_fk_indexes_and_numeric_nan_guards.sql", "--confirm", "022_fk_indexes_and_numeric_nan_guards.sql")
    r.ok("apply 022 again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    rc, out = run("status")
    r.ok("status after 022: 12 applied, 37 pending", (out.count("NOT applied"), out.count("  applied ")), (37, 12))
    name = "023_inference_billing_detail_and_wallet_integrity.sql"
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 023: applied and verified", (rc, "applied and verified" in out), (0, True))
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 023 again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    cur.execute("begin")
    cur.execute("insert into profiles (user_id, full_name, email) values ('mig-023', 'M', 'mig-023@example.invalid')")

    def state(sql, args=()):
        cur.execute("savepoint s")
        try:
            cur.execute(sql, args)
            cur.execute("release savepoint s")
            return "ok"
        except Exception as exc:  # noqa: BLE001
            cur.execute("rollback to savepoint s")
            return getattr(exc, "pgcode", "?")
    tx = ("insert into wallet_transactions (user_id, transaction_type, direction, amount, idempotency_key) "
          "values ('mig-023', 'top_up', 'credit', 1, %s)")
    r.ok("after 023: wallet for a missing profile refused (23503); for a profile accepted",
         (state("insert into wallets (user_id, balance, updated_at) values ('mig-023-nobody', 1, now()::text)"),
          state("insert into wallets (user_id, balance, updated_at) values ('mig-023', 1, now()::text)")), ("23503", "ok"))
    r.ok("after 023: a repeated idempotency key refused (23505); NULL keys still repeat",
         (state(tx, ("k1",)), state(tx, ("k1",)), state(tx, (None,)), state(tx, (None,))), ("ok", "23505", "ok", "ok"))
    r.ok("after 023: telemetry detail columns accept a split cost and refuse NaN / a negative cost / a zero rate",
         (state("insert into inference_requests (user_id, model_name, requested_model, request_group_id, attempt_no, route, cost, "
                "input_cost, output_cost, currency, usd_inr_rate) values ('mig-023', 'groq/m', 'auto', gen_random_uuid(), 2, "
                "'cheapest', 0.3, 0.1, 0.2, 'INR', 92.55)"),
          state("insert into inference_requests (user_id, input_cost) values ('mig-023', 'NaN')"),
          state("insert into inference_requests (user_id, output_cost) values ('mig-023', -1)"),
          state("insert into inference_requests (user_id, usd_inr_rate) values ('mig-023', 0)"),
          state("insert into inference_requests (user_id, attempt_no) values ('mig-023', 0)")),
         ("ok", "23514", "23514", "23514", "23514"))
    cur.execute("rollback")
    rc, out = run("status")
    r.ok("status after 023: 13 applied, 36 pending; 022 still reads applied (023 names do not match its marker)",
         (out.count("NOT applied"), out.count("  applied "), "applied      022" in out), (36, 13, True))
    name = "025_wallet_reservations.sql"
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 025 refused while 024 is missing", (rc != 0, "needs 024_wallet_balance_floor_and_append_only_ledger.sql" in out), (True, True))
    for name in ("024_wallet_balance_floor_and_append_only_ledger.sql", "025_wallet_reservations.sql",
                 "026_model_free_flag_and_positive_gpu_prices.sql", "027_gpu_usage_billing.sql",
                 "029_wallet_transaction_currency_audit.sql", "030_llm_request_billing_links.sql",
                 "031_notebook_usage_integrity.sql", "032_wallet_hold_protection.sql",
                 "033_financial_integrity_hardening.sql", "034_api_key_hash_format.sql"):
        rc, out = run("apply", name, "--confirm", name)
        r.ok(f"apply {name[:3]}: applied and verified", (rc, "applied and verified" in out), (0, True))
        rc, out = run("apply", name, "--confirm", name)
        r.ok(f"apply {name[:3]} again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    name = "035_wallet_reservation_expiry_schedule.sql"
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 035 without pg_cron: already applied (nothing to schedule), nothing done", (rc, "already applied" in out), (0, True))
    name = "036_refund_link_counts_only_effective_credits.sql"
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 036: applied and verified", (rc, "applied and verified" in out), (0, True))
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 036 again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    rc, out = run("status")
    r.ok("status after 036: 24 applied, 25 pending; 022 and 023 still read applied",
         (out.count("NOT applied"), out.count("  applied "), "applied      022" in out, "applied      023" in out), (25, 24, True, True))
    name = "037_llm_reservation_source_and_subpaisa_carry.sql"
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 037: applied and verified", (rc, "applied and verified" in out), (0, True))
    rc, out = run("apply", name, "--confirm", name)
    r.ok("apply 037 again: already applied, nothing done", (rc, "already applied" in out), (0, True))
    rc, out = run("status")
    r.ok("status after 037: 25 applied, 24 pending; 022 and 023 still read applied",
         (out.count("NOT applied"), out.count("  applied "), "applied      022" in out, "applied      023" in out), (24, 25, True, True))
    env.pop("MIGRATION_DATABASE_URL")
    rc, out = run("status")
    r.ok("without MIGRATION_DATABASE_URL the tool stops (it never reads .env)", (rc != 0, "MIGRATION_DATABASE_URL" in out), (True, True))
    conn.close()


# ── 1h. migrations 024-029: wallet floor and ledger, reservations (under concurrency), pricing, GPU billing, currency ──

def billing_024_029(srv, r):
    """The approved billing rules (2026-12-12) on a fully migrated database, including separate connections at once."""
    import threading
    db = DB_PREFIX + "billing"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1h. Migrations 024-029: wallet floor, append-only ledger, reservations, pricing, GPU billing, currency")
    for m in APPLIED + PROPOSED:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    dsn = srv.url(db).replace("postgresql+psycopg2://", "postgresql://")

    def state(sql, args=()):
        cur.execute("savepoint s")
        try:
            cur.execute(sql, args)
            cur.execute("release savepoint s")
            return "ok"
        except psycopg2.Error as exc:
            cur.execute("rollback to savepoint s")
            return exc.pgcode or type(exc).__name__

    def fresh_wallet(user, balance):
        cur.execute("insert into profiles (user_id, full_name, email) values (%s, 'B', %s)", (user, user + "@example.invalid"))
        cur.execute("insert into wallets (user_id, balance, updated_at) values (%s, %s, now()::text)", (user, balance))

    def balance(user):
        return one(cur, f"select balance::text from wallets where user_id = '{user}'")

    # 024 ─ balance floor and append-only ledger
    cur.execute("begin")
    fresh_wallet("b-024", 10)
    r.ok("024: a negative wallet balance is refused (23514); zero is allowed",
         (state("update wallets set balance = -0.01 where user_id = 'b-024'"), state("update wallets set balance = 0 where user_id = 'b-024'")),
         ("23514", "ok"))
    cur.execute("insert into wallet_transactions (id, user_id, transaction_type, direction, amount, status) "
                "values ('00000000-0000-0000-0000-0000000000a1', 'b-024', 'usage_charge', 'debit', 10, 'completed')")
    tx = "update wallet_transactions set {} where id = '00000000-0000-0000-0000-0000000000a1'"
    r.ok("024: a refund may raise refunded_amount (with updated_at), never lower it or exceed the amount",
         (state(tx.format("refunded_amount = 4, updated_at = 'x'")), state(tx.format("refunded_amount = 3")),
          state(tx.format("refunded_amount = 10.01"))), ("ok", "IXL02", "23514"))
    r.ok("024: amount, direction, user and description are frozen (IXL01); a completed status cannot change (IXL03)",
         (state(tx.format("amount = 9")), state(tx.format("direction = 'credit'")), state(tx.format("user_id = 'x'")),
          state(tx.format("description = 'edited'")), state(tx.format("status = 'failed'"))), ("IXL01",) * 4 + ("IXL03",))
    cur.execute("insert into wallet_transactions (id, user_id, transaction_type, direction, amount, status) "
                "values ('00000000-0000-0000-0000-0000000000a2', 'b-024', 'top_up', 'credit', 5, 'pending')")
    r.ok("024: a pending transaction may complete",
         state("update wallet_transactions set status = 'completed' where id = '00000000-0000-0000-0000-0000000000a2'"), "ok")
    r.ok("024: ledger rows cannot be deleted (IXL04) or truncated (refused by the reservation foreign key, 0A000, and with CASCADE by the trigger, IXL04)",
         (state("delete from wallet_transactions where user_id = 'b-024'"), state("truncate wallet_transactions"),
          state("truncate wallet_transactions cascade")), ("IXL04", "0A000", "IXL04"))
    r.ok("024: the explicit maintenance setting allows deleting (test cleanup only)",
         state("set local inferxe.ledger_maintenance = 'on'; delete from wallet_transactions where user_id = 'b-024'"), "ok")
    cur.execute("rollback")
    r.ok("024: service_role cannot DELETE or TRUNCATE the ledger",
         (as_role(cur, "service_role", "delete from wallet_transactions"), as_role(cur, "service_role", "truncate wallet_transactions")),
         ("InsufficientPrivilege", "InsufficientPrivilege"))

    # 025 ─ reservations, sequentially
    cur.execute("begin")
    fresh_wallet("b-025", 50)
    res = lambda ref, amt, ttl=900: one(cur, f"select reservation_id::text || '|' || created::text from wallet_reserve('b-025', '{ref}', {amt}, 'llm_inference', {ttl})")
    first = res("req-1", 20)
    r.ok("025: a reservation of 20 against 50 is held; available balance 30, wallet balance unchanged",
         (first.endswith("|true"), one(cur, "select wallet_available_balance('b-025')::text"), balance("b-025")), (True, "30.00", "50.00"))
    r.ok("025: retrying the same reference returns the same hold (no double hold)", res("req-1", 20), first.replace("|true", "|false"))
    r.ok("025: the same reference with another amount is refused (IXW05)", state("select * from wallet_reserve('b-025', 'req-1', 21)"), "IXW05")
    r.ok("025: a hold above the available balance is refused (IXW01)", state("select * from wallet_reserve('b-025', 'req-2', 30.01)"), "IXW01")
    r.ok("025: amounts must be whole paise and positive (22023)",
         (state("select * from wallet_reserve('b-025', 'req-x', 1.234)"), state("select * from wallet_reserve('b-025', 'req-y', 0)"),
          state("select * from wallet_reserve('b-025', 'req-z', 'NaN')")), ("22023",) * 3)
    rid = first.split("|")[0]
    cur.execute(f"select status, settled_amount::text, released_amount::text, balance_after::text, transaction_id::text from wallet_settle('b-025', '{rid}', 12.34)")
    settled = cur.fetchone()
    r.ok("025: settling 12.34 debits it, releases 7.66, balance 37.66", settled[:4], ("settled", "12.34", "7.66", "37.66"))
    r.ok("025: the settlement is one ledger row (usage_charge debit, reservation key)",
         one(cur, f"select transaction_type || '/' || direction || '/' || amount || '/' || idempotency_key from wallet_transactions where id = '{settled[4]}'"),
         f"usage_charge/debit/12.34/reservation:{rid}:settle")
    r.ok("025: settling again with the same amount returns the same transaction; another amount is refused (IXW03)",
         (one(cur, f"select transaction_id::text from wallet_settle('b-025', '{rid}', 12.34)"), state(f"select * from wallet_settle('b-025', '{rid}', 13)")),
         (settled[4], "IXW03"))
    r.ok("025: a settled hold cannot be released (IXW03)", state(f"select * from wallet_release('b-025', '{rid}')"), "IXW03")
    r.ok("025: audit trail: reserved 20.00, settled 12.34, released 7.66",
         one(cur, f"select string_agg(event || ' ' || amount, ', ' order by id) from wallet_reservation_events where reservation_id = '{rid}'"),
         "reserved 20.00, settled 12.34, released 7.66")
    failed_early = res("req-failed", 10).split("|")[0]
    r.ok("025: inference failing before it starts: the full hold is released, nothing charged, repeat is harmless",
         (one(cur, f"select status || ' ' || released_amount from wallet_release('b-025', '{failed_early}', 'provider error before start')"),
          one(cur, f"select status from wallet_release('b-025', '{failed_early}')"), balance("b-025")), ("released 10.00", "released", "37.66"))
    zero = res("req-zero", 5).split("|")[0]
    r.ok("025: settling 0 (no tokens processed) releases the hold without a ledger row",
         (one(cur, f"select status from wallet_settle('b-025', '{zero}', 0)"), balance("b-025"),
          one(cur, "select count(*) from wallet_transactions where user_id = 'b-025'")), ("released", "37.66", 1))
    over = res("req-over", 5).split("|")[0]
    r.ok("025: an actual cost above the hold is debited when the wallet covers it",
         one(cur, f"select settled_amount || ' ' || released_amount || ' ' || balance_after from wallet_settle('b-025', '{over}', 6)"), "6.00 0.00 31.66")
    big = res("req-big", 30).split("|")[0]
    r.ok("025: ... and refused when it does not (IXW01), the hold kept", (state(f"select * from wallet_settle('b-025', '{big}', 31.67)"),
         one(cur, f"select status from wallet_reservations where id = '{big}'")), ("IXW01", "held"))
    r.ok("025: unknown or another user's reservation (IXW02)", (state("select * from wallet_settle('b-025', gen_random_uuid(), 1)"),
         state(f"select * from wallet_settle('b-024', '{big}', 1)")), ("IXW02", "IXW02"))
    cur.execute("insert into wallet_reservations (id, user_id, reference, kind, amount, created_at, expires_at) values "
                "('00000000-0000-0000-0000-0000000000e1', 'b-025', 'req-old', 'llm_inference', 1, now() - interval '2 hours', now() - interval '1 hour')")
    r.ok("025: an expired hold is expired by the sweeper and can no longer be settled (IXW04)",
         (one(cur, "select wallet_expire_reservations()"), one(cur, "select status from wallet_reservations where reference = 'req-old'"),
          state("select * from wallet_settle('b-025', '00000000-0000-0000-0000-0000000000e1', 1)")), (1, "expired", "IXW04"))
    r.ok("025: reservations are frozen except their outcome; events are append-only (IXL01)",
         (state(f"update wallet_reservations set amount = 1 where id = '{big}'"), state("update wallet_reservation_events set amount = 0"),
          state("delete from wallet_reservation_events")), ("IXL01", "IXL01", "IXL01"))
    r.ok("025: the 024 floor holds even if a direct debit spends held money: settle refused (IXW01), never negative",
         (state("update wallets set balance = 1 where user_id = 'b-025'"), state(f"select * from wallet_settle('b-025', '{big}', 2)"), balance("b-025")),
         ("ok", "IXW01", "1.00"))
    cur.execute("rollback")
    r.ok("025: anon and authenticated cannot call wallet_reserve; service_role can, but cannot write the table directly",
         (as_role(cur, "anon", "select * from wallet_reserve('x', 'y', 1)"), as_role(cur, "authenticated", "select wallet_available_balance('x')"),
          as_role(cur, "service_role", "select wallet_available_balance('x')"),
          as_role(cur, "service_role", "insert into wallet_reservations (user_id, reference, kind, amount, expires_at) values ('x','y','other',1,now()+interval '1 hour')")),
         ("InsufficientPrivilege", "InsufficientPrivilege", "allowed", "InsufficientPrivilege"))
    r.ok("025: RLS on both reservation tables", one(cur, "select bool_and(relrowsecurity) from pg_class where relname in "
                                                         "('wallet_reservations', 'wallet_reservation_events')"), True)

    # 025 ─ concurrency: separate connections (service_role) at once
    cur.execute("begin")
    fresh_wallet("b-conc", 50)
    cur.execute("commit")
    outcomes, holds = [], []
    lock = threading.Lock()

    def worker(fn):
        c = psycopg2.connect(dsn, options="-c role=service_role")
        c.autocommit = True
        try:
            out = fn(c.cursor())
        except psycopg2.Error as e:
            out = e.pgcode
        finally:
            c.close()
        with lock:
            outcomes.append(out)

    def run_all(fns):
        outcomes.clear()
        threads = [threading.Thread(target=worker, args=(f,)) for f in fns]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        return sorted(map(str, outcomes))

    def reserve(i):
        def f(k):
            k.execute(f"select reservation_id::text from wallet_reserve('b-conc', 'c-{i}', 10)")
            rid_ = k.fetchone()[0]
            with lock:
                holds.append(rid_)
            return "held"
        return f
    got = run_all([reserve(i) for i in range(8)])
    r.ok("025: 8 concurrent holds of 10 against 50: exactly 5 held, 3 refused as insufficient (IXW01)", got, ["IXW01"] * 3 + ["held"] * 5)
    r.ok("025: available balance 0, wallet balance still 50", (one(cur, "select wallet_available_balance('b-conc')::text"), balance("b-conc")), ("0.00", "50.00"))
    held_ref = one(cur, f"select reference from wallet_reservations where id = '{holds[0]}'")  # which 5 of 8 won is not fixed
    same = run_all([lambda k: (k.execute(f"select created::text from wallet_reserve('b-conc', '{held_ref}', 10)"), k.fetchone()[0])[1] for _ in range(4)])
    r.ok("025: 4 concurrent retries of one reference: no new hold", (same, one(cur, "select count(*) from wallet_reservations where user_id = 'b-conc'")),
         (["false"] * 4, 5))

    def settle(rid_):
        return lambda k: (k.execute(f"select status from wallet_settle('b-conc', '{rid_}', 7.5)"), k.fetchone()[0])[1]
    got = run_all([settle(x) for x in holds] + [settle(holds[0])])
    r.ok("025: 5 concurrent settlements of 7.50 (+1 duplicate): all settled, each charged once", got, ["settled"] * 6)
    r.ok("025: balance 50 - 5 x 7.50 = 12.50; 5 ledger rows; ledger and balance reconcile",
         (balance("b-conc"), one(cur, "select count(*) from wallet_transactions where user_id = 'b-conc'"),
          one(cur, "select (50 - sum(amount))::text from wallet_transactions where user_id = 'b-conc'")), ("12.50", 5, "12.50"))
    debits = run_all([lambda k: (k.execute("select status from wallet_reserve('b-conc', 'd-' || gen_random_uuid(), 2.5)"), k.fetchone()[0])[1] for _ in range(8)])
    r.ok("025: 8 more concurrent holds of 2.50 against 12.50: exactly 5 held", debits, ["IXW01"] * 3 + ["held"] * 5)

    # 026 ─ pricing
    r.ok("026: every seeded zero-price model is flagged free with both prices still 0",
         (one(cur, "select is_free::text || ' ' || input_usd_per_1m || ' ' || output_usd_per_1m from llm_model_endpoints "
                   "where id = 'openrouter/nvidia/nemotron-3.5-lightning:free'"),
          one(cur, "select count(*) from llm_model_endpoints where is_free"),
          one(cur, "select count(*) from llm_model_endpoints where input_usd_per_1m = 0 and output_usd_per_1m = 0 and not is_free")),
         ("true 0.000000 0.000000", 9, 0))
    cur.execute("begin")
    ins = "insert into llm_model_endpoints (id, input_usd_per_1m, output_usd_per_1m, is_free) values ('groq/{}', {}, {}, {})"
    r.ok("026: a zero-priced model must be marked free, a free model cannot carry a price, prices cannot be negative",
         (state(ins.format("a", 0, 0, "false")), state(ins.format("b", 0, 0, "true")), state(ins.format("c", 0.1, 0, "true")),
          state(ins.format("d", 0.1, 0, "false")), state(ins.format("e", -1, 1, "false"))), ("23514", "ok", "23514", "ok", "23514"))
    gi = "insert into gpu_inventory (id, name, gpu_model, vram, region, price, updated_at) values ('{}', 'n', 'm', '24GB', 'in', {}, 'now')"
    gl = "insert into gpu_listings (name, gpu_model, hourly_price) values ('n', 'm', {})"
    r.ok("026: GPU prices must be above 0 (inventory and listings; NaN still refused)",
         (state(gi.format("g0", 0)), state(gi.format("g1", 0.01)), state(gl.format(0)), state(gl.format(60)), state(gl.format("'NaN'"))),
         ("23514", "ok", "23514", "ok", "23514"))
    cur.execute("rollback")

    # 027 ─ GPU billing
    cur.execute("begin")
    r.ok("027: INR 60/h: 30 min = 60.00, 90 min = 90.00, 120 min = 120.00, 0 s = 60.00, 90 min + 1.295 s = 90.02",
         one(cur, "select string_agg(gpu_billable_amount(60, s)::text, ' ' order by o) from (values (1, 1800), (2, 5400), (3, 7200), (4, 0), (5, 5401.295)) v(o, s)"),
         "60.00 90.00 120.00 60.00 90.02")
    r.ok("027: negative or NaN inputs refused (22023)", (state("select gpu_billable_amount(-1, 10)"), state("select gpu_billable_amount(60, 'NaN')")), ("22023", "22023"))
    fresh_wallet("b-027", 200)
    dep = "insert into deployments (id, user_id, name, model_name, gpu_model, status, hourly_rate, metadata) values (%s, 'b-027', 'd', 'm', 'L4', 'stopped', 60, %s)"
    cur.execute(dep, ("00000000-0000-0000-0000-0000000000d1", "{}"))
    cur.execute(dep, ("00000000-0000-0000-0000-0000000000d2", '{"workload": "notebook"}'))
    cur.execute("insert into notebook_sessions (id, user_id, deployment_id) values ('00000000-0000-0000-0000-0000000000f2', 'b-027', '00000000-0000-0000-0000-0000000000d2')")
    usage = ("insert into usage_records (id, user_id, deployment_id, gpu_model, duration_seconds, amount, currency, metadata) values "
             "(%s, 'b-027', %s, 'L4', %s, 0, 'INR', jsonb_build_object('kind', 'gpu_runtime', 'verified', %s, 'hourly_rate', 60, "
             "'started_at', %s, 'stopped_at', %s))")
    cur.execute(usage, ("00000000-0000-0000-0000-0000000000c1", "00000000-0000-0000-0000-0000000000d1", 5400, True, "2026-12-12T10:00:00+00:00", "2026-12-12T11:30:00+00:00"))
    r.ok("027: an application-shaped usage row is filled from its metadata: verified, unbilled, 5400 s billed as 90.00",
         one(cur, "select usage_kind || ' ' || hourly_rate::float || ' ' || verified || ' ' || billing_status || ' ' || billable_seconds::float || ' ' || billable_amount "
                  "from usage_records where id = '00000000-0000-0000-0000-0000000000c1'"), "gpu_runtime 60 true unbilled 5400 90.00")
    r.ok("027: a second row for the same run (same deployment and start) is refused (23505)",
         state(usage, ("00000000-0000-0000-0000-0000000000c9", "00000000-0000-0000-0000-0000000000d1", 5400, True, "2026-12-12T10:00:00+00:00", "2026-12-12T11:30:00+00:00")), "23505")
    cur.execute(usage, ("00000000-0000-0000-0000-0000000000c2", "00000000-0000-0000-0000-0000000000d1", 600, False, "2026-12-12T12:00:00+00:00", "2026-12-12T12:10:00+00:00"))
    r.ok("027: unverified usage is pending_reconciliation and cannot be charged (IXU01) or marked chargeable directly (23514)",
         (one(cur, "select billing_status from usage_records where id = '00000000-0000-0000-0000-0000000000c2'"),
          state("select * from usage_charge('00000000-0000-0000-0000-0000000000c2')"),
          state("update usage_records set billing_status = 'unbilled' where id = '00000000-0000-0000-0000-0000000000c2'")),
         ("pending_reconciliation", "IXU01", "23514"))
    r.ok("027: reconciling it with the confirmed stop time (12:40) recomputes 40 min -> one hour = 60.00, unbilled",
         one(cur, "select billing_status || ' ' || verified || ' ' || duration_seconds::float || ' ' || billable_amount from "
                  "usage_reconcile('00000000-0000-0000-0000-0000000000c2', '2026-12-12T12:40:00+00:00', 'verified', 'provider log')"),
         "unbilled true 2400 60.00")
    cur.execute("select transaction_id::text, amount::text, balance_after::text from usage_charge('00000000-0000-0000-0000-0000000000c1')")
    charged = cur.fetchone()
    r.ok("027: charging the verified run debits 90.00 once (balance 110.00); repeating returns the same transaction",
         (charged[1:], one(cur, "select transaction_id::text from usage_charge('00000000-0000-0000-0000-0000000000c1')"), balance("b-027"),
          one(cur, "select billing_status from usage_records where id = '00000000-0000-0000-0000-0000000000c1'")),
         (("90.00", "110.00"), charged[0], "110.00", "billed"))
    r.ok("027: billed usage cannot be reconciled again (IXU03)", state("select * from usage_reconcile('00000000-0000-0000-0000-0000000000c1')"), "IXU03")
    cur.execute(usage, ("00000000-0000-0000-0000-0000000000c3", "00000000-0000-0000-0000-0000000000d2", 1800, True, "2026-12-12T13:00:00+00:00", "2026-12-12T13:30:00+00:00"))
    r.ok("027: notebook GPU usage is linked to its session and refused for charging (IXU04: notebook billing not enabled)",
         (one(cur, "select notebook_session_id::text from usage_records where id = '00000000-0000-0000-0000-0000000000c3'"),
          state("select * from usage_charge('00000000-0000-0000-0000-0000000000c3')")), ("00000000-0000-0000-0000-0000000000f2", "IXU04"))
    cur.execute("update wallets set balance = 10 where user_id = 'b-027'")
    r.ok("027: a charge the wallet cannot cover is refused (IXW01); the usage stays unbilled",
         (state("select * from usage_charge('00000000-0000-0000-0000-0000000000c2')"),
          one(cur, "select billing_status from usage_records where id = '00000000-0000-0000-0000-0000000000c2'")), ("IXW01", "unbilled"))
    r.ok("027: 'billed' without a ledger transaction is refused (23514)",
         state("update usage_records set billing_status = 'billed' where id = '00000000-0000-0000-0000-0000000000c2'"), "23514")
    cur.execute("rollback")
    r.ok("027: anon cannot charge or reconcile usage", (as_role(cur, "anon", "select * from usage_charge(gen_random_uuid())"),
         as_role(cur, "authenticated", "select * from usage_reconcile(gen_random_uuid())")), ("InsufficientPrivilege", "InsufficientPrivilege"))

    # 029 ─ currency audit
    cur.execute("begin")
    fresh_wallet("b-029", 0)
    ct = ("insert into wallet_transactions (user_id, transaction_type, direction, amount, status, original_amount, original_currency, "
          "exchange_rate, converted_at) values ('b-029', 'top_up', 'credit', {}, 'completed', {}, {}, {}, {})")
    r.ok("029: a converted top-up stores amount = original x rate; a mismatch, partial or NaN record is refused; INR rows need none",
         (state(ct.format(850, 10, "'USD'", 85, "now()")), state(ct.format(851, 10, "'USD'", 85, "now()")),
          state(ct.format(850, 10, "'USD'", "NULL", "now()")), state(ct.format(850, 10, "'USD'", "'NaN'", "now()")),
          state(ct.format(100, "NULL", "NULL", "NULL", "NULL"))), ("ok", "23514", "23514", "23514", "ok"))
    r.ok("029: the conversion record is frozen once written (IXL01)",
         state("update wallet_transactions set exchange_rate = 86 where user_id = 'b-029' and original_currency = 'USD'"), "IXL01")
    cur.execute("rollback")

    # 030 ─ LLM request billing links (authorized 2026-12-12 for local tests and rehearsal; no charging policy)
    cur.execute("begin")
    fresh_wallet("b-030", 100)
    fresh_wallet("b-030x", 100)
    r.ok("030: existing-style telemetry rows still work; 'interrupted' and 'not_started' accepted; unknown statuses refused",
         (state("insert into inference_requests (user_id, model_name, status, cost) values ('b-030', 'groq/m', 'success', 0.5)"),
          state("insert into inference_requests (user_id, model_name, status) values ('b-030', 'groq/m', 'failed')"),
          state("insert into inference_requests (user_id, status, output_tokens) values ('b-030', 'interrupted', 12)"),
          state("insert into inference_requests (user_id, status) values ('b-030', 'not_started')"),
          state("insert into inference_requests (user_id, status) values ('b-030', 'timeout')")), ("ok", "ok", "ok", "ok", "23514"))
    cr = "insert into inference_requests (user_id, status, client_request_id, attempt_no) values (%s, 'success', %s, %s)"
    r.ok("030: a client request id is unique per user and attempt (NULL attempt = 1); failover attempts and other users may reuse it",
         (state(cr, ("b-030", "req-1", None)), state(cr, ("b-030", "req-1", None)), state(cr, ("b-030", "req-1", 1)),
          state(cr, ("b-030", "req-1", 2)), state(cr, ("b-030x", "req-1", None)), state(cr, ("b-030", "req-2", None))),
         ("ok", "23505", "23505", "ok", "ok", "ok"))
    r.ok("030: an empty, over-long (129) or control-character client request id is refused (23514)",
         (state(cr, ("b-030", "", None)), state(cr, ("b-030", "x" * 129, None)), state(cr, ("b-030", "a\nb", None)),
          state(cr, ("b-030", "x" * 128, None))), ("23514", "23514", "23514", "ok"))

    def hold(user, ref, amount):
        return one(cur, f"select reservation_id::text from wallet_reserve('{user}', '{ref}', {amount})")

    def settle_(user, rid_, amount):
        return one(cur, f"select transaction_id::text from wallet_settle('{user}', '{rid_}', {amount})")
    rid1 = hold("b-030", "r-1", 5)
    tx1 = settle_("b-030", rid1, 2.5)
    rid2 = hold("b-030", "r-2", 5)
    tx2 = settle_("b-030", rid2, 1)
    lk = "insert into inference_requests (id, user_id, status, reservation_id, wallet_transaction_id) values (%s, %s, %s, %s, %s)"
    q1, q2, q3 = ("00000000-0000-0000-0000-0000000030a1", "00000000-0000-0000-0000-0000000030a2", "00000000-0000-0000-0000-0000000030a3")
    r.ok("030: a request links to its hold and its settlement debit; failover attempts may share the hold; one debit per request (23505)",
         (state(lk, (q1, "b-030", "success", rid1, tx1)), state(lk, (q2, "b-030", "failed", rid1, None)),
          state(lk, (q3, "b-030", "success", None, tx1))), ("ok", "ok", "23505"))
    credit = one(cur, "insert into wallet_transactions (user_id, transaction_type, direction, amount, status) "
                      "values ('b-030', 'top_up', 'credit', 1, 'completed') returning id::text")
    r.ok("030: another user's hold (IXR01) or debit (IXR02), a credit (IXR02), a debit that did not settle the linked hold "
         "(IXR03) and an unknown hold (23503) are refused",
         (state(lk, (q3, "b-030x", "success", rid1, None)), state(lk, (q3, "b-030x", "success", None, tx2)),
          state(lk, (q3, "b-030", "success", None, credit)), state(lk, (q3, "b-030", "success", rid1, tx2)),
          state(lk, (q3, "b-030", "success", "00000000-0000-0000-0000-00000000dead", None))),
         ("IXR01", "IXR02", "IXR02", "IXR03", "23503"))
    r.ok("030: a not_started request cannot carry a ledger debit (23514)", state(lk, (q3, "b-030", "not_started", None, tx2)), "23514")
    rid3 = hold("b-030", "r-3", 5)
    r.ok("030: a link may be filled in later, but once set never changed to another hold or debit (IXR04)",
         (state(lk, (q3, "b-030", "pending", rid3, None)), state(f"update inference_requests set status = 'success', "
          f"wallet_transaction_id = '{settle_('b-030', rid3, 3)}' where id = '{q3}'"),
          state(f"update inference_requests set wallet_transaction_id = '{tx2}' where id = '{q1}'"),
          state(f"update inference_requests set reservation_id = '{rid2}' where id = '{q1}'"),
          state(f"update inference_requests set latency_ms = 12 where id = '{q1}'")), ("ok", "ok", "IXR04", "IXR04", "ok"))
    r.ok("030: linking does not charge: the balance moved only through wallet_settle (100 - 2.50 - 1 - 3 = 93.50; a ledger "
         "row written directly does not move the balance)", balance("b-030"), "93.50")
    cur.execute("rollback")
    r.ok("030: the backend role can still write telemetry, and the link trigger (run as the caller) can read the hold and "
         "ledger it checks; the browser roles cannot run it",
         one(cur, "select has_table_privilege('service_role', 'public.inference_requests', 'INSERT') "
                  "and has_table_privilege('service_role', 'public.inference_requests', 'UPDATE') "
                  "and has_table_privilege('service_role', 'public.wallet_reservations', 'SELECT') "
                  "and has_table_privilege('service_role', 'public.wallet_transactions', 'SELECT') "
                  "and not has_function_privilege('anon', 'public.inference_requests_billing_links()', 'EXECUTE') "
                  "and not has_function_privilege('authenticated', 'public.inference_requests_billing_links()', 'EXECUTE')"), True)

    # 031 ─ notebook usage integrity (notebook charging stays disabled)
    cur.execute("begin")
    fresh_wallet("b-031", 500)
    ns = "insert into notebook_sessions (id, user_id, status, started_at, stopped_at) values (%s, 'b-031', %s, %s, %s)"
    n1, n2 = "00000000-0000-0000-0000-0000000031a1", "00000000-0000-0000-0000-0000000031a2"
    r.ok("031: a finished session cannot stop before it starts (23514); a running session restarted with an older stopped_at "
         "(the customer route's restart) is still accepted",
         (state(ns, (n1, "stopped", "2026-12-12T10:00:00+00", "2026-12-12T09:00:00+00")),
          state(ns, (n1, "running", "2026-12-12T10:00:00+00", "2026-12-12T09:00:00+00")),
          state(f"update notebook_sessions set status = 'stopped' where id = '{n1}'"),
          state(f"update notebook_sessions set status = 'stopped', stopped_at = '2026-12-12T11:00:00+00' where id = '{n1}'"),
          state(ns, (n2, "terminated", "2026-12-12T10:00:00+00", None))), ("23514", "ok", "23514", "ok", "ok"))
    nu = ("insert into usage_records (user_id, notebook_session_id, duration_seconds, metadata) values ('b-031', %s, 1800, "
          "jsonb_build_object('kind', 'gpu_runtime', 'verified', true, 'hourly_rate', 60, 'started_at', %s::text, "
          "'stopped_at', (%s::timestamptz + interval '30 minutes')::text))")
    r.ok("031: one usage row per notebook run, also without a deployment (23505); another run of the session is accepted",
         (state(nu, (n1, "2026-12-12T10:00:00+00", "2026-12-12T10:00:00+00")), state(nu, (n1, "2026-12-12T10:00:00+00", "2026-12-12T10:00:00+00")),
          state(nu, (n1, "2026-12-12T12:00:00+00", "2026-12-12T12:00:00+00"))), ("ok", "23505", "ok"))
    r.ok("031: notebook usage is still refused for charging (IXU04); nothing was debited",
         (state(f"select * from usage_charge((select id from usage_records where notebook_session_id = '{n1}' limit 1))"), balance("b-031")),
         ("IXU04", "500.00"))
    cur.execute("rollback")
    # 032 ─ wallet hold protection: real commits on separate connections (the check runs at COMMIT)
    def new_conn():
        c = psycopg2.connect(dsn)
        c.autocommit = False
        return c

    def committed(sql, args=()):
        c = new_conn()
        try:
            k = c.cursor()
            k.execute(sql, args)
            row = k.fetchone() if k.description else None
            c.commit()
            return row[0] if row else "ok"
        except psycopg2.Error as e:
            c.rollback()
            return e.pgcode
        finally:
            c.close()

    def app_debit(user, amount):
        """What backend/notifications/service.py process_wallet_debit does: lock, check balance only, update, ledger, commit."""
        c = new_conn()
        try:
            k = c.cursor()
            k.execute("select balance from wallets where user_id = %s for update", (user,))
            bal = k.fetchone()[0]
            if bal < amount:
                c.rollback()
                return "insufficient"
            k.execute("update wallets set balance = %s, updated_at = now()::text where user_id = %s", (bal - amount, user))
            k.execute("insert into wallet_transactions (user_id, transaction_type, direction, amount, balance_after, status, source) "
                      "values (%s, 'usage_charge', 'debit', %s, %s, 'completed', 'customer')", (user, amount, bal - amount))
            c.commit()
            return "ok"
        except psycopg2.Error as e:
            c.rollback()
            return e.pgcode
        finally:
            c.close()

    def wallet_state(user):
        return (balance(user), one(cur, f"select count(*) from wallet_transactions where user_id = '{user}'"),
                one(cur, f"select coalesce(sum(amount) filter (where status = 'held' and expires_at > now()), 0)::text "
                         f"from wallet_reservations where user_id = '{user}'"))

    def reconciles(user, opening):
        return one(cur, f"select ({opening} + coalesce(sum(case direction when 'credit' then amount else -amount end), 0))::text "
                        f"= (select balance::text from wallets where user_id = '{user}') from wallet_transactions where user_id = '{user}'")

    cur.execute("begin")
    for u, b in (("b-032", 50), ("b-032r", 40), ("b-032c", 50), ("b-032m", 100), ("b-032e", 50), ("b-032i", 50)):
        fresh_wallet(u, b)
    cur.execute("commit")
    r.ok("032: insufficient balance: a hold above the balance is refused (IXW01)",
         committed("select status from wallet_reserve('b-032', 'big', 60)"), "IXW01")
    h1 = committed("select reservation_id::text from wallet_reserve('b-032', 'h-1', 30)")
    r.ok("032: with 30 of 50 held, a direct debit of 25 fails at COMMIT (IXW06) and writes nothing; 20 is allowed",
         (app_debit("b-032", 25), wallet_state("b-032"), app_debit("b-032", 20), wallet_state("b-032")),
         ("IXW06", ("50.00", 0, "30.00"), "ok", ("30.00", 1, "30.00")))
    r.ok("032: settling the hold for its full amount still commits (balance 0, the hold consumed), ledger reconciles",
         (committed(f"select balance_after::text from wallet_settle('b-032', '{h1}', 30)"), wallet_state("b-032"), reconciles("b-032", 50)),
         ("0.00", ("0.00", 2, "0"), True))
    r.ok("032: settling the same hold again is idempotent (same result, no new ledger row)",
         (committed(f"select balance_after::text from wallet_settle('b-032', '{h1}', 30)"), wallet_state("b-032")), ("0.00", ("0.00", 2, "0")))
    h2 = committed("select reservation_id::text from wallet_reserve('b-032r', 'h-2', 40)")
    r.ok("032: a fully held wallet cannot be debited; after the hold is released the same debit goes through",
         (app_debit("b-032r", 10), committed(f"select status from wallet_release('b-032r', '{h2}')"), app_debit("b-032r", 10),
          wallet_state("b-032r"), reconciles("b-032r", 40)), ("IXW06", "released", "ok", ("30.00", 1, "0"), True))
    committed("select status from wallet_reserve('b-032c', 'h-3', 30)")
    got = run_all([lambda k: app_debit("b-032c", 10) for _ in range(4)])
    r.ok("032: 4 concurrent direct debits of 10 against 50 with 30 held: exactly 2 go through, 2 fail (IXW06); the hold survives",
         (got, wallet_state("b-032c"), reconciles("b-032c", 50)), (["IXW06", "IXW06", "ok", "ok"], ("30.00", 2, "30.00"), True))
    r.ok("032: the surviving hold settles in full afterwards (the double-spend 025 allowed is closed)",
         committed("select balance_after::text from wallet_settle('b-032c', (select id from wallet_reservations where user_id = 'b-032c'), 30)"), "0.00")

    def mixed(i):
        if i % 2:
            return lambda k: app_debit("b-032m", 20)
        return lambda k: committed(f"select status from wallet_reserve('b-032m', 'm-{i}', 20)")
    got = run_all([mixed(i) for i in range(8)])
    held_n = one(cur, "select count(*) from wallet_reservations where user_id = 'b-032m' and status = 'held'")
    debit_n = one(cur, "select count(*) from wallet_transactions where user_id = 'b-032m'")
    r.ok("032: 4 holds and 4 direct debits of 20 at once against 100: at most 5 succeed in total, the balance always covers "
         "the holds, and balance = 100 - debits",
         (held_n + debit_n <= 5, held_n + debit_n == got.count("ok") + got.count("held"),
          one(cur, "select balance >= (select coalesce(sum(amount), 0) from wallet_reservations where user_id = 'b-032m' and status = 'held') "
                   "from wallets where user_id = 'b-032m'"), reconciles("b-032m", 100)), (True, True, True, True))
    h5 = committed("select reservation_id::text from wallet_reserve('b-032e', 'h-5', 30)")
    c = new_conn()
    k = c.cursor()
    k.execute("set local session_replication_role = replica")  # test only: move the hold's expiry into the past
    k.execute("update wallet_reservations set created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' where id = %s", (h5,))
    c.commit()
    c.close()
    r.ok("032: an expired hold (which wallet_settle refuses, IXW04) does not block a debit",
         (app_debit("b-032e", 40), balance("b-032e")), ("ok", "10.00"))
    committed("select status from wallet_reserve('b-032i', 'h-6', 30)")
    cur.execute("begin")
    r.ok("032: with SET CONSTRAINTS ... IMMEDIATE the same debit is refused at the UPDATE itself; balance increases are never checked",
         (state("set constraints wallets_protect_holds immediate"), state("update wallets set balance = 25 where user_id = 'b-032i'"),
          state("update wallets set balance = 70 where user_id = 'b-032i'")), ("ok", "IXW06", "ok"))
    cur.execute("rollback")
    # 033 ─ financial integrity hardening
    cur.execute("begin")
    fresh_wallet("b-033", 100)
    fresh_wallet("b-033x", 100)
    tx_ins = ("insert into wallet_transactions (id, user_id, transaction_type, direction, amount, status, currency, parent_transaction_id) "
              "values (%s, %s, %s, %s, %s, 'completed', %s, %s)")
    D1, D2, CR = "00000000-0000-0000-0000-0000000033d1", "00000000-0000-0000-0000-0000000033d2", "00000000-0000-0000-0000-0000000033c1"
    r.ok("033: currency codes must be 3 upper-case letters on the ledger, wallets, usage and wallet_accounts; INR and USD pass",
         (state(tx_ins, (D1, "b-033", "usage_charge", "debit", 10, "INR", None)), state(tx_ins, ("00000000-0000-0000-0000-0000000033e1", "b-033", "top_up", "credit", 1, "inr", None)),
          state("update wallets set currency = 'rupees' where user_id = 'b-033'"),
          state("insert into usage_records (user_id, currency) values ('b-033', 'XX')"),
          state("insert into usage_records (user_id, currency) values ('b-033', 'USD')")), ("ok", "23514", "23514", "23514", "ok"))
    r.ok("033: a payment order needs an existing customer profile (23503)",
         (state("insert into payment_orders (id, user_id, amount) values ('ORD033aaaa', 'nobody-033', 10)"),
          state("insert into payment_orders (id, user_id, amount) values ('ORD033bbbb', 'b-033', 10)")), ("23503", "ok"))
    r.ok("033: refunds linked to a debit: 4 then 6 (= 10) accepted, any more refused (IXL05); the application's order "
         "(raise refunded_amount, then insert the refund) works",
         (state(f"update wallet_transactions set refunded_amount = 4, updated_at = 'x' where id = '{D1}'"),
          state(tx_ins, (CR, "b-033", "refund", "credit", 4, "INR", D1)),
          state(tx_ins, ("00000000-0000-0000-0000-0000000033c2", "b-033", "refund", "credit", 7, "INR", D1)),
          state(tx_ins, ("00000000-0000-0000-0000-0000000033c3", "b-033", "refund", "credit", 6, "INR", D1)),
          state(tx_ins, ("00000000-0000-0000-0000-0000000033c4", "b-033", "refund", "credit", 0.01, "INR", D1))),
         ("ok", "ok", "IXL05", "ok", "IXL05"))
    cur.execute(tx_ins, (D2, "b-033x", "usage_charge", "debit", 10, "INR", None))
    r.ok("033: a refund against another user's debit, a debit as the child, or a credit as the parent is refused (IXL05); "
         "a refund without a parent (credit endpoint) is unaffected",
         (state(tx_ins, ("00000000-0000-0000-0000-0000000033c5", "b-033", "refund", "credit", 1, "INR", D2)),
          state(tx_ins, ("00000000-0000-0000-0000-0000000033c6", "b-033x", "usage_charge", "debit", 1, "INR", D2)),
          state(tx_ins, ("00000000-0000-0000-0000-0000000033c7", "b-033", "refund", "credit", 1, "INR", CR)),
          state(tx_ins, ("00000000-0000-0000-0000-0000000033c8", "b-033", "refund", "credit", 1, "INR", None))),
         ("IXL05", "IXL05", "IXL05", "ok"))
    cur.execute("rollback")
    cur.execute("begin")
    fresh_wallet("b-033c", 100)
    cur.execute(tx_ins, ("00000000-0000-0000-0000-0000000033f1", "b-033c", "usage_charge", "debit", 10, "INR", None))
    cur.execute("commit")
    refund6 = ("insert into wallet_transactions (user_id, transaction_type, direction, amount, status, parent_transaction_id) "
               "values ('b-033c', 'refund', 'credit', 6, 'completed', '00000000-0000-0000-0000-0000000033f1')")
    got = run_all([lambda k: committed(refund6) for _ in range(2)])
    r.ok("033: two concurrent refunds of 6 against one debit of 10: one accepted, one refused (IXL05)", got, ["IXL05", "ok"])
    r.ok("033: service_role can no longer DELETE or TRUNCATE balances, wallet accounts or usage; it still reads and writes them",
         (as_role(cur, "service_role", "delete from wallets where false"), as_role(cur, "service_role", "truncate usage_records"),
          as_role(cur, "service_role", "delete from wallet_accounts where false"),
          as_role(cur, "service_role", "update wallets set balance = balance where false"),
          as_role(cur, "service_role", "select count(*) from usage_records")),
         ("InsufficientPrivilege", "InsufficientPrivilege", "InsufficientPrivilege", "allowed", "allowed"))
    cur.execute("begin")
    cur.execute("insert into orders (id, user_id, item_name, updated_at) values ('00000000-0000-0000-0000-0000000033a1', 'b-033c', 'x', '2000-01-01')")
    cur.execute("update orders set item_name = 'y' where id = '00000000-0000-0000-0000-0000000033a1'")
    r.ok("033: set_updated_at and bump_admin_session_version have a fixed search_path and still stamp updated_at",
         (one(cur, "select count(*) from pg_proc where proname in ('set_updated_at', 'bump_admin_session_version') "
                   "and pronamespace = 'public'::regnamespace and proconfig::text like '%search_path%'"),
          one(cur, "select updated_at > '2001-01-01' from orders where id = '00000000-0000-0000-0000-0000000033a1'")), (2, True))
    cur.execute("rollback")
    # 034 ─ API key hash format
    cur.execute("begin")
    cur.execute("insert into profiles (user_id, full_name, email) values ('b-034', 'B', 'b-034@example.invalid')")
    key_ins = "insert into api_keys (user_id, name, key_prefix, secret_hash) values ('b-034', 'k', 'ixk_test', %s)"
    r.ok("034: a 64-character hex digest (lower or upper case) is stored; a plaintext key, a short hash or a non-hex "
         "value is refused (23514)",
         (state(key_ins, ("a1" * 32,)), state(key_ins, ("B2" * 32,)), state(key_ins, ("ixk_live_" + "x" * 40,)),
          state(key_ins, ("a" * 63,)), state(key_ins, ("g" * 64,)), state(key_ins, ("a" * 64 + " ",))),
         ("ok", "ok", "23514", "23514", "23514", "23514"))
    cur.execute("rollback")
    # 036 ─ failed / reversed refund records do not count against a debit's refundable amount
    cur.execute("begin")
    fresh_wallet("b-036", 100)
    fresh_wallet("b-036x", 100)
    st_ins = ("insert into wallet_transactions (user_id, transaction_type, direction, amount, status, currency, parent_transaction_id) "
              "values (%s, %s, 'credit', %s, %s, 'INR', %s)")
    cur.execute("insert into wallet_transactions (id, user_id, transaction_type, direction, amount, status, currency) "
                "values ('00000000-0000-0000-0000-0000000036d1', 'b-036', 'usage_charge', 'debit', 10, 'completed', 'INR')")
    D = "00000000-0000-0000-0000-0000000036d1"
    r.ok("036: a failed refund record over the debit (11 of 10) is stored; failed 6 and reversed 6 use up nothing, so "
         "refunds of 4 then 6 (= 10) are accepted and any more is refused (IXL05), also as pending",
         (state(st_ins, ("b-036", "refund", 11, "failed", D)), state(st_ins, ("b-036", "refund", 6, "failed", D)),
          state(st_ins, ("b-036", "refund", 6, "reversed", D)), state(st_ins, ("b-036", "refund", 4, "completed", D)),
          state(st_ins, ("b-036", "refund", 6, "pending", D)), state(st_ins, ("b-036", "refund", 0.01, "completed", D)),
          state(st_ins, ("b-036", "refund", 0.01, "pending", D))),
         ("ok", "ok", "ok", "ok", "ok", "IXL05", "IXL05"))
    r.ok("036: even a failed record must be the same customer's credit against a debit (IXL05)",
         state(st_ins, ("b-036x", "refund", 1, "failed", D)), "IXL05")
    cur.execute("rollback")
    # 035 ─ reservation expiry schedule: this local cluster has no pg_cron, so the file is a no-op with a NOTICE
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import migrate  # noqa: E402  (markers only)
    r.ok("035 without pg_cron: applied as a no-op (no cron schema, no extension) and its marker reads applied",
         (one(cur, "select to_regnamespace('cron') is null and not exists (select 1 from pg_extension where extname = 'pg_cron')"),
          one(cur, migrate.PENDING["035_wallet_reservation_expiry_schedule.sql"][0])), (True, True))
    r.ok("022 and 023 still read applied after 024-035 (no new *_not_nan / idx_*_fk names)",
         (one(cur, migrate.PENDING["022_fk_indexes_and_numeric_nan_guards.sql"][0]),
          one(cur, migrate.PENDING["023_inference_billing_detail_and_wallet_integrity.sql"][0])), (True, True))
    conn.close()

def wallet_reservations_037(srv, r):
    """Test canonical 025-036 + Phase 2 037 on an isolated temporary Postgres database."""
    import threading
    db = DB_PREFIX + "res037"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1i. Migration 037: reservations, precision, guards, concurrency & persistent sub-paisa")
    for m in APPLIED + PROPOSED:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)

    # Setup isolated test users & funded wallets
    cur.execute("""
      INSERT INTO public.profiles (user_id, email, full_name) VALUES
        ('u-res-a', 'resa@example.test', 'Res A'),
        ('u-res-b', 'resb@example.test', 'Res B');
      INSERT INTO public.wallets (user_id, balance, currency, updated_at) VALUES
        ('u-res-a', 10.00, 'INR', '2026-12-15T00:00:00Z'),
        ('u-res-b', 1.00, 'INR', '2026-12-15T00:00:00Z');
    """)

    # 1. Whole-paise & parameter validation on wallet_reserve / wallet_settle
    r.ok("032: sub-paisa reserve rejected (22023)",
         as_role(cur, "service_role", "SELECT * FROM public.wallet_reserve('u-res-a', 'ref-sub', 0.001)"),
         "InvalidParameterValue")
    r.ok("032: zero reserve rejected (22023)",
         as_role(cur, "service_role", "SELECT * FROM public.wallet_reserve('u-res-a', 'ref-zero', 0)"),
         "InvalidParameterValue")

    # 2. Direct mutation by service_role/anon/authenticated blocked (RLS + grants)
    r.ok("031: service_role cannot INSERT into wallet_reservations directly",
         as_role(cur, "service_role",
                 "INSERT INTO public.wallet_reservations (user_id, reference, kind, amount, expires_at) "
                 "VALUES ('u-res-a', 'hack', 'llm_inference', 1.00, now() + interval '5 min')"),
         "InsufficientPrivilege")
    r.ok("036: service_role cannot UPDATE wallet_subpaisa_balances directly",
         as_role(cur, "service_role", "INSERT INTO public.wallet_subpaisa_balances (user_id, pending_inr) VALUES ('u-res-a', 0.005)"),
         "InsufficientPrivilege")
    r.ok("031: anon cannot execute wallet_reserve",
         as_role(cur, "anon", "SELECT * FROM public.wallet_reserve('u-res-a', 'ref-anon', 1.00)"),
         "InsufficientPrivilege")

    # 3. Zero-cost settlement releases hold cleanly
    cur.execute("SELECT reservation_id, available_after, created FROM public.wallet_reserve('u-res-a', 'ref-zero-settle', 2.50)")
    res_z, avail_z, created_z = cur.fetchone()
    r.ok("032: reserved 2.50 leaves 7.50 available", (float(avail_z), created_z), (7.50, True))
    cur.execute("SELECT * FROM public.wallet_reserve('u-res-a', 'ref-zero-settle', 2.50)")
    replay_z = cur.fetchone()
    r.ok("032: duplicate wallet_reserve returns existing reservation (created=false)", (replay_z[0], replay_z[5]), (res_z, False))
    r.ok("032: mismatched replay terms rejected (IXW05)",
         as_pgcode(cur, "service_role", "SELECT * FROM public.wallet_reserve('u-res-a', 'ref-zero-settle', 3.00)"),
         "IXW05")

    cur.execute("SELECT status, settled_amount, released_amount, transaction_id FROM public.wallet_settle('u-res-a', %s, 0.00, 'zero tokens')", (res_z,))
    r.ok("032: zero-cost wallet_settle releases hold cleanly", cur.fetchone(), ("released", None, 2.50, None))
    r.ok("032: zero-cost release restores available balance to 10.00",
         float(one(cur, "SELECT public.wallet_available_balance('u-res-a')")), 10.00)

    # 4. Concurrent reservations race: balance=10.00, 4 threads each try to reserve 4.00 -> exactly 2 succeed
    res_ids, res_errs = [], []
    rlock = threading.Lock()

    def try_reserve(idx):
        c = psycopg2.connect(srv.url(db).replace("postgresql+psycopg2://", "postgresql://"), options="-c role=service_role")
        c.autocommit = True
        try:
            k = c.cursor()
            k.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-a', %s, 4.00)", (f"conc-{idx}",))
            with rlock:
                res_ids.append(k.fetchone()[0])
        except psycopg2.Error as e:
            with rlock:
                res_errs.append(e.pgcode or type(e).__name__)
        finally:
            c.close()

    threads = [threading.Thread(target=try_reserve, args=(i,)) for i in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    r.ok("032: 4 concurrent 4.00 reserves against 10.00 allow exactly 2 and reject 2 with IXW01",
         (len(res_ids), sorted(res_errs)), (2, ["IXW01", "IXW01"]))
    r.ok("032: available balance after two 4.00 holds is 2.00",
         float(one(cur, "SELECT public.wallet_available_balance('u-res-a')")), 2.00)

    # 5. Deferred trigger wallets_protect_holds blocks direct balance drop below active holds (IXW06)
    try:
        cur.execute("BEGIN")
        cur.execute("UPDATE public.wallets SET balance = 5.00 WHERE user_id = 'u-res-a'")
        cur.execute("COMMIT")
        r.ok("031: wallets_protect_holds blocks balance < 8.00 held", "committed", "IXW06")
    except psycopg2.Error as e:
        cur.execute("ROLLBACK")
        r.ok("031: wallets_protect_holds blocks balance < 8.00 held", e.pgcode, "IXW06")

    # 6. Settlement cannot consume funds held for the OTHER active reservation (IXW01)
    # Balance=10.00, hold1=4.00, hold2=4.00 (other_holds=4.00). Settling hold1 for 7.00 leaves 3.00 < 4.00 -> IXW01!
    try:
        cur.execute("SELECT * FROM public.wallet_settle('u-res-a', %s, 7.00, 'exceeds unheld')", (res_ids[0],))
        r.ok("032: settle cannot consume funds held for other requests", "allowed", "IXW01")
    except psycopg2.Error as e:
        r.ok("032: settle cannot consume funds held for other requests", e.pgcode, "IXW01")

    # Clean up the two concurrent reservations (settle one for 1.50, release the other)
    cur.execute("SELECT status, settled_amount, released_amount, transaction_id, balance_after "
                "FROM public.wallet_settle('u-res-a', %s, 1.50, 'LLM inference · groq')", (res_ids[0],))
    st_row = cur.fetchone()
    r.ok("036: wallet_settle settles 1.50, releases 2.50, leaves 8.50 balance",
         (st_row[0], float(st_row[1]), float(st_row[2]), float(st_row[4])), ("settled", 1.50, 2.50, 8.50))
    cur.execute("SELECT transaction_type, source, transaction_reference FROM public.wallet_transactions WHERE id = %s", (st_row[3],))
    r.ok("036: wallet_settle records usage_charge, source='llm_inference', and reservation ref",
         cur.fetchone(), ("usage_charge", "llm_inference", f"reservation:{res_ids[0]}:settle"))

    # inference_requests linkage & trigger rules (033)
    cur.execute("""
      INSERT INTO public.inference_requests (user_id, model_name, provider_name, status, cost, reservation_id, wallet_transaction_id, client_request_id)
      VALUES ('u-res-a', 'groq/openai/gpt-oss-20b', 'groq', 'success', 1.50, %s, %s, 'cid-link-1')
      RETURNING id;
    """, (res_ids[0], st_row[3]))
    inf_id = cur.fetchone()[0]
    r.ok("033: inference_requests row links reservation_id and wallet_transaction_id", inf_id is not None, True)
    r.ok("033: inference_requests_billing_links blocks reassigning wallet_transaction_id (IXR04)",
         as_pgcode(cur, "service_role", f"UPDATE public.inference_requests SET wallet_transaction_id = NULL WHERE id = '{inf_id}'"),
         "IXR04")

    # Release the second concurrent reservation + test idempotent release
    cur.execute("SELECT status, released_amount FROM public.wallet_release('u-res-a', %s, 'cancelled')", (res_ids[1],))
    r.ok("032: wallet_release releases held 4.00", cur.fetchone(), ("released", 4.00))
    cur.execute("SELECT status, released_amount FROM public.wallet_release('u-res-a', %s, 'retry')", (res_ids[1],))
    r.ok("032: duplicate wallet_release is idempotent", cur.fetchone(), ("released", 4.00))

    # 7. Expired reservation handling (verify guard first, then backdate in isolated test DB)
    cur.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-a', 'ref-exp', 2.00)")
    exp_id = cur.fetchone()[0]
    r.ok("031: wallet_reservations_guard blocks changing expires_at directly (IXL01)",
         as_pgcode(cur, "postgres", f"UPDATE public.wallet_reservations SET expires_at = created_at + interval '1 second' WHERE id = '{exp_id}'"),
         "IXL01")
    cur.execute("ALTER TABLE public.wallet_reservations DISABLE TRIGGER wallet_reservations_guard")
    cur.execute(
        "UPDATE public.wallet_reservations SET created_at = now() - interval '10 minutes', expires_at = now() - interval '5 minutes' WHERE id = %s",
        (exp_id,),
    )
    cur.execute("ALTER TABLE public.wallet_reservations ENABLE TRIGGER wallet_reservations_guard")
    r.ok("032: wallet_expire_reservations expires stale held reservation",
         one(cur, "SELECT public.wallet_expire_reservations(50)"), 1)
    try:
        cur.execute("SELECT * FROM public.wallet_settle('u-res-a', %s, 0.50, 'late')", (exp_id,))
        r.ok("032: settling an expired reservation fails with IXW04", "allowed", "IXW04")
    except psycopg2.Error as e:
        r.ok("032: settling an expired reservation fails with IXW04", e.pgcode, "IXW04")
    r.ok("032: expired hold freed available balance back to 8.50",
         float(one(cur, "SELECT public.wallet_available_balance('u-res-a')")), 8.50)

    # 8. Persistent sub-paisa accounting (036): 0.004 + 0.004 + 0.004 = 0.012 -> settles 0.01, retains 0.002
    sub_res = []
    for i in range(3):
        cur.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-b', %s, 0.01)", (f"sub-{i}",))
        sub_res.append(cur.fetchone()[0])

    cur.execute("SELECT status, settled_amount, released_amount, pending_after, transaction_id, idempotent_replay "
                "FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-sub-1', 0.00400000, 'LLM · sub 1')", (sub_res[0],))
    s1 = cur.fetchone()
    r.ok("036: sub-paisa #1 (0.004) releases hold & persists 0.004 pending",
         (s1[0], float(s1[1]), float(s1[2]), float(s1[3]), s1[4], s1[5]),
         ("released", 0.00, 0.01, 0.004, None, False))

    cur.execute("SELECT status, settled_amount, pending_after, transaction_id, idempotent_replay "
                "FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-sub-2', 0.00400000, 'LLM · sub 2')", (sub_res[1],))
    s2 = cur.fetchone()
    r.ok("036: sub-paisa #2 (0.004) releases hold & persists 0.008 pending",
         (s2[0], float(s2[1]), float(s2[2]), s2[3], s2[4]),
         ("released", 0.00, 0.008, None, False))

    cur.execute("SELECT status, settled_amount, released_amount, pending_after, transaction_id, balance_after, idempotent_replay "
                "FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-sub-3', 0.00400000, 'LLM · sub 3')", (sub_res[2],))
    s3 = cur.fetchone()
    r.ok("036: sub-paisa #3 (0.004 -> 0.012) settles 0.01, retains 0.002, balance=0.99",
         (s3[0], float(s3[1]), float(s3[2]), float(s3[3]), s3[4] is not None, float(s3[5]), s3[6]),
         ("settled", 0.01, 0.00, 0.002, True, 0.99, False))

    # Idempotent replay (e.g. retry after commit / restart) returns exact prior result without accumulating again
    cur.execute("SELECT status, settled_amount, pending_after, transaction_id, balance_after, idempotent_replay "
                "FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-sub-3', 0.00400000, 'LLM · sub 3')", (sub_res[2],))
    s3_dup = cur.fetchone()
    r.ok("036: retry after commit returns idempotent_replay=true with unchanged pending/balance",
         (s3_dup[0], float(s3_dup[1]), float(s3_dup[2]), s3_dup[3], float(s3_dup[4]), s3_dup[5]),
         ("settled", 0.01, 0.002, s3[4], 0.99, True))

    # Mismatched request_key terms rejected (IXW05)
    try:
        cur.execute("SELECT * FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-sub-3', 0.00500000, 'tamper')", (sub_res[2],))
        r.ok("036: mismatched cost replay rejected with IXW05", "allowed", "IXW05")
    except psycopg2.Error as e:
        r.ok("036: mismatched cost replay rejected with IXW05", e.pgcode, "IXW05")

    # Append-only guard on wallet_subpaisa_entries
    r.ok("036: wallet_subpaisa_entries rejects DELETE (IXL01)",
         as_pgcode(cur, "postgres", "DELETE FROM public.wallet_subpaisa_entries WHERE user_id = 'u-res-b'"),
         "IXL01")

    # Pending overflow behavior: reserve 0.01 while pending=0.002, actual=0.025 -> total=0.027 -> settles 0.02 (> 0.01 reserve) cleanly if unheld balance exists,
    # and rejects cleanly with IXW01 (rolling back pending_inr!) when remaining balance is held by another reservation!
    cur.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-b', 'sub-over-ok', 0.01)")
    over_ok = cur.fetchone()[0]
    cur.execute("SELECT settled_amount, pending_after, balance_after FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-over-ok', 0.02500000, 'over-ok')", (over_ok,))
    ok_res = cur.fetchone()
    r.ok("036: accumulated > reserve settles full 0.02 when unheld funds cover it",
         (float(ok_res[0]), float(ok_res[1]), float(ok_res[2])), (0.02, 0.007, 0.97))

    # Now hold almost all remaining balance (0.96 held on hold_big), leaving 0.01 held on over_fail (available 0.00). Settling over_fail for 0.02 must raise IXW01 and leave pending_inr=0.007 untouched!
    cur.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-b', 'hold-big', 0.96)")
    cur.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-b', 'sub-over-fail', 0.01)")
    over_fail = cur.fetchone()[0]
    try:
        cur.execute("SELECT * FROM public.wallet_settle_llm_usage('u-res-b', %s, 'req-over-fail', 0.02000000, 'over-fail')", (over_fail,))
        r.ok("036: overflow beyond unheld balance raises IXW01 and preserves other holds", "allowed", "IXW01")
    except psycopg2.Error as e:
        r.ok("036: overflow beyond unheld balance raises IXW01 and preserves other holds", e.pgcode, "IXW01")
    r.ok("036: rolled-back settlement leaves pending_inr unchanged at 0.007",
         float(one(cur, "SELECT pending_inr FROM public.wallet_subpaisa_balances WHERE user_id = 'u-res-b'")), 0.007)

    # Concurrent sub-paisa accumulation across 4 connections (5 requests x 0.004 each = 0.08 -> 0.08 + 0.007 = 0.087)
    cur.execute("UPDATE public.wallets SET balance = 5.00 WHERE user_id = 'u-res-b'")
    conc_res_ids = []
    for t_i in range(4):
        for j in range(5):
            cur.execute("SELECT reservation_id FROM public.wallet_reserve('u-res-b', %s, 0.01)", (f"csub-{t_i}-{j}",))
            conc_res_ids.append((f"csub-{t_i}-{j}", cur.fetchone()[0]))

    conc_errors = []

    def settle_worker(slice_items):
        c = psycopg2.connect(srv.url(db).replace("postgresql+psycopg2://", "postgresql://"), options="-c role=service_role")
        c.autocommit = True
        try:
            k = c.cursor()
            for rkey, rid in slice_items:
                k.execute("SELECT * FROM public.wallet_settle_llm_usage('u-res-b', %s, %s, 0.00400000, 'conc')", (rid, rkey))
        except psycopg2.Error as e:
            with rlock:
                conc_errors.append(e.pgcode or type(e).__name__)
        finally:
            c.close()

    cthreads = [threading.Thread(target=settle_worker, args=(conc_res_ids[i * 5:(i + 1) * 5],)) for i in range(4)]
    for t in cthreads:
        t.start()
    for t in cthreads:
        t.join()
    r.ok("036: 4 concurrent workers x 5 sub-paisa settlements hit zero errors", conc_errors, [])
    # Prior balance was 5.00; 20 * 0.004 = 0.080 + 0.007 prior pending = 0.087 -> settled 0.08 -> balance=4.92, pending=0.007
    r.ok("036: concurrent settlement produces exact balance 4.92 and pending 0.007",
         (float(one(cur, "SELECT balance FROM public.wallets WHERE user_id = 'u-res-b'")),
          float(one(cur, "SELECT pending_inr FROM public.wallet_subpaisa_balances WHERE user_id = 'u-res-b'"))),
         (4.92, 0.007))

    # 9. Verify 037 rollback SQL cleanly drops draft objects and 025 restores previous wallet_settle()
    cur.execute(rollback_sql("037_llm_reservation_source_and_subpaisa_carry.sql", "-- ── D. Rollback"))
    rc_025, err_025 = srv.psql_file(db, MIGRATIONS / "025_wallet_reservations.sql")
    r.ok("037: rollback removes draft tables/function and 025 restores wallet_settle",
         (rc_025, err_025 if rc_025 else "",
          one(cur, "SELECT to_regclass('public.wallet_subpaisa_balances') IS NULL "
                   "AND to_regclass('public.wallet_subpaisa_entries') IS NULL "
                   "AND to_regprocedure('public.wallet_settle_llm_usage(text,uuid,text,numeric,text)') IS NULL")),
         (0, "", True))

    conn.close()



# ── 2. migration 014 on a production-shaped table ────────────────────────────────────────────────────────────────────


def spend_limit_042(srv, r):
    """Migration 046: a hold may not take a customer past user_access_policies.monthly_spend_limit."""
    import threading
    db = DB_PREFIX + "limit042"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1j. Migration 046: monthly spending limit on wallet holds")
    for m in APPLIED + PROPOSED + ["046_enforce_monthly_spend_limit.sql"]:  # 046 twice: safe to re-run
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    cur.execute("""
      INSERT INTO public.profiles (user_id, email, full_name) VALUES
        ('u-lim', 'lim@example.test', 'L'), ('u-free', 'free@example.test', 'F'), ('u-conc', 'conc@example.test', 'C');
      INSERT INTO public.wallets (user_id, balance, currency, updated_at) VALUES
        ('u-lim', 1000, 'INR', 'x'), ('u-free', 1000, 'INR', 'x'), ('u-conc', 1000, 'INR', 'x');
      INSERT INTO public.user_access_policies (user_id, monthly_spend_limit) VALUES ('u-lim', 100), ('u-free', NULL), ('u-conc', 50);
      INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, status, created_at) VALUES
        ('u-lim', 'usage_charge', 'debit', 500, 'completed', date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 second'),
        ('u-lim', 'usage_charge', 'debit', 30, 'completed', now()),
        ('u-lim', 'usage_charge', 'debit', 40, 'failed', now()),
        ('u-lim', 'top_up', 'credit', 900, 'completed', now());
    """)
    remaining = lambda user: one(cur, f"select wallet_spend_limit_remaining('{user}')::text")

    def reserve(user, ref, amount, kind="llm_inference", c=cur):
        try:
            c.execute("select reservation_id::text from wallet_reserve(%s, %s, %s, %s)", (user, ref, amount, kind))
            return c.fetchone()[0]
        except psycopg2.Error as e:
            return e.pgcode

    r.ok("046: only this month's completed debits count", remaining("u-lim"), "70.00")
    held = reserve("u-lim", "a", 60)
    r.ok("046: a hold inside the limit is accepted and counts", (len(held), remaining("u-lim")), (36, "10.00"))
    r.ok("046: a hold past the limit is refused (IXW07) for LLM and GPU although the wallet has money",
         (reserve("u-lim", "b", "10.01"), reserve("u-lim", "g", "10.01", "gpu_runtime")), ("IXW07", "IXW07"))
    r.ok("046: repeating an accepted request returns the same hold", reserve("u-lim", "a", 60), held)
    cur.execute("select status from wallet_settle('u-lim', %s, 20)", (held,))
    r.ok("046: settling for less frees the rest", remaining("u-lim"), "50.00")
    r.ok("046: spending exactly up to the limit is allowed", len(reserve("u-lim", "c", 50)), 36)
    r.ok("046: no limit means no refusal", (remaining("u-free"), len(reserve("u-free", "a", 900))), (None, 36))
    r.ok("046: a wallet without enough money still gets the balance refusal (IXW01)", reserve("u-free", "b", 900), "IXW01")

    got, start = [], threading.Barrier(8)

    def worker(i):
        with srv.connect(db) as c, c.cursor() as k:
            start.wait()
            got.append(reserve("u-conc", f"c-{i}", 10, c=k))

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    r.ok("046: 8 concurrent holds of 10 against a limit of 50: exactly 5 accepted", (got.count("IXW07"), len(got)), (3, 8))

    rc, err = srv.psql_file(db, MIGRATIONS / "038_gpu_prepaid_billing_and_coupons.sql")
    assert rc == 0, err
    r.ok("046: the limit survives a later 038, which replaces wallet_reserve()", reserve("u-conc", "late", 10, "gpu_runtime"), "IXW07")
    r.ok("046: browser roles cannot read a customer's remaining limit; service_role can",
         (as_role(cur, "anon", "select wallet_spend_limit_remaining('u-lim')"),
          as_role(cur, "authenticated", "select wallet_spend_limit_remaining('u-lim')"),
          as_role(cur, "service_role", "select wallet_spend_limit_remaining('u-lim')")),
         ("InsufficientPrivilege", "InsufficientPrivilege", "allowed"))

    # ── Refunds, released/expired holds, policies, limits, wallets (2026-12-21, Anjana's decisions) ──
    month_start = "date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'"
    cur.execute(f"""
      INSERT INTO public.organizations (id, name) VALUES
        ('00000000-0000-4000-8000-0000000000a1', 'Org A'), ('00000000-0000-4000-8000-0000000000b2', 'Org B');
      INSERT INTO public.profiles (user_id, email, full_name) VALUES
        ('u-ref', 'ref@example.test', 'R'), ('u-rel', 'rel@example.test', 'R'), ('u-exp', 'exp@example.test', 'E'),
        ('u-multi', 'multi@example.test', 'M'), ('u-zero', 'zero@example.test', 'Z'), ('u-neg', 'neg@example.test', 'N'),
        ('u-nowallet', 'nowallet@example.test', 'W'), ('u-nopol', 'nopol@example.test', 'P');
      INSERT INTO public.wallets (user_id, balance, currency, updated_at) VALUES
        ('u-ref', 1000, 'INR', 'x'), ('u-rel', 1000, 'INR', 'x'), ('u-exp', 1000, 'INR', 'x'), ('u-multi', 1000, 'INR', 'x'),
        ('u-zero', 1000, 'INR', 'x'), ('u-neg', 1000, 'INR', 'x'), ('u-nopol', 1000, 'INR', 'x');
      INSERT INTO public.user_access_policies (user_id, organization_id, monthly_spend_limit) VALUES
        ('u-ref', NULL, 100), ('u-rel', NULL, 50), ('u-exp', NULL, 50), ('u-zero', NULL, 0), ('u-neg', NULL, -5),
        ('u-nowallet', NULL, 100),
        ('u-multi', '00000000-0000-4000-8000-0000000000a1', 300), ('u-multi', NULL, 120),
        ('u-multi', '00000000-0000-4000-8000-0000000000b2', NULL);
      INSERT INTO public.wallet_transactions (id, user_id, transaction_type, direction, amount, status, created_at) VALUES
        ('00000000-0000-4000-8000-00000000d001', 'u-ref', 'usage_charge', 'debit', 80, 'completed', now()),
        ('00000000-0000-4000-8000-00000000d002', 'u-ref', 'usage_charge', 'debit', 200, 'completed', {month_start} - interval '1 day');
    """)
    r.ok("046: net spend before any refund (80 this month; last month's 200 ignored)", remaining("u-ref"), "20.00")
    cur.execute(f"""
      INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, status, parent_transaction_id) VALUES
        ('u-ref', 'refund', 'credit', 30, 'completed', '00000000-0000-4000-8000-00000000d001'),
        ('u-ref', 'refund', 'credit', 20, 'failed', '00000000-0000-4000-8000-00000000d001'),
        ('u-ref', 'refund', 'credit', 50, 'completed', '00000000-0000-4000-8000-00000000d002');
      INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, status) VALUES
        ('u-ref', 'refund', 'credit', 40, 'completed'), ('u-ref', 'top_up', 'credit', 500, 'completed'),
        ('u-ref', 'adjustment', 'credit', 25, 'completed');
    """)
    r.ok("046: a completed linked refund restores the limit; failed, unlinked, top-up, adjustment credits and refunds "
         "of last month's debits do not", remaining("u-ref"), "50.00")
    r.ok("046: after the refund the restored amount can be held, and not a paisa more",
         (len(reserve("u-ref", "r1", 50)), reserve("u-ref", "r2", "0.01")), (36, "IXW07"))
    cur.execute("""INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, status, parent_transaction_id)
                   VALUES ('u-ref', 'refund', 'credit', 50, 'completed', '00000000-0000-4000-8000-00000000d001')""")
    r.ok("046: a fully refunded debit counts 0 (refunds never push net spend below 0)", remaining("u-ref"), "50.00")

    rel = reserve("u-rel", "h", 50)
    r.ok("046: an active hold counts before settlement", (remaining("u-rel"), reserve("u-rel", "h2", 1)), ("0.00", "IXW07"))
    cur.execute("select status from wallet_release('u-rel', %s)", (rel,))
    r.ok("046: a released hold no longer counts", (remaining("u-rel"), len(reserve("u-rel", "h3", 50))), ("50.00", 36))

    exp = reserve("u-exp", "e", 50)
    cur.execute("BEGIN; SET LOCAL session_replication_role = replica; "
                "UPDATE public.wallet_reservations SET created_at = now() - interval '2 minutes', "
                "expires_at = now() - interval '1 minute' WHERE id = %s; COMMIT", (exp,))
    r.ok("046: a hold past its expiry no longer counts, even before the sweeper marks it", remaining("u-exp"), "50.00")
    cur.execute("select public.wallet_expire_reservations(100)")
    r.ok("046: an expired hold does not count and the limit can be used again",
         (one(cur, f"select status from wallet_reservations where id = '{exp}'"), len(reserve("u-exp", "e2", 50))), ("expired", 36))

    r.ok("046: several policy rows: the lowest set limit applies (NULL rows ignored)", remaining("u-multi"), "120.00")
    r.ok("046: limit 0 refuses every hold", (remaining("u-zero"), reserve("u-zero", "z", "0.01")), ("0.00", "IXW07"))
    r.ok("046: a negative limit refuses every hold", (remaining("u-neg"), reserve("u-neg", "n", "0.01")), ("-5.00", "IXW07"))
    r.ok("046: a limit without a wallet: wallet_reserve refuses first (IXW01), nothing is held",
         (remaining("u-nowallet"), reserve("u-nowallet", "w", 1), one(cur, "select count(*) from wallet_reservations where user_id = 'u-nowallet'")),
         ("100.00", "IXW01", 0))
    r.ok("046: no policy row at all means no limit", (remaining("u-nopol"), len(reserve("u-nopol", "p", 900, "gpu_runtime"))), (None, 36))

    # Rollback: removes only 046's objects; no wallet, hold or ledger row changes; re-applying restores the check.
    counts = "select (select count(*) from wallet_reservations), (select count(*) from wallet_transactions), (select sum(balance) from wallets)"
    cur.execute(counts)
    before = cur.fetchone()
    cur.execute(rollback_sql("046_enforce_monthly_spend_limit.sql", "-- Rollback"))
    cur.execute(counts)
    after = cur.fetchone()
    r.ok("046 rollback: trigger and both functions gone, every row unchanged",
         (one(cur, "select count(*) from pg_trigger where tgname = 'wallet_reservations_spend_limit'"),
          one(cur, "select to_regprocedure('public.wallet_spend_limit_remaining(text)') is null "
                   "and to_regprocedure('public.wallet_reservations_spend_limit()') is null"), after == before),
         (0, True, True))
    r.ok("046 rollback: holds above the limit are accepted again", len(reserve("u-zero", "after-rollback", 1)), 36)
    rc, err = srv.psql_file(db, MIGRATIONS / "046_enforce_monthly_spend_limit.sql")
    r.ok("046 re-applied after its rollback: the limit is enforced again", (rc, reserve("u-zero", "again", 1)), (0, "IXW07"))
    conn.close()
    srv.drop_db(db)


def catalogue_042_043(srv, r):
    """042 (provider operational status) and 043 (GPU catalogue) on data that exists before they are applied."""
    db = DB_PREFIX + "cat043"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1k. Migrations 042-043: provider status, owner and the customer catalogue on existing data")
    chain = APPLIED + PROPOSED
    for m in chain[:chain.index("043_gpu_catalogue_listing_source.sql")]:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)

    ok_p, unap_p, pend_p = ("00000000-0000-4000-8000-0000000000c1", "00000000-0000-4000-8000-0000000000c2",
                            "00000000-0000-4000-8000-0000000000c3")
    cur.execute(f"""
      INSERT INTO public.profiles (user_id, email, full_name) VALUES ('u-cat', 'cat@example.test', 'C');
      INSERT INTO public.gpu_providers (id, name, slug, status, operational_status, onboarding_status) VALUES
        ('{ok_p}', 'Approved Co', 'approved-co', 'active', 'active', 'approved'),
        ('{unap_p}', 'Review Co', 'review-co', 'active', 'active', 'under_review'),
        ('{pend_p}', 'Pending Co', 'pending-co', 'pending', 'pending', 'approved');
      -- 11 provider-less listings, as on dev, plus two platform listings hosted by a provider.
      INSERT INTO public.gpu_listings (id, provider_id, name, gpu_model, quantity, hourly_price, status)
        SELECT ('00000000-0000-4000-8000-0000000001' || lpad(g::text, 2, '0'))::uuid, NULL, 'GPU ' || g, 'M' || g, 1, 10 + g, 'available'
          FROM generate_series(1, 11) g;
      INSERT INTO public.gpu_listings (id, provider_id, name, gpu_model, quantity, hourly_price, status) VALUES
        ('00000000-0000-4000-8000-000000000201', '{ok_p}', 'Hosted OK', 'H1', 2, 50, 'available'),
        ('00000000-0000-4000-8000-000000000202', '{unap_p}', 'Hosted unapproved', 'H2', 2, 50, 'available');
      INSERT INTO public.saved_gpu_listings (user_id, listing_id) VALUES
        ('u-cat', '00000000-0000-4000-8000-000000000101'), ('u-cat', '00000000-0000-4000-8000-000000000201');
      INSERT INTO public.deployments (user_id, name, model_name, gpu_model, listing_id) VALUES
        ('u-cat', 'd1', 'm', 'M1', '00000000-0000-4000-8000-000000000101'),
        ('u-cat', 'd2', 'm', 'H1', '00000000-0000-4000-8000-000000000201');
    """)
    fingerprint = ("select md5(string_agg(concat_ws('|', id, provider_id, name, gpu_model, vram, region, quantity, "
                   "hourly_price, status, created_at, updated_at), ',' order by id)) from public.gpu_listings")
    links = ("select (select count(*) from public.saved_gpu_listings), "
             "(select count(*) from public.deployments where listing_id is not null)")
    before, cur_links = one(cur, fingerprint), None
    cur.execute(links)
    links_before = cur.fetchone()

    for attempt in (1, 2):  # 043 twice: safe to re-run
        rc, err = srv.psql_file(db, MIGRATIONS / "043_gpu_catalogue_listing_source.sql")
        r.ok(f"043 applies on existing listings (run {attempt})", (rc, "ERROR" in err), (0, False))
    cur.execute(links)
    cur_links = cur.fetchone()
    r.ok("043: all 13 listings kept, their data unchanged; saved and deployment links intact",
         (one(cur, "select count(*) from gpu_listings"), one(cur, fingerprint) == before, cur_links), (13, True, links_before))
    r.ok("043: existing listings become 'platform' listings, none activated",
         one(cur, "select (count(*) filter (where listing_source = 'platform'), count(*) filter (where catalogue_activated_at is null))::text from gpu_listings"),
         "(13,13)")
    visible = lambda: one(cur, "select coalesce(string_agg(name, ',' order by name), '') from customer_gpu_catalog")
    r.ok("043: nothing is visible to customers until an admin activates it", visible(), "")

    cur.execute("update gpu_listings set catalogue_activated_at = now() where id in ('00000000-0000-4000-8000-000000000101', "
                "'00000000-0000-4000-8000-000000000201', '00000000-0000-4000-8000-000000000202')")
    r.ok("043: activated platform listings show; one hosted by a provider that is not onboarding-approved does not",
         visible(), "GPU 1,Hosted OK")
    cur.execute(f"update gpu_providers set operational_status = 'suspended' where id = '{ok_p}'")
    r.ok("042+043: suspending the hosting provider hides its listings (legacy status mirrors 'suspended')",
         (visible(), one(cur, f"select status from gpu_providers where id = '{ok_p}'")), ("GPU 1", "suspended"))
    cur.execute(f"update gpu_providers set operational_status = 'active' where id = '{ok_p}'")
    cur.execute("update gpu_listings set status = 'paused' where id = '00000000-0000-4000-8000-000000000101'")
    r.ok("043: an activated listing that is paused is hidden", visible(), "Hosted OK")

    cur.execute(f"""insert into gpu_listings (provider_id, listing_source, name, gpu_model, quantity, hourly_price, status, catalogue_activated_at)
                    values ('{ok_p}', 'provider', 'Provider own', 'P1', 1, 20, 'available', now()) returning status""")
    r.ok("043: a new provider listing always starts paused", cur.fetchone()[0], "paused")
    cur.execute("update gpu_listings set status = 'available' where name = 'Provider own'")
    r.ok("043: once the admin makes it available it shows (approved, active provider)", visible(), "Hosted OK,Provider own")
    cur.execute(f"insert into gpu_listings (provider_id, listing_source, name, gpu_model, quantity, hourly_price, catalogue_activated_at) "
                f"values ('{pend_p}', 'provider', 'Pending own', 'P2', 1, 20, now())")
    cur.execute("update gpu_listings set status = 'available' where name = 'Pending own'")
    r.ok("043: a listing of a provider that is not active stays hidden", "Pending own" in visible(), False)
    r.ok("043: a new row inserted outside the admin route is hidden (no activation default)",
         (one(cur, "insert into gpu_listings (name, gpu_model, quantity, hourly_price) values ('Script', 'S', 1, 5) returning catalogue_activated_at"),
          "Script" in visible()), (None, False))
    r.ok("043: listing_source cannot change (IXP02); a provider with listings cannot be deleted (RESTRICT)",
         (as_pgcode(cur, "postgres", "update gpu_listings set listing_source = 'provider' where name = 'GPU 2'"),
          as_pgcode(cur, "postgres", f"delete from gpu_providers where id = '{ok_p}'")), ("IXP02", "23001"))
    r.ok("043: customers' roles cannot read the catalogue view; service_role can",
         tuple(as_role(cur, role, "select 1 from customer_gpu_catalog") for role in ("anon", "authenticated", "service_role")),
         ("InsufficientPrivilege", "InsufficientPrivilege", "allowed"))

    # 042 rules as the API now writes them (both columns, same value), and the owner link.
    r.ok("042: a status-only change is refused (IXP01); both columns with one value, as the API sends them, are accepted",
         (as_pgcode(cur, "postgres", f"update gpu_providers set status = 'inactive' where id = '{unap_p}'"),
          as_pgcode(cur, "postgres", f"update gpu_providers set status = 'suspended', operational_status = 'suspended' where id = '{unap_p}'")),
         ("IXP01", "allowed"))
    r.ok("042: owner_user_id must be an existing Cognito profile; existing providers keep NULL (no invented owners)",
         (as_pgcode(cur, "postgres", f"update gpu_providers set owner_user_id = 'nobody' where id = '{ok_p}'"),
          as_pgcode(cur, "postgres", f"update gpu_providers set owner_user_id = 'u-cat' where id = '{ok_p}'"),
          one(cur, "select count(*) from gpu_providers where owner_user_id is not null")), ("23503", "allowed", 0))

    # Rollbacks, newest first: 043 keeps every listing (activation and source are lost), then 042.
    cur.execute("delete from gpu_listings where listing_source = 'provider' or name = 'Script'")
    fp_now = one(cur, fingerprint)
    cur.execute(rollback_sql("043_gpu_catalogue_listing_source.sql", "-- Rollback"))
    r.ok("043 rollback: view, guard and new columns gone; the 13 listings and their data unchanged",
         (one(cur, "select to_regclass('public.customer_gpu_catalog') is null"),
          one(cur, "select count(*) from information_schema.columns where table_name = 'gpu_listings' "
                   "and column_name in ('listing_source', 'catalogue_activated_at')"),
          one(cur, "select count(*) from gpu_listings"), one(cur, fingerprint) == fp_now), (True, 0, 13, True))
    cur.execute("update gpu_providers set operational_status = 'active' where operational_status = 'suspended'")
    cur.execute(rollback_sql("042_provider_operational_status.sql", "-- Rollback"))
    r.ok("042 rollback: columns gone, every provider keeps its status",
         (one(cur, "select count(*) from information_schema.columns where table_name = 'gpu_providers' "
                   "and column_name in ('operational_status', 'owner_user_id')"),
          one(cur, "select string_agg(status, ',' order by name) from gpu_providers")), (0, "active,pending,active"))
    for m in ("042_provider_operational_status.sql", "043_gpu_catalogue_listing_source.sql"):
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        r.ok(f"{m[:3]} re-applies after its rollback", (rc, "ERROR" in err), (0, False))
    r.ok("043 re-applied: every listing is hidden again (activation must be repeated)", visible(), "")
    conn.close()
    srv.drop_db(db)


def capacity_048(srv, r):
    """048: GPU capacity overrides and their append-only history."""
    import threading
    import time

    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import migrate  # noqa: E402  (markers only)

    name = "048_gpu_capacity_overrides.sql"
    db = DB_PREFIX + "cap048"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1l. Migration 048: GPU capacity overrides and their append-only history")
    chain = APPLIED + PROPOSED
    for m in chain[:chain.index(name)]:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    cur.execute("""
      INSERT INTO public.gpu_health_history (gpu_id, health_status) VALUES ('GPU-0', 'healthy');
      INSERT INTO public.gpu_providers (id, name, slug) VALUES ('00000000-0000-4000-8000-0000000000d1', 'P', 'p');
      INSERT INTO public.gpu_listings (provider_id, name, gpu_model, quantity, hourly_price)
        VALUES ('00000000-0000-4000-8000-0000000000d1', 'L', 'M', 1, 10);""")
    fingerprint = ("select (select md5(string_agg(t::text, ',' order by t.id)) from public.gpu_health_history t), "
                   "(select md5(string_agg(t::text, ',' order by t.id)) from public.gpu_listings t), "
                   "(select md5(string_agg(t::text, ',' order by t.id)) from public.gpu_providers t)")
    cur.execute(fingerprint)
    before = cur.fetchone()

    for attempt in (1, 2):
        rc, err = srv.psql_file(db, MIGRATIONS / name)
        r.ok(f"048 applies (run {attempt})", (rc, "ERROR" in err), (0, False))
    marker = migrate.PENDING[name][0]
    r.ok("048 marker reads applied", one(cur, marker), True)
    cur.execute(fingerprint)
    r.ok("048 changes no existing row (gpu_health_history, gpu_listings, gpu_providers)", cur.fetchone(), before)
    r.ok("048: the only foreign key is history -> overrides (none to offers, listings, providers or health history)",
         one(cur, "select string_agg(conrelid::regclass || '->' || confrelid::regclass, ',') from pg_constraint "
                  "where contype = 'f' and (conrelid in ('public.gpu_capacity_overrides'::regclass, "
                  "'public.gpu_capacity_override_history'::regclass) or confrelid in "
                  "('public.gpu_capacity_overrides'::regclass, 'public.gpu_capacity_override_history'::regclass))"),
         "gpu_capacity_override_history->gpu_capacity_overrides")
    r.ok("048: RLS on both tables, no policies",
         one(cur, "select string_agg(relname || ':' || relrowsecurity || ':' || (select count(*) from pg_policy "
                  "where polrelid = c.oid), ',' order by relname) from pg_class c where relname in "
                  "('gpu_capacity_overrides', 'gpu_capacity_override_history')"),
         "gpu_capacity_override_history:true:0,gpu_capacity_overrides:true:0")
    privs = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")
    grants = {}
    for role in ("anon", "authenticated", "service_role"):
        for t in ("gpu_capacity_overrides", "gpu_capacity_override_history"):
            grants[(role, t)] = [p for p in privs if one(cur, f"select has_table_privilege('{role}', 'public.{t}', '{p}')")]
    r.ok("048 grants: anon/authenticated nothing; service_role SELECT, INSERT, UPDATE on overrides, SELECT on history",
         grants, {("anon", "gpu_capacity_overrides"): [], ("anon", "gpu_capacity_override_history"): [],
                  ("authenticated", "gpu_capacity_overrides"): [], ("authenticated", "gpu_capacity_override_history"): [],
                  ("service_role", "gpu_capacity_overrides"): ["SELECT", "INSERT", "UPDATE"],
                  ("service_role", "gpu_capacity_override_history"): ["SELECT"]})
    r.ok("048 functions: nobody but the owner may EXECUTE; only the audit function is SECURITY DEFINER; search_path fixed",
         one(cur, "select string_agg(proname || ':' || prosecdef || ':' || (proconfig is not null) || ':' || "
                  "(has_function_privilege('anon', oid, 'EXECUTE') or has_function_privilege('authenticated', oid, 'EXECUTE') "
                  "or has_function_privilege('service_role', oid, 'EXECUTE')), ',' order by proname) from pg_proc "
                  "where proname like 'gpu_capacity_override%'"),
         "gpu_capacity_override_history_guard:false:true:false,gpu_capacity_overrides_audit:true:true:false,"
         "gpu_capacity_overrides_guard:false:true:false")

    def svc(sql):
        """Run sql as service_role, committed; returns (rowcount, last row) or the SQLSTATE."""
        try:
            cur.execute("SET ROLE service_role")
            cur.execute(sql)
            row = cur.fetchone() if cur.description else None
            return cur.rowcount, row
        except psycopg2.Error as e:
            return e.pgcode
        finally:
            cur.execute("RESET ROLE")

    created = svc("INSERT INTO public.gpu_capacity_overrides (provider_id, gpu_id, region, status, reason, updated_by, version) "
                  "VALUES ('jarvislabs', 'h100-sxm5', 'in-south-1', 'paused', 'rack swap', 'admin-1', 7) "
                  "RETURNING id, version, status")
    oid = created[1][0]
    r.ok("048: service_role creates an override; the version a client sends is ignored (starts at 1)",
         created[1][1:], (1, "paused"))
    r.ok("048: the trigger wrote the 'created' history row (status, version, reason and admin id)",
         one(cur, f"select string_agg(concat_ws('|', action, previous_status, new_status, old_version, new_version, reason, "
                  f"changed_by), ',') from public.gpu_capacity_override_history where override_id = '{oid}'"),
         "created|paused|1|rack swap|admin-1")
    r.ok("048 history columns: previous_status/new_status, reason, changed_by, changed_at (no old_status)",
         one(cur, "select string_agg(column_name, ',' order by ordinal_position) from information_schema.columns "
                  "where table_schema = 'public' and table_name = 'gpu_capacity_override_history'"),
         "id,override_id,provider_id,gpu_id,region,action,previous_status,new_status,old_version,new_version,reason,"
         "changed_by,changed_at")
    r.ok("048 history index on (provider_id, gpu_id, region, changed_at DESC)",
         one(cur, "select indexdef from pg_indexes where schemaname = 'public' "
                  "and indexname = 'gpu_capacity_override_history_offer_changed_at_idx'"),
         "CREATE INDEX gpu_capacity_override_history_offer_changed_at_idx ON public.gpu_capacity_override_history "
         "USING btree (provider_id, gpu_id, region, changed_at DESC)")
    ins = ("INSERT INTO public.gpu_capacity_overrides (provider_id, gpu_id, region, status, updated_by) VALUES ")
    r.ok("048 refuses bad values: status, '-spot' gpu id, non-lowercase provider, untrimmed region, blank admin, "
         "duplicate offer key",
         [svc(ins + v) for v in ("('mock', 'l4', 'in-south-1', 'offline', 'a')",
                                 "('jarvislabs', 'h100-sxm5-spot', 'in-south-1', 'paused', 'a')",
                                 "('JarvisLabs', 'l4', 'in-south-1', 'paused', 'a')",
                                 "('mock', 'l4', ' in-south-1', 'paused', 'a')",
                                 "('mock', 'l4', 'in-south-1', 'paused', '  ')",
                                 "('jarvislabs', 'h100-sxm5', 'in-south-1', 'available', 'a')")],
         ["23514", "23514", "23514", "23514", "23514", "23505"])

    upd = "UPDATE public.gpu_capacity_overrides SET status = '{s}', updated_by = '{a}', reason = {why} " \
          "WHERE id = '" + str(oid) + "' AND version = {v} RETURNING version"
    first = svc(upd.format(s="maintenance", a="admin-2", why="'firmware'", v=1))
    stale = svc(upd.format(s="available", a="admin-3", why="NULL", v=1))
    r.ok("048 optimistic concurrency: the update naming the current version succeeds (version 2); "
         "a stale version updates nothing", (first, stale[0]), ((1, (2,)), 0))
    forced = svc("UPDATE public.gpu_capacity_overrides SET version = 99, updated_by = 'admin-2' "
                 f"WHERE id = '{oid}' RETURNING version")
    r.ok("048: a version written by the client is ignored (always old + 1)", forced, (1, (3,)))
    r.ok("048: created_at is kept and updated_at moves on an update",
         one(cur, f"select created_at < updated_at from public.gpu_capacity_overrides where id = '{oid}'"), True)

    # Two admins update the same version at once: the second waits for the first, then matches no row.
    a, b = srv.connect(db), srv.connect(db)
    a.autocommit = b.autocommit = True
    ca, cb = a.cursor(), b.cursor()
    ca.execute("BEGIN; SET LOCAL ROLE service_role")
    ca.execute(upd.format(s="paused", a="admin-a", why="NULL", v=3))
    got = {}

    def second():
        cb.execute("BEGIN; SET LOCAL ROLE service_role")
        cb.execute(upd.format(s="available", a="admin-b", why="NULL", v=3))
        got["rows"] = cb.rowcount
        cb.execute("COMMIT")
    t = threading.Thread(target=second)
    t.start()
    time.sleep(0.5)
    waiting = t.is_alive()
    ca.execute("COMMIT")
    t.join(10)
    a.close()
    b.close()
    r.ok("048 concurrent updates of one version: the second waits, then updates nothing; one history row added",
         (waiting, got.get("rows"),
          one(cur, f"select string_agg(new_version || ':' || new_status || ':' || changed_by, ',' order by new_version) "
                   f"from public.gpu_capacity_override_history where override_id = '{oid}'")),
         (True, 0, "1:paused:admin-1,2:maintenance:admin-2,3:maintenance:admin-2,4:paused:admin-a"))

    r.ok("048 history: each update records previous_status -> new_status",
         one(cur, f"select string_agg(new_version || ':' || coalesce(previous_status, '-') || '>' || new_status, ',' "
                  f"order by new_version) from public.gpu_capacity_override_history where override_id = '{oid}'"),
         "1:->paused,2:paused>maintenance,3:maintenance>maintenance,4:maintenance>paused")
    restored = svc(upd.format(s="available", a="admin-1", why="NULL", v=4))
    r.ok("048: an admin restores 'available' (the only reset); the row stays", restored, (1, (5,)))
    r.ok("048: the offer key cannot change (IXG01)",
         svc(f"UPDATE public.gpu_capacity_overrides SET region = 'global', updated_by = 'a' WHERE id = '{oid}'"), "IXG01")
    r.ok("048: overrides cannot be deleted: service_role has no DELETE; the owner gets IXG02 for DELETE and TRUNCATE",
         (svc(f"DELETE FROM public.gpu_capacity_overrides WHERE id = '{oid}'"),
          as_pgcode(cur, "postgres", f"DELETE FROM public.gpu_capacity_overrides WHERE id = '{oid}'"),
          as_pgcode(cur, "postgres", "TRUNCATE public.gpu_capacity_overrides CASCADE")),
         ("42501", "IXG02", "IXG02"))
    r.ok("048 history is append-only: service_role cannot write it; even the owner gets IXG03 for UPDATE, DELETE, TRUNCATE",
         (svc(f"INSERT INTO public.gpu_capacity_override_history (override_id, provider_id, gpu_id, region, action, "
              f"new_status, new_version, changed_by) VALUES ('{oid}', 'x', 'y', 'z', 'created', 'paused', 1, 'forged')"),
          svc("UPDATE public.gpu_capacity_override_history SET changed_by = 'x'"),
          as_pgcode(cur, "postgres", "UPDATE public.gpu_capacity_override_history SET changed_by = 'x'"),
          as_pgcode(cur, "postgres", "DELETE FROM public.gpu_capacity_override_history"),
          as_pgcode(cur, "postgres", "TRUNCATE public.gpu_capacity_override_history")),
         ("42501", "42501", "IXG03", "IXG03", "IXG03"))
    r.ok("048: anon and authenticated cannot read either table",
         [as_role(cur, role, f"select 1 from public.{t}") for role in ("anon", "authenticated")
          for t in ("gpu_capacity_overrides", "gpu_capacity_override_history")], ["InsufficientPrivilege"] * 4)

    # Every live-offer key the backend derives (mock + JarvisLabs reference catalogue, spot included) fits the table.
    try:
        backend = str(Path(__file__).resolve().parents[2] / "backend")
        if backend not in sys.path:
            sys.path.insert(0, backend)
        import asyncio
        from providers.capacity_overrides import override_key
        from providers.registry import ProviderRegistry
        from providers.mock_adapter import MockGpuProvider
        from providers.jarvislabs.adapter import JarvisLabsGpuProvider
        from providers.jarvislabs.config import JarvisLabsConfig
    except Exception as exc:  # noqa: BLE001 - optional cross-check; the backend's own tests cover it too
        r.skip("048 accepts every live-offer key", f"backend providers not importable: {type(exc).__name__}")
    else:
        reg = ProviderRegistry(enabled=["mock", "jarvislabs"], discover_plugins=False)
        reg.register(MockGpuProvider(), replace=True)
        reg.register(JarvisLabsGpuProvider(config=JarvisLabsConfig(enabled=True, api_key="")), replace=True)
        offers = asyncio.run(reg.list_offerings())
        keys = sorted({override_key(o) for o in offers})
        cur.execute("SET ROLE service_role")
        for p, g, reg_ in keys:
            cur.execute("INSERT INTO public.gpu_capacity_overrides (provider_id, gpu_id, region, status, updated_by) "
                        "VALUES (%s, %s, %s, 'available', 'admin-1') ON CONFLICT (provider_id, gpu_id, region) DO NOTHING",
                        (p, g, reg_))
        cur.execute("RESET ROLE")
        r.ok("048 accepts every live-offer key (spot and on-demand offers share one row per GPU)",
             (len(offers) > len(keys), one(cur, "select count(*) from public.gpu_capacity_overrides "
                                                "where provider_id in ('mock', 'jarvislabs')")), (True, len(keys)))

    cur.execute(rollback_sql(name, "-- Rollback"))
    r.ok("048 rollback: both tables and the three functions gone; marker reads not applied",
         (one(cur, "select count(*) from pg_class where relname like 'gpu_capacity_override%'"),
          one(cur, "select count(*) from pg_proc where proname like 'gpu_capacity_override%'"),
          one(cur, marker)),
         (0, 0, False))
    cur.execute(fingerprint)
    r.ok("048 rollback: gpu_health_history, gpu_listings and gpu_providers unchanged", cur.fetchone(), before)
    rc, err = srv.psql_file(db, MIGRATIONS / name)
    r.ok("048 re-applies after its rollback", (rc, "ERROR" in err, one(cur, marker)), (0, False, True))
    conn.close()


def model_health_049(srv, r):
    """049: per-model LLM health-check history, next to the provider-level 021_llm_health_check_history."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import migrate  # noqa: E402  (markers only)

    name = "049_llm_model_health_check_history.sql"
    t = "public.llm_model_health_check_history"
    db = DB_PREFIX + "mh049"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1m. Migration 049: per-model LLM health-check history")
    for m in APPLIED + ["021_llm_health_check_history.sql"]:  # 049 needs 000 only; 021 is the table it must not touch
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    cur.execute("INSERT INTO public.llm_health_check_history (provider_id, display_name, status) VALUES ('groq', 'Groq', 'healthy')")
    provider_table = ("select (select md5(string_agg(x::text, ',' order by x.id)) from public.llm_health_check_history x), "
                      "(select string_agg(column_name || ':' || data_type || ':' || is_nullable || ':' || coalesce(column_default, '-'), ',' "
                      "order by ordinal_position) from information_schema.columns where table_schema = 'public' "
                      "and table_name = 'llm_health_check_history'), "
                      "(select string_agg(indexdef, ',' order by indexname) from pg_indexes where tablename = 'llm_health_check_history'), "
                      "(select string_agg(conname || pg_get_constraintdef(oid), ',' order by conname) from pg_constraint "
                      "where conrelid = 'public.llm_health_check_history'::regclass), "
                      "(select relacl::text from pg_class where oid = 'public.llm_health_check_history'::regclass), "
                      "(select count(*) from pg_policy where polrelid = 'public.llm_health_check_history'::regclass)")
    cur.execute(provider_table)
    before = cur.fetchone()
    marker = migrate.PENDING[name][0]
    r.ok("049 marker reads not applied before 049", one(cur, marker), False)
    for attempt in (1, 2):
        rc, err = srv.psql_file(db, MIGRATIONS / name)
        r.ok(f"049 applies (run {attempt})", (rc, "ERROR" in err), (0, False))
    r.ok("049 marker reads applied", one(cur, marker), True)
    r.ok("049: exactly the 12 specified columns, types, lengths, nullability and defaults",
         one(cur, "select string_agg(column_name || ' ' || data_type || coalesce('(' || character_maximum_length || ')', '') || ' ' "
                  "|| is_nullable || ' ' || coalesce(column_default, '-'), ', ' order by ordinal_position) "
                  "from information_schema.columns where table_schema = 'public' and table_name = 'llm_model_health_check_history'"),
         "id uuid NO gen_random_uuid(), provider_id character varying(64) NO -, model_id character varying(160) NO -, "
         "display_name character varying(160) NO -, status character varying(32) NO -, score double precision YES -, "
         "latency_ms double precision YES -, configured boolean NO -, enabled boolean NO -, "
         "check_results jsonb NO '[]'::jsonb, errors jsonb NO '[]'::jsonb, checked_at timestamp with time zone NO now()")
    r.ok("049: constraints are the uuid primary key and the three named checks, all validated (no unique, no foreign key)",
         one(cur, f"select string_agg(contype::text || ':' || conname || ':' || convalidated || ':' || pg_get_constraintdef(oid), ' | ' "
                  f"order by conname) from pg_constraint where conrelid = '{t}'::regclass "
                  f"and contype <> 'n'"),  # PostgreSQL 18 lists NOT NULL as constraints; checked with the columns above
         "p:llm_model_health_check_history_pkey:true:PRIMARY KEY (id) | "
         "c:llm_model_health_check_latency_check:true:CHECK (((latency_ms IS NULL) OR (latency_ms >= (0)::double precision))) | "
         "c:llm_model_health_check_score_check:true:CHECK (((score IS NULL) OR ((score >= (0)::double precision) AND "
         "(score <= (100)::double precision)))) | "
         "c:llm_model_health_check_status_check:true:CHECK (((status)::text = ANY ((ARRAY['healthy'::character varying, "
         "'degraded'::character varying, 'unhealthy'::character varying, 'unknown'::character varying])::text[])))")
    r.ok("049: the two specified indexes (checked_at DESC) plus the primary key; no unique index on (provider_id, model_id)",
         one(cur, "select string_agg(indexdef, ' | ' order by indexname) from pg_indexes "
                  "where schemaname = 'public' and tablename = 'llm_model_health_check_history'"),
         "CREATE INDEX idx_llm_model_health_provider_model_time ON public.llm_model_health_check_history USING btree "
         "(provider_id, model_id, checked_at DESC) | "
         "CREATE INDEX idx_llm_model_health_status ON public.llm_model_health_check_history USING btree (status) | "
         "CREATE UNIQUE INDEX llm_model_health_check_history_pkey ON public.llm_model_health_check_history USING btree (id)")
    r.ok("049: RLS enabled (not forced), no policies",
         one(cur, f"select relrowsecurity || ':' || relforcerowsecurity || ':' || (select count(*) from pg_policy where polrelid = c.oid) "
                  f"from pg_class c where oid = '{t}'::regclass"), "true:false:0")
    privs = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")
    r.ok("049 grants: PUBLIC/anon/authenticated nothing; service_role SELECT and INSERT only (despite ALL default privileges)",
         ({role: [p for p in privs if one(cur, f"select has_table_privilege('{role}', '{t}', '{p}')")]
           for role in ("anon", "authenticated", "service_role")},
          one(cur, f"select count(*) from information_schema.role_table_grants where table_schema = 'public' "
                   f"and table_name = 'llm_model_health_check_history' and grantee = 'PUBLIC'")),
         ({"anon": [], "authenticated": [], "service_role": ["SELECT", "INSERT"]}, 0))

    ins = f"INSERT INTO {t} (provider_id, model_id, display_name, status, score, latency_ms, configured, enabled) VALUES "
    ok_row = ins + "('groq', 'llama-3', 'Llama 3', '{s}', {sc}, {lat}, true, true)"
    r.ok("049: status accepts healthy/degraded/unhealthy/unknown, refuses anything else and NULL (23514/23502)",
         [as_pgcode(cur, "service_role", ok_row.format(s=s, sc="NULL", lat="NULL"))
          for s in ("healthy", "degraded", "unhealthy", "unknown", "down", "HEALTHY", "")]
         + [as_pgcode(cur, "service_role", ins + "('groq', 'm', 'M', NULL, NULL, NULL, true, true)")],
         ["allowed"] * 4 + ["23514"] * 3 + ["23502"])
    r.ok("049: score accepts NULL, 0, 55.5, 100; refuses -0.01 and 100.01",
         [as_pgcode(cur, "service_role", ok_row.format(s="healthy", sc=sc, lat="NULL"))
          for sc in ("NULL", "0", "55.5", "100", "-0.01", "100.01")],
         ["allowed"] * 4 + ["23514"] * 2)
    r.ok("049: latency_ms accepts NULL, 0, 1234.5; refuses -1",
         [as_pgcode(cur, "service_role", ok_row.format(s="healthy", sc="NULL", lat=lat)) for lat in ("NULL", "0", "1234.5", "-1")],
         ["allowed"] * 3 + ["23514"])
    r.ok("049: provider_id, model_id, display_name, configured, enabled are required (23502)",
         [as_pgcode(cur, "service_role", f"INSERT INTO {t} (provider_id, model_id, display_name, status, configured, enabled) "
                                         f"VALUES ({v})")
          for v in ("NULL, 'm', 'M', 'healthy', true, true", "'p', NULL, 'M', 'healthy', true, true",
                    "'p', 'm', NULL, 'healthy', true, true", "'p', 'm', 'M', 'healthy', NULL, true",
                    "'p', 'm', 'M', 'healthy', true, NULL")],
         ["23502"] * 5)
    r.ok("049: service_role cannot UPDATE, DELETE or TRUNCATE; anon and authenticated cannot SELECT or INSERT (42501)",
         [as_pgcode(cur, "service_role", s) for s in (f"UPDATE {t} SET status = 'unknown'", f"DELETE FROM {t}", f"TRUNCATE {t}")]
         + [as_pgcode(cur, role, s) for role in ("anon", "authenticated")
            for s in (f"SELECT 1 FROM {t}", ok_row.format(s="healthy", sc="NULL", lat="NULL"))],
         ["42501"] * 7)

    # service_role writes and reads in one rolled-back transaction: defaults, many rows per model, different times
    cur.execute("BEGIN")
    cur.execute("SET LOCAL ROLE service_role")
    cur.execute(ok_row.format(s="healthy", sc="NULL", lat="NULL") + " RETURNING id, check_results::text, errors::text, checked_at = now()")
    r.ok("049: service_role INSERT with defaults: uuid id, check_results [] , errors [], checked_at now()",
         cur.fetchone()[1:], ("[]", "[]", True))
    cur.execute(f"INSERT INTO {t} (provider_id, model_id, display_name, status, score, latency_ms, configured, enabled, "
                f"check_results, errors, checked_at) VALUES "
                f"('groq', 'llama-3', 'Llama 3', 'degraded', 61.5, 820, true, true, '[{{\"check\": \"latency\"}}]', '[]', now() - interval '5 minutes'), "
                f"('groq', 'llama-3', 'Llama 3', 'unhealthy', 0, NULL, true, false, '[]', '[\"timeout\"]', now() - interval '10 minutes'), "
                f"('openrouter', 'llama-3', 'Llama 3', 'unknown', NULL, NULL, false, true, '[]', '[]', now() - interval '1 minute')")
    r.ok("049: many rows for one (provider_id, model_id), each its own check time, newest first via the index's order",
         one(cur, f"select string_agg(status, ',' order by checked_at desc) || ':' || count(distinct checked_at) || ':' "
                  f"|| count(distinct id) from {t} where provider_id = 'groq' and model_id = 'llama-3'"),
         "healthy,degraded,unhealthy:3:3")
    cur.execute("ROLLBACK")
    r.ok("049: the rolled-back rows left nothing behind", one(cur, f"select count(*) from {t}"), 0)

    cur.execute(provider_table)
    r.ok("049 leaves llm_health_check_history unchanged (rows, columns, indexes, constraints, grants, policy)",
         cur.fetchone(), before)
    rc, err = srv.psql_file(db, MIGRATIONS / name)
    r.ok("049 re-run is a no-op (already applied)", (rc, "ERROR" in err, one(cur, f"select count(*) from {t}")), (0, False, 0))

    cur.execute(rollback_sql(name, "-- Rollback"))
    r.ok("049 rollback: table gone, marker reads not applied", (one(cur, f"select to_regclass('{t}') is null"), one(cur, marker)),
         (True, False))
    cur.execute(provider_table)
    r.ok("049 rollback: llm_health_check_history unchanged", cur.fetchone(), before)
    cur.execute(f"CREATE TABLE {t} (id uuid PRIMARY KEY, provider_id varchar(64) NOT NULL)")
    try:
        cur.execute((MIGRATIONS / name).read_text(encoding="utf-8"))
        err = ""
    except psycopg2.Error as e:
        err = str(e)
        cur.execute("ROLLBACK")
    rc, _ = srv.psql_file(db, MIGRATIONS / name)
    r.ok("049 refuses (and changes nothing) when a different table of that name exists",
         (rc != 0, "different column list" in err, one(cur, f"select count(*) from information_schema.columns "
                                                          f"where table_name = 'llm_model_health_check_history'"),
          one(cur, "select count(*) from pg_indexes where indexname like 'idx_llm_model_health%'")),
         (True, True, 2, 0))
    cur.execute(f"DROP TABLE {t}")
    rc, err = srv.psql_file(db, MIGRATIONS / name)
    r.ok("049 re-applies after its rollback", (rc, "ERROR" in err, one(cur, marker)), (0, False, True))
    conn.close()


def grants_050_and_marker_038(srv, r):
    """050: service_role narrowed to SELECT, INSERT on 021's table. 038_saved_llm_models: the shape-based marker."""
    import migrate  # noqa: E402  (markers only)
    db = DB_PREFIX + "g050"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1n. Migration 050 (021 grants) and the 038_saved_llm_models marker")
    name = "050_llm_health_check_history_service_role_grants.sql"
    m050, m038 = migrate.PENDING[name][0], migrate.PENDING["038_saved_llm_models.sql"][0]
    t = "public.llm_health_check_history"
    privs = ("select string_agg(p, ',' order by p) from unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE',"
             f"'REFERENCES','TRIGGER']) p where has_table_privilege('service_role', '{t}', p)")
    r.ok("050 and 038 markers read not applied (no crash) on an empty database", (one(cur, m050), one(cur, m038)), (False, False))
    rc, err = srv.psql_file(db, MIGRATIONS / name)
    r.ok("050 without 021 fails (RAISE: apply 021 first) and creates nothing", (rc != 0, "RAISE" in err, one(cur, m050)), (True, True, False))
    for m in APPLIED:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    r.ok("038 marker reads applied on a 000-built database (000 creates the same table)", one(cur, m038), True)
    rc, err = srv.psql_file(db, MIGRATIONS / "021_llm_health_check_history.sql")
    assert rc == 0, err
    cur.execute(f"INSERT INTO {t} (provider_id, display_name, status) VALUES ('groq', 'Groq', 'healthy')")
    before_rows = one(cur, f"select md5(string_agg(x::text, ',')) from {t} x")
    r.ok("021 alone: service_role keeps every privilege; 050 marker reads not applied",
         (one(cur, privs), one(cur, m050)), ("DELETE,INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE,UPDATE", False))
    for run in (1, 2):
        rc, err = srv.psql_file(db, MIGRATIONS / name)
        r.ok(f"050 run {run}: applies cleanly (idempotent)", (rc, err), (0, ""))
    r.ok("050: service_role has SELECT and INSERT only, anon/authenticated nothing, rows and policy unchanged, marker applied",
         (one(cur, privs), one(cur, f"select has_table_privilege('anon', '{t}', 'SELECT') or "
                                    f"has_table_privilege('authenticated', '{t}', 'SELECT')"),
          one(cur, f"select md5(string_agg(x::text, ',')) from {t} x") == before_rows,
          one(cur, f"select count(*) from pg_policies where tablename = 'llm_health_check_history'"), one(cur, m050)),
         ("INSERT,SELECT", False, True, 1, True))
    r.ok("050: as service_role the backend's insert and read still work; update, delete, truncate are refused",
         (as_role(cur, "service_role", f"INSERT INTO {t} (provider_id, display_name, status) VALUES ('x', 'X', 'unknown')"),
          as_role(cur, "service_role", f"SELECT count(*) FROM {t}"),
          as_role(cur, "service_role", f"UPDATE {t} SET status = 'unknown'"),
          as_role(cur, "service_role", f"DELETE FROM {t}"),
          as_role(cur, "service_role", f"TRUNCATE {t}")),
         ("allowed", "allowed", "InsufficientPrivilege", "InsufficientPrivilege", "InsufficientPrivilege"))
    cur.execute(rollback_sql(name, "-- Rollback"))
    r.ok("050 rollback restores the pre-050 Development privileges (marker reads not applied again)",
         (one(cur, privs), one(cur, m050)), ("INSERT,REFERENCES,SELECT,TRIGGER,TRUNCATE", False))

    # 038 marker: the shape, under other names (inferxe_Development's copy), and what must make it read not applied.
    s = "public.saved_llm_models"
    cur.execute(f"DROP TABLE {s}")
    r.ok("038 marker reads not applied without the table", one(cur, m038), False)
    cur.execute(f"""
      CREATE TABLE {s} (
        id uuid DEFAULT gen_random_uuid() NOT NULL PRIMARY KEY,
        user_id text NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
        model_id text NOT NULL CHECK (char_length(model_id) >= 1 AND char_length(model_id) <= 300),
        model_name text NOT NULL CHECK (char_length(model_name) >= 1 AND char_length(model_name) <= 200),
        provider text NOT NULL CHECK (char_length(provider) >= 1 AND char_length(provider) <= 120),
        playground_model_id text CHECK (playground_model_id IS NULL OR char_length(playground_model_id) BETWEEN 1 AND 300),
        created_at timestamptz DEFAULT now() NOT NULL,
        CONSTRAINT saved_llm_models_user_model_unique UNIQUE (user_id, model_id));
      REVOKE ALL ON TABLE {s} FROM PUBLIC, anon, authenticated;
      GRANT ALL ON TABLE {s} TO service_role;""")
    r.ok("038 marker: a table without RLS reads not applied", one(cur, m038), False)
    cur.execute(f"ALTER TABLE {s} ENABLE ROW LEVEL SECURITY")
    r.ok("038 marker reads applied on inferxe_Development's shape (other constraint names, char_length checks)",
         one(cur, m038), True)
    for label, breaking in (("anon can read", f"GRANT SELECT ON {s} TO anon"),
                            ("service_role cannot delete (the API's DELETE)", f"REVOKE DELETE ON {s} FROM service_role"),
                            ("the FK does not cascade", f"ALTER TABLE {s} DROP CONSTRAINT saved_llm_models_user_id_fkey, "
                             "ADD FOREIGN KEY (user_id) REFERENCES public.profiles(user_id)"),
                            ("the unique (user_id, model_id) is gone", f"ALTER TABLE {s} DROP CONSTRAINT saved_llm_models_user_model_unique"),
                            ("a CHECK is gone", f"ALTER TABLE {s} DROP CONSTRAINT saved_llm_models_provider_check"),
                            ("a column type differs", f"ALTER TABLE {s} ALTER COLUMN model_name TYPE varchar(200)")):
        cur.execute("BEGIN")
        cur.execute(breaking)
        got = one(cur, m038)
        cur.execute("ROLLBACK")
        r.ok(f"038 marker reads not applied when {label}", got, False)
    rc, err = srv.psql_file(db, MIGRATIONS / "038_saved_llm_models.sql")
    r.ok("038 re-runs over that table (no-op) and the marker still reads applied", (rc, one(cur, m038)), (0, True))
    conn.close()


def coupon_045(srv, r):
    """045: coupon_reserve / attach / release. Limits, idempotency, error codes, concurrency, grants."""
    import threading
    db = DB_PREFIX + "cpn045"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1o. Migration 045: coupon reservation")
    for m in APPLIED + PROPOSED:
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    cur.execute("""
      INSERT INTO public.profiles (user_id, email, full_name) VALUES
        ('c-a', 'ca@example.test', 'A'), ('c-b', 'cb@example.test', 'B');
      INSERT INTO public.profiles (user_id, email, full_name)
        SELECT 'c-n' || g, 'cn' || g || '@example.test', 'N' FROM generate_series(1, 8) g;
      INSERT INTO public.coupons (code, discount_type, discount_value, max_discount_inr, min_subtotal_inr, max_uses,
                                  per_user_limit, valid_from, valid_until, is_active, portal_scope) VALUES
        ('PCT', 'percent', 12.5, 50, 100, NULL, 2, now() - interval '1 day', NULL, true, 'gpu'),
        ('FLAT', 'flat_inr', 500, NULL, 0, NULL, NULL, now() - interval '1 day', NULL, true, 'all'),
        ('CAP3', 'flat_inr', 10, NULL, 0, 3, NULL, now() - interval '1 day', NULL, true, 'gpu'),
        ('OFF', 'flat_inr', 10, NULL, 0, NULL, NULL, now() - interval '1 day', NULL, false, 'gpu'),
        ('LLMONLY', 'flat_inr', 10, NULL, 0, NULL, NULL, now() - interval '1 day', NULL, true, 'llm'),
        ('LATER', 'flat_inr', 10, NULL, 0, NULL, NULL, now() + interval '1 day', NULL, true, 'gpu'),
        ('GONE', 'flat_inr', 10, NULL, 0, NULL, NULL, now() - interval '2 day', now() - interval '1 day', true, 'gpu');
    """)

    def reserve(user, code, base, key, scope="gpu", c=cur):
        try:
            c.execute("select redemption_id::text, coupon_code, discount_amount_inr::text, created "
                      "from coupon_reserve(%s, %s, %s, %s, %s)", (user, code, base, key, scope))
            return c.fetchone()
        except psycopg2.Error as e:
            return e.pgcode

    first = reserve("c-a", " pct ", 1000, "k1")
    r.ok("045: percent discount capped by max_discount_inr, code normalised, created", first[1:], ("PCT", "50.00", True))
    r.ok("045: percent rounds half-up to paise below the cap (12.5% of 100.04 = 12.505 -> 12.51)",
         reserve("c-b", "PCT", "100.04", "k1")[2], "12.51")
    r.ok("045: flat discount never exceeds the base; 'all' scope serves llm", reserve("c-a", "FLAT", "200.00", "f1", "llm")[2:], ("200.00", True))
    r.ok("045: repeating the same user + key returns the same redemption (created = false)",
         reserve("c-a", "PCT", 1000, "k1"), (first[0], "PCT", "50.00", False))
    r.ok("045: same key with another code or another amount is refused (IXC06)",
         (reserve("c-a", "FLAT", 1000, "k1"), reserve("c-a", "PCT", 200, "k1")), ("IXC06", "IXC06"))
    r.ok("045: unknown, inactive, out-of-scope (IXC01); not yet / expired (IXC02); below minimum (IXC03)",
         (reserve("c-a", "NOPE", 100, "e1"), reserve("c-a", "OFF", 100, "e2"), reserve("c-a", "LLMONLY", 100, "e3"),
          reserve("c-a", "LATER", 100, "e4"), reserve("c-a", "GONE", 100, "e5"), reserve("c-a", "PCT", "99.99", "e6")),
         ("IXC01", "IXC01", "IXC01", "IXC02", "IXC02", "IXC03"))
    r.ok("045: invalid input is refused (22023): no user, no key, zero / fractional-paise base, bad scope",
         (reserve(None, "PCT", 100, "x"), reserve("c-a", "PCT", 100, ""), reserve("c-a", "PCT", 0, "x"),
          reserve("c-a", "PCT", "100.001", "x"), reserve("c-a", "PCT", 100, "x", "cpu")),
         ("22023", "22023", "22023", "22023", "22023"))
    second = reserve("c-a", "PCT", 400, "k2")
    r.ok("045: per_user_limit 2 -> the third live reservation is refused (IXC05)",
         (second[3], reserve("c-a", "PCT", 400, "k3")), (True, "IXC05"))
    cur.execute("select coupon_release_redemption('c-a', %s), coupon_release_redemption('c-a', %s), "
                "coupon_release_redemption('c-b', %s)", (second[0], second[0], first[0]))
    r.ok("045: release frees a reservation once (repeat false); another user cannot release it", cur.fetchone(), (True, False, False))
    r.ok("045: after the release the user may reserve again; the released key cannot be reused (IXC06)",
         (reserve("c-a", "PCT", 400, "k3")[3], reserve("c-a", "PCT", 400, "k2")), (True, "IXC06"))
    cur.execute("UPDATE public.coupon_redemptions SET created_at = now() - interval '2 hours' "
                "WHERE user_id = 'c-a' AND reservation_key = 'k3'")
    r.ok("045: an unlinked reservation older than 1 hour stops counting", reserve("c-a", "PCT", 400, "k4")[3], True)

    cur.execute("INSERT INTO public.deployments (id, user_id, name, model_name, gpu_model, status) VALUES "
                "('00000000-0000-4000-8000-00000000d001', 'c-a', 'd', 'm', 'L4', 'stopped'), "
                "('00000000-0000-4000-8000-00000000d002', 'c-a', 'd', 'm', 'L4', 'stopped')")
    d1, d2 = "00000000-0000-4000-8000-00000000d001", "00000000-0000-4000-8000-00000000d002"
    cur.execute("select coupon_attach_redemption('c-a', %s, %s), coupon_attach_redemption('c-a', %s, %s), "
                "coupon_attach_redemption('c-a', %s, %s), coupon_attach_redemption('c-b', %s, %s)",
                (first[0], d1, first[0], d1, first[0], d2, first[0], d1))
    r.ok("045: attach links once, repeats idempotently, never re-links to another deployment or for another user",
         cur.fetchone(), (True, True, False, False))
    cur.execute("UPDATE public.coupon_redemptions SET created_at = now() - interval '2 hours' WHERE id = %s", (first[0],))
    r.ok("045: a linked reservation keeps counting after 1 hour (per_user_limit reached again: IXC05)",
         reserve("c-a", "PCT", 400, "k5"), "IXC05")
    cur.execute("select coupon_release_redemption('c-a', %s)", (first[0],))
    cur.execute("UPDATE public.coupon_redemptions SET status = 'applied' WHERE reservation_key = 'k4'")
    cur.execute("select coupon_release_redemption('c-a', id) from public.coupon_redemptions WHERE reservation_key = 'k4'")
    r.ok("045: an applied redemption cannot be released", cur.fetchone()[0], False)

    got, start = [], threading.Barrier(8)

    def worker(i):
        with srv.connect(db) as c, c.cursor() as k:
            start.wait()
            res = reserve(f"c-n{i + 1}", "CAP3", 100, f"cap-{i}", c=k)
            c.commit()
            got.append(res if isinstance(res, str) else "ok")

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    r.ok("045: 8 concurrent reservations of a max_uses 3 coupon: exactly 3 succeed, 5 get IXC04",
         (got.count("ok"), got.count("IXC04"), one(cur, "select count(*) from coupon_redemptions where coupon_code = 'CAP3'")),
         (3, 5, 3))

    sig = ("coupon_reserve('c-a', 'FLAT', 100, 'g1')", "coupon_attach_redemption('c-a', gen_random_uuid(), NULL, NULL)",
           "coupon_release_redemption('c-a', gen_random_uuid())")
    r.ok("045: anon and authenticated cannot execute the three functions; service_role can",
         [(as_role(cur, "anon", f"select {f}"), as_role(cur, "authenticated", f"select {f}"),
           as_role(cur, "service_role", f"select {f}")) for f in sig],
         [("InsufficientPrivilege", "InsufficientPrivilege", "allowed")] * 3)
    r.ok("045: the three functions are SECURITY DEFINER with an empty search_path",
         one(cur, "select count(*) from pg_proc where proname in ('coupon_reserve', 'coupon_attach_redemption', "
                  "'coupon_release_redemption') and prosecdef and proconfig = array['search_path=\"\"']"), 3)
    conn.close()


def support_tickets_050(srv, r):
    """050: customer support tickets and their message threads (LLM portal Support page)."""
    name = "050_support_tickets.sql"
    tk, ms = "public.support_tickets", "public.support_ticket_messages"
    db = DB_PREFIX + "st050"
    conn = srv.fresh_db(db)
    cur = conn.cursor()
    print("### 1n. Migration 050: support tickets and messages")
    for m in APPLIED:  # 050 needs 000 only
        if m == "SEED":
            cur.execute(SEED_ADMIN)
            continue
        rc, err = srv.psql_file(db, MIGRATIONS / m)
        assert rc == 0, (m, err)
    cur.execute("INSERT INTO public.profiles (user_id, email, full_name) VALUES "
                "('st-user-a', 'a@example.test', 'A'), ('st-user-b', 'b@example.test', 'B')")
    profiles_before = one(cur, "select md5(string_agg(p::text, ',' order by user_id)) from public.profiles p")
    marker = (f"select to_regclass('{tk}') is not null and to_regclass('{ms}') is not null "
              "and to_regclass('public.idx_support_ticket_messages_ticket_created') is not null")
    r.ok("050 tables absent before 050", one(cur, marker), False)
    for attempt in (1, 2):
        rc, err = srv.psql_file(db, MIGRATIONS / name)
        r.ok(f"050 applies (run {attempt})", (rc, "ERROR" in err), (0, False))
    r.ok("050 tables present", one(cur, marker), True)

    cols = ("select string_agg(column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-'), ', ' "
            "order by ordinal_position) from information_schema.columns where table_schema = 'public' and table_name = '{}'")
    r.ok("050: support_tickets has exactly the 8 specified columns, types, nullability and defaults",
         one(cur, cols.format("support_tickets")),
         "id uuid NO gen_random_uuid(), user_id text NO -, portal text NO 'llm'::text, subject text NO -, category text NO -, "
         "status text NO 'open'::text, created_at timestamp with time zone NO now(), updated_at timestamp with time zone NO now()")
    r.ok("050: support_ticket_messages has exactly the 6 specified columns, types, nullability and defaults",
         one(cur, cols.format("support_ticket_messages")),
         "id uuid NO gen_random_uuid(), ticket_id uuid NO -, author_type text NO -, author_id text NO -, body text NO -, "
         "created_at timestamp with time zone NO now()")
    cons = ("select string_agg(contype::text || ':' || conname || ':' || convalidated, ' | ' order by conname) "
            "from pg_constraint where conrelid = '{}'::regclass and contype <> 'n'")  # PostgreSQL 18 lists NOT NULL too
    r.ok("050: support_tickets constraints (primary key, profiles foreign key, four named checks), all validated",
         one(cur, cons.format(tk)),
         "c:support_tickets_category_check:true | p:support_tickets_pkey:true | c:support_tickets_portal_check:true | "
         "c:support_tickets_status_check:true | c:support_tickets_subject_check:true | f:support_tickets_user_id_fkey:true")
    r.ok("050: support_ticket_messages constraints (primary key, ticket foreign key, three named checks), all validated",
         one(cur, cons.format(ms)),
         "c:support_ticket_messages_author_id_check:true | c:support_ticket_messages_author_type_check:true | "
         "c:support_ticket_messages_body_check:true | p:support_ticket_messages_pkey:true | "
         "f:support_ticket_messages_ticket_id_fkey:true")
    r.ok("050: foreign keys are tickets.user_id -> profiles(user_id) and messages.ticket_id -> support_tickets(id), both ON DELETE CASCADE",
         one(cur, "select string_agg(conrelid::regclass::text || '.' || a.attname || '->' || confrelid::regclass::text || '.' "
                  "|| fa.attname || ':' || confdeltype::text, ' | ' order by conname) from pg_constraint c "
                  "join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1] "
                  "join pg_attribute fa on fa.attrelid = c.confrelid and fa.attnum = c.confkey[1] "
                  "where c.contype = 'f' and c.conrelid in ('public.support_tickets'::regclass, 'public.support_ticket_messages'::regclass)"),
         "support_ticket_messages.ticket_id->support_tickets.id:c | support_tickets.user_id->profiles.user_id:c")
    r.ok("050: the three specified indexes plus both primary keys",
         one(cur, "select string_agg(indexdef, ' | ' order by indexname) from pg_indexes "
                  "where schemaname = 'public' and tablename in ('support_tickets', 'support_ticket_messages')"),
         "CREATE INDEX idx_support_ticket_messages_ticket_created ON public.support_ticket_messages USING btree (ticket_id, created_at) | "
         "CREATE INDEX idx_support_tickets_status_updated ON public.support_tickets USING btree (status, updated_at DESC) | "
         "CREATE INDEX idx_support_tickets_user_created ON public.support_tickets USING btree (user_id, created_at DESC) | "
         "CREATE UNIQUE INDEX support_ticket_messages_pkey ON public.support_ticket_messages USING btree (id) | "
         "CREATE UNIQUE INDEX support_tickets_pkey ON public.support_tickets USING btree (id)")
    r.ok("050: one user trigger, trg_support_tickets_updated_at, BEFORE UPDATE FOR EACH ROW calling public.set_updated_at()",
         one(cur, "select string_agg(tgname || ':' || (tgfoid = 'public.set_updated_at()'::regprocedure) || ':' "
                  "|| (tgtype & 1 = 1) || ':' || (tgtype & 2 = 2) || ':' || (tgtype & 16 = 16), ',') "
                  "from pg_trigger where not tgisinternal and tgrelid in ('public.support_tickets'::regclass, "
                  "'public.support_ticket_messages'::regclass)"),
         "trg_support_tickets_updated_at:true:true:true:true")
    r.ok("050: RLS enabled (not forced), no policies, on both tables",
         one(cur, "select string_agg(relname || ':' || relrowsecurity || ':' || relforcerowsecurity || ':' "
                  "|| (select count(*) from pg_policy where polrelid = c.oid), ',' order by relname) from pg_class c "
                  "where oid in ('public.support_tickets'::regclass, 'public.support_ticket_messages'::regclass)"),
         "support_ticket_messages:true:false:0,support_tickets:true:false:0")
    privs = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")
    r.ok("050 grants: PUBLIC/anon/authenticated nothing; service_role tickets S/I/U/D, messages S/I (despite ALL default privileges)",
         ({f"{role}@{t.split('.')[1]}": [p for p in privs if one(cur, f"select has_table_privilege('{role}', '{t}', '{p}')")]
           for role in ("anon", "authenticated", "service_role") for t in (tk, ms)},
          one(cur, "select count(*) from information_schema.role_table_grants where table_schema = 'public' "
                   "and table_name in ('support_tickets', 'support_ticket_messages') and grantee = 'PUBLIC'")),
         ({"anon@support_tickets": [], "anon@support_ticket_messages": [],
           "authenticated@support_tickets": [], "authenticated@support_ticket_messages": [],
           "service_role@support_tickets": ["SELECT", "INSERT", "UPDATE", "DELETE"],
           "service_role@support_ticket_messages": ["SELECT", "INSERT"]}, 0))

    tins = f"INSERT INTO {tk} (user_id, subject, category{{extra_cols}}) VALUES ({{user}}, {{subject}}, {{category}}{{extra}})"

    def ticket(user="'st-user-a'", subject="'Billing question'", category="'billing'", **extra):
        return tins.format(user=user, subject=subject, category=category,
                           extra_cols="".join(f", {k}" for k in extra), extra="".join(f", {v}" for v in extra.values()))

    r.ok("050: category accepts the six specified values, refuses anything else and NULL (23514/23502)",
         [as_pgcode(cur, "service_role", ticket(category=f"'{c}'"))
          for c in ("billing", "api_keys", "models", "playground", "account", "other", "refund", "Billing", "")]
         + [as_pgcode(cur, "service_role", ticket(category="NULL"))],
         ["allowed"] * 6 + ["23514"] * 3 + ["23502"])
    r.ok("050: status accepts open/in_progress/resolved/closed, refuses anything else (23514)",
         [as_pgcode(cur, "service_role", ticket(status=f"'{s}'")) for s in ("open", "in_progress", "resolved", "closed", "pending", "OPEN")],
         ["allowed"] * 4 + ["23514"] * 2)
    r.ok("050: portal accepts llm only",
         [as_pgcode(cur, "service_role", ticket(portal=f"'{p}'")) for p in ("llm", "gpu", "")], ["allowed", "23514", "23514"])
    r.ok("050: subject 3-200 characters (2 and 201 refused, NULL 23502)",
         [as_pgcode(cur, "service_role", ticket(subject=f"repeat('x', {n})")) for n in (2, 3, 200, 201)]
         + [as_pgcode(cur, "service_role", ticket(subject="NULL"))],
         ["23514", "allowed", "allowed", "23514", "23502"])
    r.ok("050: user_id must be an existing profile (23503) and is required (23502)",
         [as_pgcode(cur, "service_role", ticket(user=u)) for u in ("'no-such-user'", "NULL")], ["23503", "23502"])

    cur.execute(ticket() + " RETURNING id, created_at, status, portal, created_at = now(), updated_at = now()")
    row = cur.fetchone()
    tid, created = row[0], row[1]
    r.ok("050: ticket defaults: uuid id, status open, portal llm, created_at and updated_at now()", row[2:], ("open", "llm", True, True))
    mins = f"INSERT INTO {ms} (ticket_id, author_type, author_id, body) VALUES ({{tid}}, {{atype}}, {{aid}}, {{body}})"

    def message(tid=f"'{tid}'", atype="'customer'", aid="'st-user-a'", body="'Hello'"):
        return mins.format(tid=tid, atype=atype, aid=aid, body=body)

    r.ok("050: author_type customer/admin only; author_id 1-128 characters",
         [as_pgcode(cur, "service_role", message(atype=f"'{a}'")) for a in ("customer", "admin", "system", "")]
         + [as_pgcode(cur, "service_role", message(aid=a)) for a in ("''", "repeat('a', 128)", "repeat('a', 129)", "NULL")],
         ["allowed", "allowed", "23514", "23514", "23514", "allowed", "23514", "23502"])
    r.ok("050: body 1-5000 characters (empty and 5001 refused, NULL 23502)",
         [as_pgcode(cur, "service_role", message(body=b)) for b in ("''", "'x'", "repeat('x', 5000)", "repeat('x', 5001)", "NULL")],
         ["23514", "allowed", "allowed", "23514", "23502"])
    r.ok("050: ticket_id must be an existing ticket (23503)",
         as_pgcode(cur, "service_role", message(tid="gen_random_uuid()")), "23503")
    r.ok("050: service_role cannot UPDATE/DELETE/TRUNCATE messages or TRUNCATE tickets; anon/authenticated cannot read or write (42501)",
         [as_pgcode(cur, "service_role", s) for s in (f"UPDATE {ms} SET body = 'x'", f"DELETE FROM {ms}", f"TRUNCATE {ms}", f"TRUNCATE {tk}")]
         + [as_pgcode(cur, role, s) for role in ("anon", "authenticated")
            for s in (f"SELECT 1 FROM {tk}", f"SELECT 1 FROM {ms}", ticket(), message())],
         ["42501"] * 12)

    # Behaviour in rolled-back transactions: the trigger, both cascades.
    cur.execute("BEGIN")
    cur.execute("SET LOCAL ROLE service_role")
    cur.execute(message())
    cur.execute(message(atype="'admin'", aid="'admin-1'", body="'Reply'"))
    r.ok("050: service_role writes a customer and an admin message on one ticket",
         one(cur, f"select string_agg(author_type, ',' order by author_type) from {ms} where ticket_id = '{tid}'"), "admin,customer")
    cur.execute(f"UPDATE {tk} SET updated_at = now() - interval '1 day' WHERE id = '{tid}'")
    r.ok("050: trigger stamps updated_at on UPDATE (an explicit older value is overwritten with now())",
         one(cur, f"select updated_at = now() from {tk} where id = '{tid}'"), True)
    cur.execute(f"UPDATE {tk} SET status = 'in_progress' WHERE id = '{tid}' RETURNING status, updated_at = now(), created_at")
    r.ok("050: status update by service_role works and keeps created_at", cur.fetchone(), ("in_progress", True, created))
    cur.execute(f"DELETE FROM {tk} WHERE id = '{tid}'")
    r.ok("050: service_role deleting a ticket removes its messages (cascade, no DELETE grant on messages needed)",
         (one(cur, f"select count(*) from {tk}"), one(cur, f"select count(*) from {ms}")), (0, 0))
    cur.execute("ROLLBACK")
    cur.execute("BEGIN")
    cur.execute(message())
    cur.execute("DELETE FROM public.profiles WHERE user_id = 'st-user-a'")
    r.ok("050: deleting a profile removes its tickets and their messages (cascade); other profiles untouched",
         (one(cur, f"select count(*) from {tk}"), one(cur, f"select count(*) from {ms}"), one(cur, "select count(*) from public.profiles")),
         (0, 0, 1))
    cur.execute("ROLLBACK")
    r.ok("050: the rolled-back work left one ticket and no messages",
         (one(cur, f"select count(*) from {tk}"), one(cur, f"select count(*) from {ms}")), (1, 0))
    r.ok("050 leaves profiles unchanged", one(cur, "select md5(string_agg(p::text, ',' order by user_id)) from public.profiles p"),
         profiles_before)

    rc, err = srv.psql_file(db, MIGRATIONS / name)
    r.ok("050 re-run is a no-op with data present", (rc, "ERROR" in err, one(cur, f"select count(*) from {tk}")), (0, False, 1))
    cur.execute(rollback_sql(name, "-- Rollback"))
    r.ok("050 rollback: both tables gone, profiles unchanged",
         (one(cur, f"select to_regclass('{tk}') is null and to_regclass('{ms}') is null"),
          one(cur, "select md5(string_agg(p::text, ',' order by user_id)) from public.profiles p")), (True, profiles_before))
    cur.execute(f"CREATE TABLE {tk} (id uuid PRIMARY KEY, subject text NOT NULL)")
    try:
        cur.execute((MIGRATIONS / name).read_text(encoding="utf-8"))
        err = ""
    except psycopg2.Error as e:
        err = str(e)
        cur.execute("ROLLBACK")
    rc, _ = srv.psql_file(db, MIGRATIONS / name)
    r.ok("050 refuses (and changes nothing) when a different support_tickets table exists",
         (rc != 0, "different column list" in err, one(cur, "select count(*) from information_schema.columns "
                                                          "where table_schema = 'public' and table_name = 'support_tickets'"),
          one(cur, f"select to_regclass('{ms}') is null"),
          one(cur, "select count(*) from pg_indexes where indexname like 'idx_support_ticket%'")),
         (True, True, 2, True, 0))
    cur.execute(f"DROP TABLE {tk}")
    rc, err = srv.psql_file(db, MIGRATIONS / name)
    r.ok("050 re-applies after its rollback", (rc, "ERROR" in err, one(cur, marker)), (0, False, True))
    conn.close()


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
        billing_024_029(srv, results)
        wallet_reservations_037(srv, results)
        spend_limit_042(srv, results)
        catalogue_042_043(srv, results)
        capacity_048(srv, results)
        model_health_049(srv, results)
        grants_050_and_marker_038(srv, results)
        coupon_045(srv, results)
        support_tickets_050(srv, results)
        gpu_014_production_shaped(srv, results)
        gpu_014_from_010(srv, results)
        baseline_noop(srv, results, workdir)
        baseline_on_production_schema(srv, results, args.production_schema_dump, workdir)
        pending_on_production_schema(srv, results, args.production_schema_dump)
    finally:
        if not args.keep:
            for name in ("recovery", "016", "017", "tool", "billing", "res037", "limit042", "cat043", "cap048", "mh049", "g050", "cpn045", "st050", "014", "014b", "noop", "prodcopy"):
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

