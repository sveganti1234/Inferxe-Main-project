# Database recovery checklist

For whoever rebuilds the Inferxe database: a new environment (staging, a new Supabase project), or recovery after losing schema. It is not for routine production changes; those follow each migration's own pre-check, change, verify and rollback sections, plus `database/migrations/MIGRATIONS.md`.

**What's verified (2026-11-30, local PostgreSQL 18 only):**
- **Rebuild matches production:** a database built from these files matched production's schema on 319 statements. Every remaining difference is listed under "Known differences".
- **Automated suite** (`py -3.12 database/scripts/test_migrations.py`, section F): **84 passed, 0 failed, 2 skipped**. The two skips are the optional production-schema sections 5 and 6. It includes the original 60 recovery checks unchanged, plus migration 014 on both table shapes, baseline idempotency, and new end-state checks.
- **With `--production-schema-dump`: 112 passed, 0 failed, 0 skipped.**
  - `000` run against a copy of production's schema changed nothing (343 of 343 statements identical).
  - The pending migrations 015, 014, 008, 007 and 013 apply twice to that copy and roll back. This includes the 4 production-shaped documents becoming `quarantined` and surviving the rollback.
- **Production runs follow `docs/MIGRATION_EXECUTION_PLAN.md`:** approvals, backups, commands, verification and rollback safety per migration.

## A. Before you start

1. **Confirm the target is not production.** The Supabase project reference in the connection string must be the new one. Production has every object already and must never be the target of this procedure.
2. **Back up the target** if it holds anything: `pg_dump --format=custom` of the whole database, kept off the machine.
3. **Check the prerequisites:**
   - PostgreSQL 15 or later (Supabase uses 17), with `gen_random_uuid()`.
   - Supabase roles `anon`, `authenticated` and `service_role`. Any Supabase project has them; on plain PostgreSQL, create them as `NOLOGIN`, with `BYPASSRLS` on `service_role`.
4. **Use `psql -v ON_ERROR_STOP=1`,** one file at a time, and stop at the first error.

## B. Build order

Run as the database owner (`postgres` on Supabase).

| Step | File | Notes |
|---|---|---|
| 1 | `000_baseline_schema.sql` | 32 tables plus 3 functions that no other migration creates. Idempotent. |
| 2 | `003_supabase_rag_tables.sql` | |
| 3 | `004_admin_users_role_and_sessions.sql` | **Data step:** it promotes one specific existing admin (`admin@inferxe.com`, fixed id) to superadmin, and **fails if that row doesn't exist**. In a new environment, seed the first superadmin through the application's admin bootstrap instead, and skip this file: its schema parts are already in 000. |
| 4 | `004_deployment_currency_and_customer_plans.sql` | |
| 5 | `004_extend_profiles_customer_management.sql` | |
| 6 | `004_notifications_wallet_indexes.sql` | |
| 7 | `005_admin_customer_plan_audit.sql` | |
| 8 | `005_supabase_access_pattern_indexes.sql` | |
| 9 | `006_enable_rls_service_only_tables.sql` | |
| 10 | `007_document_metadata_tenant_isolation.sql` | **Not applied in production.** In a new environment, apply it; it is required by the RAG code. |
| 11 | `008_routing_decisions.sql` | **Not applied in production.** Apply in a new environment. |
| 12 | `009_deployment_provider_instances.sql` | Runs before the other 009 |
| 13 | `009_customer_workspace_files.sql` | |
| 14 | `010_gpu_health_history.sql` | |
| 15 | `011_reenable_rls_backend_tables.sql` | |
| 16 | `012_deployments_access_indexes.sql` | Uses `CREATE INDEX CONCURRENTLY`: run it **outside a transaction** (plain `psql -f` does that) |
| 17 | `013_revoke_public_function_execute.sql` | Production: pending Anjana. Apply in a new environment. |
| 18 | `014_gpu_health_history_cleanup.sql` | Production: pending Anjana **and** Sathwik. Apply in a new environment. |
| 19 | `015_customer_workspace_files_revoke_public.sql` | Production: **approved by Anjana**, not yet applied (no-op there). Apply in a new environment. |
| 20 | `016_customer_storage_usage.sql` | Production: pending Anjana and Jyotirmayee. The bucket limit step runs only where the `storage` schema exists. |
| 21 | `017_rate_limit_counters.sql` | Production: pending Anjana. |
| 22 | `018_payment_orders.sql` | Production: pending Anjana and the wallet owner. |
| 23 | `backend/sql/001_make_profile_avatars_private.sql` | Supabase Storage only; skip on plain PostgreSQL |

The files after step 22 (013_persistent_storage_volumes through 050, including `021_llm_health_check_history.sql`, without the reserved 047; 050, which narrows 021's grants, is applied to inferxe_Development only, since 2026-12-25) follow in the order of `database/migrations/MIGRATIONS.md`. `APPLIED` + `PROPOSED` in `database/scripts/test_migrations.py` is that full chain, and section F runs it.

Then create the Storage buckets, in the Supabase dashboard or through the API: `profile-avatars` (private, 2 MiB, PNG/JPEG/WebP), `notebook-files`, `inference-outputs`, `model-artifacts` and `workspace-files`. The settings are in `docs/DATABASE_OPTIMIZATION_REPORT.md`.

## C. Verify

```sql
-- every public table has RLS, and the browser roles hold no table privileges
SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity;                      -- expect no rows
SELECT table_name, grantee FROM information_schema.role_table_grants
 WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated');                      -- expect no rows
-- the browser roles cannot execute our functions
SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
   AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));  -- expect no rows
                                                                    -- (on Supabase with automatic RLS on: rls_auto_enable(), see E)
SELECT count(*) FROM pg_tables WHERE schemaname = 'public';                                    -- expect 37
```

Then start only the services you need, pointed at the new database, never at production. The notifications service's startup `init_db()` finds its tables already present.

## D. Rollback, per file (new environments only)

Newest first. Each file's own rollback section is authoritative; the recovery test ran these.

| File | Rollback |
|---|---|
| 018 | Its section D (`DROP TABLE public.payment_orders`). **Export the rows first once real payments exist.** |
| 017 | Its section D (drops the function and the counters table; set `RATE_LIMIT_STORE` back to memory first) |
| 016 | Its section D (drops the function; restore bucket limits from the pre-check). Signed uploads then answer 503. |
| 015 | Its section D (restores Supabase's default grants) |
| 014 | Its section D (restores the 4 dropped indexes, `service_role`'s privileges, and removes the CHECK) |
| 013 | Its section E (restores the function grants found in production) |
| 012 | `DROP INDEX CONCURRENTLY IF EXISTS public.deployments_user_created_idx;` |
| 008 | `DROP TABLE IF EXISTS public.routing_decisions;` **Destroys its rows.** The file has no rollback section. |
| 007 | Its rollback section (drops the two columns, two constraints and the index) |
| 000 | The `DROP` list in its header. **Destroys every table and its data.** Only for a scratch environment. |

The rollbacks for 003–006 and 009–011 are in `docs/MIGRATION_EXECUTION_CHECKLIST.md`. The RLS lockdowns are deliberately not rolled back.

## E. Known differences between a rebuilt database and production (2026-11-30)

| Object | Production | Rebuilt | Resolution |
|---|---|---|---|
| `gpu_health_history` | Made by the ORM: `varchar`/`json`, no defaults, 8 indexes | Made by 010: `text`/`jsonb`, defaults, CHECK | Both work with the code. 014 brings the indexes and CHECK into line. |
| `admin_set_customer_plan` | `anon`/`authenticated` can execute it | They cannot (005 revokes it) | 013 fixes production |
| `customer_workspace_files` | No browser-role grants | Granted (009 has no revoke) | 015 fixes new environments |
| `document_metadata.visibility`, `uploaded_by_admin_id` and `routing_decisions` | Missing | Present | 007 and 008 are pending approval for production |
| Supabase platform default privileges (`supabase_admin`) | Present | n/a | Platform configuration, not migrations |
| Event trigger `ensure_rls` and its function `public.rls_auto_enable()` (seen on inferxe_Development, 2026-12-24) | Not checked | Absent | Supabase-side setting (owner `postgres`; most likely the dashboard's automatic RLS option), not a migration. On `CREATE TABLE`, `CREATE TABLE AS` and `SELECT INTO` in `public` it turns RLS on; on failure it only logs. The function is `SECURITY DEFINER`, `RETURNS event_trigger`, `search_path=pg_catalog`, with the default EXECUTE grant: it cannot be called directly, so that grant does nothing. Turn the same option on in a new Supabase environment to match Development. Every migration enables RLS itself, so nothing depends on it. |

## F. Automated test suite

**Run it from the repository root:**

```
py -3.12 database/scripts/test_migrations.py
```

Use any Python 3.10+ with the backend dependencies; on Linux or macOS, `python3`.

**Prerequisites:**
- PostgreSQL 15 or later **client and server binaries**: `psql`, `pg_dump`, `initdb` and `pg_ctl`. They are found through `--pg-bin <dir>`, the `PG_BIN` variable, `PATH`, or (on Windows) `C:\Program Files\PostgreSQL\<version>\bin`.
- No running PostgreSQL service and no password are needed.
- The backend's Python packages: `pip install -r backend/requirements.txt`. The suite uses psycopg2 and SQLAlchemy, and imports the GPU Health service for the 014 checks.

**What it does:**
- Creates a **temporary PostgreSQL cluster** in a new temporary directory, with trust authentication, listening only on `127.0.0.1` on a free port.
- Runs every check, then stops the cluster and deletes the directory.
- `--keep` leaves it running for inspection; the path is printed.
- `--port N` (with `--host`, `--user`) uses an existing **local** server instead.

**Why it cannot reach production:**
- Any host other than `127.0.0.1`, `localhost` or `::1` is refused. After connecting, the server's own address must also be loopback.
- It never reads `.env` files. As a `test_*.py` script it runs under `backend/isolation_guard.py`, which clears `DATABASE_URL`, `SUPABASE_*` and the other credentials, and limits Python's network access to loopback.
- Child processes get no inherited `PG*` variables.
- It creates and drops only databases named `inferxe_migtest_*`.

**What it checks:**

| Section | Checks |
|---|---|
| 1. Recovery | `000` plus every applied migration plus the proposed 007, 008, 013, 014 and 015, all applied **twice** on a fresh database set up like a Supabase project. 004's data step gets a local placeholder admin row first. **End state:** 39 tables (37 + `rate_limit_counters` and `payment_orders` from 017 and 018, ninth pass), RLS everywhere, no browser-role grants or function EXECUTE, 007 columns, 014 indexes, the 3 baseline functions and the 12 production triggers, `service_role` keeps EXECUTE, new functions are closed (013). **Behaviour** as each role: the trigger fires, and the 007, 008, 013 and 015 rules hold. **Rollbacks** of 015, 014, 013, 007 and 008, each verified, using the commented rollback text in each file exactly as an operator would copy it. |
| 2. 014 on a production-shaped table | Table created by the ORM, as in production: 8 indexes and all 7 privileges reproduced. Two runs. Grants. The real `GpuHealthService` reads history as `service_role`. UPDATE refused. Bad status rejected. Exact rollback. |
| 3. 014 on a table made by 010 | Two runs, one CHECK, the 4 expected indexes, grants |
| 4. Baseline is a no-op | `000` run again on a fully migrated database: `pg_dump` before and after is identical |
| 5. Baseline against production's schema (optional) | `--production-schema-dump FILE`: a read-only `pg_dump --schema-only --schema=public --no-owner --no-comments` of production, made separately. The dump must restore cleanly, which is checked so this test can't pass on an empty schema, and then `000` must change nothing. **Skipped** when no file is given. |
| 6. Pending migrations on production's schema (optional, same file) | 015, 014, 008, 007 and 013 applied twice to that copy, with 4 document rows shaped like production's (status `reindexed`, no organization). Checked: 015 is a no-op; 014 takes the 8 indexes to 4 and narrows `service_role`; 008 accepts a known profile and rejects an unknown one; 007 marks the 4 documents `quarantined` with other columns untouched, and none appear in the customer listing query; 013 revokes anon EXECUTE. Then the production rollbacks: the documents survive, there are 8 indexes again, and anon EXECUTE is restored exactly. **Skipped** without the file. |

**Results on 2026-11-30:** default run **84 passed, 0 failed, 2 skipped** in about 40 s. With the production schema dump, **112 passed, 0 failed, 0 skipped**.

**Where the original 60 checks are:** in section 1, the 38 "run 1/run 2" application checks, then the 6 original end-state checks, 7 behaviour checks and 9 rollback checks. Their assertions are unchanged from the scratchpad version. The 014 "rollback removes the CHECK" check now fails explicitly instead of crashing.

**Added when moving into the repository:**
- 4 end-state checks: the 3 baseline functions, the 12 production triggers, `service_role` keeping EXECUTE, and new functions staying closed (013);
- section 4;
- the restore check in section 5;
- section 6.

**When to run it:** before proposing any migration, after editing one, and before applying anything to production. A failing check means the change is not ready.

## G. Production rules (repeat)

- Read-only access only: force the session read-only (`set_session(readonly=True)`). A startup option is ignored by the Supabase pooler.
- No migration runs on production without the database owner's approval and the table owner's approval, and each file's pre-check comes first.
- Never run `000_baseline_schema.sql` or any rollback that drops tables against production.
