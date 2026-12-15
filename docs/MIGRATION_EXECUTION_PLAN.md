# Migration execution plan: 000, 007, 008, 013, 014, 015

For the approvers (Anjana, Sathwik, Jyothi, diyal05) and whoever applies the migrations. **Nothing here has been applied.** It is the plan to follow once each migration's approvals are recorded below.

**Rehearsal status (2026-11-30, local PostgreSQL 18 only):**
- `py -3.12 database/scripts/test_migrations.py --production-schema-dump <file>` gives **112 passed, 0 failed, 0 skipped**.
- That includes applying 015, 014, 008, 007 and 013 twice to a copy of **production's exact schema** (from a read-only, schema-only dump), with 4 document rows shaped like production's, and rolling them back.
- The default run, without the dump, gives 84 passed, 0 failed, 2 skipped.

## 1. Approval tracking

| Migration | What it does | Approver(s) | Status | Applied to production |
|---|---|---|---|---|
| `000_baseline_schema.sql` | Recreates the 32 tables and 3 functions no other migration creates | Anjana | **Approved, for new environments only** | **Never.** Production already has all of it. |
| `038_saved_llm_models.sql` | Adds service-role-only persistence for the customer LLM model wishlist | Database owner and LLM portal owner | **Pending approval** | No |
| `007_document_metadata_tenant_isolation.sql` | RAG document isolation columns | Jyothi (RAG owner) and Anjana (database) | **Pending Jyothi** | No |
| `008_routing_decisions.sql` | Routing decision log table | diyal05 (author and owner) and Anjana | **Pending diyal05** | No |
| `013_revoke_public_function_execute.sql` | Removes browser-role EXECUTE on 3 functions; closes default grants | Anjana | **Pending Anjana.** Not in this round's list; included so its status is visible. | No |
| `014_gpu_health_history_cleanup.sql` | GPU Health table: 4 duplicate indexes, status CHECK, `service_role` narrowed | **Anjana and Sathwik (both)** | **Pending both** | No |
| `015_customer_workspace_files_revoke_public.sql` | Browser roles get no privileges on `customer_workspace_files` | Anjana | **Approved by Anjana**, not yet applied | No |
| `016_customer_storage_usage.sql` | Trusted per-customer storage usage from `storage.objects`; 500 MB per-object limit on the customer buckets | Anjana and Jyotirmayee (workspace storage) | **Pending both** (new, 2026-12-01) | No |
| `017_rate_limit_counters.sql` | Shared rate-limit counters for more than one gateway instance | Anjana | **Pending Anjana** (new, 2026-12-01) | No |
| `018_payment_orders.sql` | Paytm payment orders for wallet top-ups | Anjana and the wallet owner | **Pending** (new, 2026-12-01) | No |

**016-018 (ninth pass):** each is new objects only (016 also lowers bucket `file_size_limit` where unset or above 500 MB), idempotent and rehearsed by `database/scripts/test_migrations.py` (sections 1, 1e, 1f). Each file has sections A (pre-check), B (change), C (verify) and D (rollback). Order: 016 before enabling large uploads; 017 before `RATE_LIMIT_STORE=supabase`; 018 before setting `PAYTM_*`. **016 pre-check on production:** confirm the `storage` schema has `objects.metadata->>'size'` and note each bucket's current `file_size_limit` (its rollback restores from that note).

**Review, 2026-12-01 (tenth pass).** Nothing was applied; production was not contacted, so "applied" is as of the last read-only check (2026-11-30).

| Migration | Idempotent | Locks and duration | Data-loss risk | Rollback | Application code that depends on it | Safe to apply after approval? |
|---|---|---|---|---|---|---|
| 007 | Yes (IF NOT EXISTS; constraint added NOT VALID, then validated) | `ALTER TABLE document_metadata` takes ACCESS EXCLUSIVE briefly; 4 rows. **The file sets no `lock_timeout`:** run it with `PGOPTIONS='-c lock_timeout=5s'` | None (rows kept; the 4 documents become `quarantined`) | Its rollback section, only while every row is still `quarantined` with no `uploaded_by_admin_id` | RAG metadata upserts send `visibility`/`uploaded_by_admin_id`; until 007 they fail and fall back to the local SQLite cache | Yes |
| 008 | Yes | New table only; no lock on existing data. No `lock_timeout` (not needed for a new table) | None | `DROP TABLE public.routing_decisions` (**export decisions first**) | `POST /api/v1/recommend` records decisions; the new `GET /api/v1/recommend/decisions` answers **502** until 008 exists | Yes |
| 013 | Yes | Grants only; `lock_timeout = 5s` | None | Its section E | None | Yes |
| 014 | Yes | Drops 4 duplicate indexes and adds a CHECK on an empty table; `lock_timeout = 5s` | None (0 rows; no data change) | Its section D | None (the backend connects as `postgres`) | Yes |
| 015 | Yes | Grants only | None (no-op on production) | None on production | None | Yes (approved) |
| 016 | Yes | New function; `UPDATE storage.buckets` on 5 rows | None | Its section D; restore bucket limits from the pre-check note | **Signed uploads and `register-file` answer 503 until 016**; large workspace uploads (over 8 KB) need it. Direct small uploads do not. | Yes, after the pre-check |
| 017 | Yes | New table and function | None | Its section D | Only with `RATE_LIMIT_STORE=supabase` (otherwise unused; with it but without 017, each instance falls back to its own limits) | Yes |
| 018 | Yes | New table | None while empty | Its section D (**export rows first once used**) | Only the Paytm endpoints (off until `PAYTM_*` is set) | Yes, but not needed until payments are enabled |

**How to run any of them, after approval:** `PGOPTIONS='-c lock_timeout=5s' psql "$URL" -v ON_ERROR_STOP=1 -f <file>`, then the file's section C verification queries. Each file's section A is the read-only pre-check.

**Application check on a migrated database (eleventh pass):** build a disposable local database from `database/migrations` (000 → 018), then run `INFERXE_TEST_DATABASE_URL="postgresql://postgres@127.0.0.1:<port>/<db>?sslmode=disable" py -3.12 -m pytest backend/notifications/tests`. Result 2026-12-01: 339 passed, 0 failed, 25 skipped (including the 018 payment-order/wallet test). `backend/notifications/tests/live_db_guard.py` refuses production and non-local hosts.

**Rule:** apply a migration only when every approver in its row is marked approved, here and in `database/migrations/MIGRATIONS.md`, with a date. Record the application time and the person in the same row.

## 2. Dependencies

| Migration | Needs | Independent of the others? |
|---|---|---|
| 007 | `document_metadata` (003) with `organization_id uuid`: present in production | Yes |
| 008 | `profiles`, `organizations`, `api_keys` (`id uuid`): present in production | Yes |
| 013 | The 3 functions: present | Yes |
| 014 | `gpu_health_history` (ORM-created, 010 indexes): present | Yes |
| 015 | `customer_workspace_files` (009): present | Yes |

They don't depend on each other, so any order works. **Recommended order:** 015, then 014, 008, 007, then 013. That's lowest risk first; it is also the order the rehearsal used.

## 3. Common prerequisites and commands

**The operator's shell holds the connection strings; they never go into the repository or a log.**
- `INFERXE_PROD_DB_URL`: Supabase **session pooler or direct** connection (port 5432), with `?sslmode=require`. Don't use the transaction pooler (6543): session `SET` commands would not hold.
- `INFERXE_STAGING_DB_URL`: a staging project, if one exists. Otherwise the local rehearsal (step 2 below) is the staging test.

**Before any production run:**
1. **Approvals** recorded (section 1).
2. **Local rehearsal on production's exact schema:**
   ```
   pg_dump --schema-only --schema=public --no-owner --no-comments "$INFERXE_PROD_DB_URL" -f prod_schema.sql
   py -3.12 database/scripts/test_migrations.py --production-schema-dump prod_schema.sql
   ```
   - **Expected:** `112 passed, 0 failed, 0 skipped`, exit code 0.
   - `pg_dump` only reads, and `--schema-only` copies no data. Keep `prod_schema.sql` outside the repository.
3. **Staging, if available:**
   ```
   psql "$INFERXE_STAGING_DB_URL" -X -v ON_ERROR_STOP=1 -c "SET lock_timeout = '5s'" -f database/migrations/<file>
   ```
   Run it twice; the second run must also succeed. Then run the migration's verification SQL below.
4. **Backups:**
   - Check that Supabase's own backups are on (Dashboard → Database → Backups), and note the latest backup or point-in-time-recovery time.
   - Then take the targeted dumps listed in each migration's section into `C:\Users\anjana\inferxe-backups\pre-migration-<yyyymmdd>\`, which is never committed.
5. **No service restart is needed:** none of these migrations requires one. Do not start services against production for testing; the notifications service changes the schema at startup.

**Production apply command** (one file per run; stop at the first error):
```
psql "$INFERXE_PROD_DB_URL" -X -v ON_ERROR_STOP=1 -c "SET lock_timeout = '5s'" -f database/migrations/<file>
```

## 4. Migration 015: `customer_workspace_files` privileges (approved by Anjana)

| | |
|---|---|
| **Affects** | Privileges on `public.customer_workspace_files` (REVOKE from `PUBLIC`/`anon`/`authenticated`, GRANT ALL to `service_role`); RLS enabled. No data, columns, indexes, policies or functions. |
| **Production effect** | **None (no-op).** Production already has no browser-role grants (read-only check, 2026-11-30). It matters for new environments, where 009 leaves Supabase's default grants. |
| **Application changes** | None. The workspace API (`backend/api/supabaseApi.js`) uses the service-role client. |
| **Locks / duration** | Privilege change on a 0-row table; instant |

**Pre-check** (read-only). Expected: `postgres` and `service_role` only.
```sql
SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type)
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public' AND table_name = 'customer_workspace_files' GROUP BY grantee;
```

**Backup:** save the pre-check output (it is the complete prior state).

**Apply:** the production apply command with `015_customer_workspace_files_revoke_public.sql`.

**Verify:**
```sql
SELECT has_table_privilege('anon', 'public.customer_workspace_files', 'SELECT') AS anon_select,
       has_table_privilege('authenticated', 'public.customer_workspace_files', 'SELECT') AS auth_select,
       has_table_privilege('service_role', 'public.customer_workspace_files', 'SELECT') AS service_select;
-- expected: false, false, true; grants identical to the pre-check output
```

**Rollback:** none on production. The file's rollback adds browser-role grants, which production never had, so **never run it on production**. In a new environment it restores Supabase's defaults.

## 5. Migration 014: GPU Health table cleanup (needs Anjana and Sathwik)

| | |
|---|---|
| **Affects** | `public.gpu_health_history`. **Drops indexes** `idx_gpu_health_created`, `ix_gpu_health_history_gpu_id`, `idx_gpu_health_status` and `ix_gpu_health_history_health_status`. **Keeps** the pkey, `idx_gpu_health_history_gpu_created`, `idx_gpu_health_history_status` and `ix_gpu_health_history_created_at` (created if missing). **Adds** the CHECK `gpu_health_history_health_status_check` (5 `HealthStatus` values). **Privileges:** `service_role` goes from all 7 to `SELECT, INSERT`; `PUBLIC`/`anon`/`authenticated` get none. RLS stays enabled. The existing policy and all columns are unchanged. No functions. |
| **Production state** | 0 rows, 8 indexes, no CHECK (read-only, 2026-11-30) |
| **Application changes** | None. `GpuHealthService` only inserts and reads, and only writes the 5 statuses. The Python backend connects as `postgres`, so narrowing `service_role` affects only PostgREST. If a retention job is added later, grant `DELETE` again. Sathwik's separate service patch (`docs/proposals/gpu-health-local-only-schema.patch`) is independent. |
| **Locks / duration** | One transaction with `lock_timeout = 5s`; instant on 0 rows |

**Pre-check** (read-only):
```sql
SELECT count(*) AS rows,
       count(*) FILTER (WHERE health_status NOT IN ('healthy','warning','critical','unknown','unavailable')) AS bad_status
  FROM public.gpu_health_history;                                                         -- expected: 0, 0
SELECT indexrelname FROM pg_stat_user_indexes WHERE relname = 'gpu_health_history' ORDER BY 1;  -- expected: the 8 listed above
```

**Backup:**
```
pg_dump --format=custom --table=public.gpu_health_history "$INFERXE_PROD_DB_URL" -f backup_014_gpu_health_history.dump
```

**Apply:** `014_gpu_health_history_cleanup.sql`.

**Verify:**
```sql
SELECT indexrelname FROM pg_stat_user_indexes WHERE relname = 'gpu_health_history' ORDER BY 1;
-- expected: gpu_health_history_pkey, idx_gpu_health_history_gpu_created, idx_gpu_health_history_status, ix_gpu_health_history_created_at
SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
 WHERE table_schema = 'public' AND table_name = 'gpu_health_history' GROUP BY grantee;
-- expected: postgres all 7; service_role INSERT,SELECT
SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'gpu_health_history_health_status_check';
-- expected: CHECK (health_status = ANY (ARRAY['healthy', 'warning', 'critical', 'unknown', 'unavailable']))
```

**Rollback:** the file's section D. It recreates the 4 indexes, restores `service_role`'s privileges and drops the CHECK.
- **Safe at any time:** it changes no data, and rows added since are kept.
- Rehearsed on production's schema: 8 indexes back.

## 6. Migration 008: `routing_decisions` (needs diyal05)

| | |
|---|---|
| **Affects** | **New table** `public.routing_decisions`. Foreign keys: `user_id` → `profiles` (on delete cascade), `organization_id` → `organizations` (set null), `api_key_id` → `api_keys` (set null). CHECK on `mode` (`cost`/`speed`/`balanced`). **New index** `idx_routing_decisions_user_created`. **Privileges:** `service_role` gets `SELECT, INSERT`; browser roles get none. **RLS** enabled, plus policy "Service role access on routing_decisions". No existing table, data or function changes. |
| **Production state** | The table does not exist. `POST /api/v1/recommend` answers, but its `record_routing_decision` call fails (logged) and the response has `decision_id: null`. |
| **Application changes** | None needed. After 008, `/recommend` records each decision and returns a `decision_id`. The modes in `backend/inference/routing.py` (`ROUTING_MODES`) match the CHECK. **Later:** the table grows by one row per request, so plan retention if traffic grows. |
| **Locks / duration** | Creating a table only takes brief locks on the referenced tables (for the foreign keys); instant |

**Pre-check** (read-only):
```sql
SELECT to_regclass('public.routing_decisions');                               -- expected: NULL
SELECT data_type FROM information_schema.columns
 WHERE table_schema = 'public' AND table_name = 'api_keys' AND column_name = 'id';  -- expected: uuid
```

**Backup:** nothing to back up; the table doesn't exist. Keep the pre-check output.

**Apply:** `008_routing_decisions.sql`.

**Verify:**
```sql
SELECT relrowsecurity FROM pg_class WHERE oid = 'public.routing_decisions'::regclass;          -- expected: true
SELECT has_table_privilege('anon', 'public.routing_decisions', 'SELECT'),
       has_table_privilege('service_role', 'public.routing_decisions', 'INSERT');              -- expected: false, true
SELECT policyname FROM pg_policies WHERE tablename = 'routing_decisions';                       -- expected: the service-role policy
```
**Then, functionally:** one `POST /api/v1/recommend` with a test API key returns a non-null `decision_id`.

**Rollback:** `DROP TABLE IF EXISTS public.routing_decisions;` (the file has no rollback section).
- **Safe only if the recorded decisions can be lost.** Export them first:
  ```
  psql "$INFERXE_PROD_DB_URL" -c "\copy public.routing_decisions TO 'routing_decisions_backup.csv' CSV HEADER"
  ```
- The application tolerates the missing table: `/recommend` goes back to `decision_id: null`.

## 7. Migration 007: RAG document isolation (needs Jyothi)

| | |
|---|---|
| **Affects** | `public.document_metadata`. **New columns:** `visibility TEXT NOT NULL DEFAULT 'quarantined'` and `uploaded_by_admin_id TEXT`. **New CHECKs:** `document_metadata_visibility_check` (`public`/`organization`/`quarantined`) and `document_metadata_org_visibility_check` (an organization document must name its organization). **New index** `idx_doc_metadata_org_visibility`. Privileges, RLS, policies and functions are unchanged. |
| **Production state** | 4 rows, all `status = 'reindexed'`, `organization_id` NULL. The two columns are missing (read-only, 2026-11-30). |
| **Locks / duration** | `ADD COLUMN ... DEFAULT` with a constant is metadata-only on PostgreSQL 11+. The brief exclusive lock is bounded by `lock_timeout = 5s` from the apply command. 4 rows: instant. |

### Impact on the four existing RAG documents

| | Today (without 007) | After 007 |
|---|---|---|
| **Their rows** | 4 rows, status `reindexed`, no organization | **Unchanged**, with `visibility = 'quarantined'` and `uploaded_by_admin_id` NULL added. Nothing is deleted or rewritten (rehearsed: the same 4 rows, same status). |
| **Customer document list** (`GET` documents as a customer, `restricted=True`) | Already **not shown**. The query filters on `visibility`, which doesn't exist, so it errors and falls back to the service's local SQLite cache. | **Not shown.** Customers see only `visibility = 'organization'` documents of their own organization. |
| **Admin document list** | Shown | **Still shown**, now marked `quarantined` |
| **Chatbot answers** | Retrieval filters on the vectors' own metadata in the vector store, not on this table | **Unchanged by 007** |
| **New admin uploads** | Their Supabase metadata write **fails** (it sends the two columns) and falls back to the local SQLite cache, which a Render restart wipes | **Saved in Supabase** |

**Decision for Jyothi:** the 4 documents stay hidden from customers, as they effectively are today. To make any of them available, an admin re-uploads it as `public` or `organization`, which tags its vectors too. Please confirm this, or say which of the 4 should be re-uploaded first. A re-upload creates a new row; the quarantined one can stay as an audit record.

| | |
|---|---|
| **Application changes** | None required. Admin uploads and customer listings start using Supabase instead of the local cache. |

**Pre-check** (read-only):
```sql
SELECT count(*), count(*) FILTER (WHERE organization_id IS NOT NULL) FROM public.document_metadata;  -- expected: 4, 0
SELECT status, count(*) FROM public.document_metadata GROUP BY 1;                                  -- expected: reindexed 4
SELECT column_name FROM information_schema.columns WHERE table_name = 'document_metadata'
   AND column_name IN ('visibility', 'uploaded_by_admin_id');                                      -- expected: none
```

**Backup:**
```
pg_dump --format=custom --table=public.document_metadata "$INFERXE_PROD_DB_URL" -f backup_007_document_metadata.dump
```

**Apply:** `007_document_metadata_tenant_isolation.sql`.

**Verify:**
```sql
SELECT visibility, count(*) FROM public.document_metadata GROUP BY 1;                -- expected: quarantined 4
SELECT conname FROM pg_constraint WHERE conrelid = 'public.document_metadata'::regclass AND conname LIKE '%visibility%';
-- expected: document_metadata_org_visibility_check, document_metadata_visibility_check
SELECT indexname FROM pg_indexes WHERE indexname = 'idx_doc_metadata_org_visibility';  -- expected: 1 row
```
**Then:** one admin test upload. Its row appears in Supabase with the chosen visibility.

**Rollback:** the file's rollback section. It drops the index, both CHECKs and both columns; the rows themselves stay.
- **Safe only while every row is still `quarantined` and `uploaded_by_admin_id` is NULL**, that is, before any isolated upload:
  ```sql
  SELECT count(*) FROM public.document_metadata
   WHERE visibility <> 'quarantined' OR uploaded_by_admin_id IS NOT NULL;   -- must be 0 to roll back without losing information
  ```
- After isolated uploads exist, rolling back erases their visibility and organization scoping, and Supabase metadata writes start failing again. **Export first** (`\copy` of those rows) and get Jyothi's agreement.
- Rehearsed on production's schema: the 4 rows survive the rollback.

## 8. Migration 013: function grants (pending Anjana; not in this round)

- **Affects:**
  - EXECUTE on `admin_set_customer_plan`, `bump_admin_session_version` and `set_updated_at` is revoked from `PUBLIC`/`anon`/`authenticated` and kept for `service_role`;
  - the default privileges for future functions are closed.
- **No tables or data.**
- **Application changes:** none. The only application caller, `backend/api/adminCustomersApi.js`, uses the service-role client.
- **Pre-check, apply, verify and rollback:** sections A–E of the file. The rollback restores production's exact grants (rehearsed).

## 9. Migration 000: new environments only

`000_baseline_schema.sql` is approved for **new environments only**.
- **Never run it on production.** It is idempotent, and running it against a copy of production's schema changed nothing, but production doesn't need it, and it would `CREATE OR REPLACE` three functions.
- **For a new environment,** follow `docs/DATABASE_RECOVERY_CHECKLIST.md` section B. Its rollback drops every table it created, so use it **only in a scratch environment**.

## 10. Recovery if a production migration goes wrong

1. **Stop:** `ON_ERROR_STOP` and the files' own transactions mean a failed file leaves no partial change (except 012, which isn't part of this plan). Rerun the pre-check to confirm.
2. **If the migration completed but the application misbehaves,** run that migration's rollback (sections 4–8), only if its "safe when" condition holds.
3. **If data was lost** (not expected from any of these files), restore the targeted dump into a scratch database first and copy back only the affected rows:
   ```
   pg_restore --data-only --table=<table> -d <scratch db> backup_<nnn>_<table>.dump
   ```
4. **Last resort:** Supabase point-in-time recovery to the time noted in prerequisite 4. That affects the whole database, so it's Anjana's decision.

## 11. Outstanding approvals

| Who | For | Blocking |
|---|---|---|
| **Jyothi** | 007, including the decision on the 4 documents (section 7) | 007 |
| **diyal05** | 008 | 008 |
| **Anjana and Sathwik** | 014 (both required) | 014 |
| **Anjana** | 013 | 013 |
| — | 015 is approved: ready to apply in the next window, using section 4 | — |
| — | 000 is approved for new environments only | — |
