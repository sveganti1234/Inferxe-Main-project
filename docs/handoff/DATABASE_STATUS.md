# Database work status (2026-12-17)

Owner: Anjana (database). The four levels below are kept separate on purpose: nothing at a level is claimed unless it was actually run there.

## 1. Local implementation (database files committed on `development` 2026-12-17; app changes still uncommitted)

| Area | Where | State |
|---|---|---|
| Provider operational status, one-way legacy mirror, IXP01, owner FK RESTRICT | `042_provider_operational_status.sql` | written, with rollback |
| Listing source, listing guard IXP02/IXP03, provider FK RESTRICT, `customer_gpu_catalog` (security_invoker, service_role SELECT only) | `043_gpu_catalogue_listing_source.sql` | written, with rollback |
| Deployment orders completed/cancelled inside settle/release, orders locked first, IXO01 | `044_gpu_order_projection.sql` | written, with rollback |
| Atomic coupon reservation with limits on database time, attach/release, fail closed | `045_coupon_reserve.sql` | written, with rollback |
| 022 marker counts 022's own 23 index names (039/040's extra `idx_*_fk` indexes no longer flip it) | `database/scripts/migrate.py`, test in `test_migrations.py` | done |
| 038 (both files), 039, 040, 041, 042–045 registered with dependencies | `patches/post-merge-registry.patch` | waits for the merge: 038–041 exist only on `origin/development` |
| Order cancel/refund state machine, deployment-linked orders 409, retired gateway GPU checkout 410 | notifications service/router, `supabaseApi.js` | done |
| Merge plan, post-merge fixes | `MERGE_PLAN.md`, `patches/post-merge-frontend.patch` | done, not run |
| Read-only dev verification | `DEV_READONLY_VERIFICATION.sql` | written; **not yet run on dev** (see 4) |

Dependencies:
- 042 needs 039 and 040.
- 043 needs 042.
- 044 and 045 need `038_gpu_prepaid_billing_and_coupons`.

Apply order on dev: 038 GPU prepaid (if absent), 045, 044, 042 together with Diya's route change, then 043.

## 2. Automated tests (local, 2026-12-17)

| Suite | Result |
|---|---|
| `py -3.12 database/scripts/test_migrations.py` (this branch) | 380 passed, 0 failed, 2 skipped |
| `npm --prefix backend test` | 309 passed, 0 failed, 13 skipped |
| notifications pytest, live tests excluded | 401 passed, 0 failed |
| frontend vitest / `tsc -b` (earlier today, same code) | 744 passed / 0 errors |
| Python prepaid patch (scratch export of upstream) | 69/69; whole `inference/tests`: same 6 failures as unmodified upstream |

## 3. Local PostgreSQL migration verification (throwaway clusters only)

- **Simulated post-merge tree.** Upstream migrations plus 042–045, local `migrate.py`/`test_migrations.py`, the trimmed registry patch and local 021: **503 passed, 0 failed, 2 skipped**. §1j covers:
  - 042–045 on existing data, then rerun as a no-op;
  - IXP01–03, IXO01, IXC01–06;
  - RESTRICT FKs;
  - catalogue eligibility;
  - settle/release projection and idempotency;
  - no deadlock between cancel and settle;
  - 8-way coupon concurrency;
  - rollback sections, then reapply.
- **Local restore of the 2026-12-16 dev schema dump.** 038 GPU prepaid + 042–045 apply, and apply again without error. `DEV_READONLY_VERIFICATION.sql` runs on it; the only 2 errors are the expected ones for 038 objects that schema lacks.
- **Security review of the full chain** (56 files, Supabase-style roles):
  - every SECURITY DEFINER function pins `search_path`;
  - RLS is on for every public table;
  - `anon`/`authenticated` hold no table privileges and can execute no application function (only pgcrypto built-ins in the local baseline);
  - all three views use `security_invoker`;
  - every table has a primary key, and every foreign key has a leading index.
- **Delete rules:**
  - RESTRICT on money and ownership links (wallets, reservations, transactions, coupons, listings → providers, providers → owners);
  - SET NULL on informational links;
  - CASCADE only on `deployment_events` (approved 2026-12-16).

## 4. Development Supabase verification: NOT DONE

Attempted 2026-12-17 with one guarded read-only session. The guard confirmed the target is project `iohvfpiadlonhyvkoohz`, not a listed production host. Four attempts over about 5 minutes were refused with `EMAXCONNSESSION` (session pooler `pool_size: 15` full). This machine held 3 of the 15 connections, from two local backend workers (uvicorn, started 13:28 and 13:55). No connection was made, no SQL ran, and no setting was changed. A single re-check after the database commit (`369c4dc`) was refused the same way. This machine's 3 connections are your local dev servers: notifications (`uvicorn backend.notifications.main:app --port 8002 --reload`, 2 connections) and inference (`uvicorn inference.main:app --port 8001 --reload`, 1 connection). The other 12 are held elsewhere (teammates or deployed services).

**Attempt 3 (2026-12-17, with the whole local `npm run dev` stack stopped by Anjana):** this machine held **0** pooler connections (ports 8001/8002/8003 closed). The guard again confirmed project `iohvfpiadlonhyvkoohz`. The single connection was refused: `FATAL: (EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15`. All 15 session-mode slots are held by clients outside this machine. No SQL ran, so `migrate.py status` and `DEV_READONLY_VERIFICATION.sql` have **no results**, and whether 038 is present on dev is **still unknown**. Last evidence: the 2026-12-16 schema dump had no `coupons`, `coupon_redemptions` or `gpu_settle_reservation`.

**Attempt 4 (2026-12-17, right after notifications briefly reconnected):** refused the same way within seconds. A slot frees only briefly before another client takes it. No further pooler attempts.

**Next step: the Supabase Dashboard SQL Editor** (it doesn't use the session pooler). Run `docs/handoff/DEV_SQL_EDITOR_BATCHES.sql` one batch at a time:

| Batch | What it answers |
|---|---|
| 0, 0b | who holds the 15 slots (`pg_stat_activity` by user, application, client, state, age) and the server's connection limits |
| 1 | every migration's marker, as `migrate.py status` (+038–045) would report |
| 2 | which 038–045 objects exist; **this is where 038 is confirmed or ruled out** |
| 3 | 20 integrity, refund, wallet, security and admin checks, each with its expected value |
| 4, 5 | providers, listings, orders, deployments, reservations and transactions snapshots |
| 6 | coupons and redemptions (only if batch 2 shows `coupons`) |
| 7 | names behind any non-zero security row |
| 8 | admin roles, permissions per role, live sessions, audit actions in the last 30 days |

Each batch is a single SELECT, ASCII only, and was tested on a local restore of the 12-16 dev schema, both as dumped and with 038 + 045 + 044 + 042 + 043 applied. Every batch ran (batch 6 fails without 038, by design). Paste the results back to complete this section.

### 4a. Notifications `database_connected: false`: root cause

- **Exact exception**, reproduced once with the service's own `get_connection_params()`: `OperationalError: connection to server at "aws-1-ap-northeast-1.pooler.supabase.com" (18.176.230.146), port 5432 failed: FATAL: (EMAXCONNSESSION) max clients reached in session mode - max clients are limited to pool_size: 15`.
- **Path:** notifications resolves `SUPABASE_DATABASE_URL` from `backend/.env` (no `NOTIFICATIONS_DATABASE_URL` or `DATABASE_URL` set). That is the development session pooler, port 5432, user `postgres.iohvfpiadlonhyvkoohz`, `sslmode=require`.
- **Ruled out:** credentials and tenant (the pooler accepted them, then refused a slot), TLS, network, and our configuration.
- **Why `database_pool_saturated` was false:** that flag only means our own in-process pool timed out. Any other error is swallowed, so the health payload can't name the cause.
- **Affected while the pool is full:** everything on the notifications pool. That covers wallet balance and history, top-ups and payments, orders cancel/refund, notifications, RAG customer data, and the inference process's API-key auth lookups and notification writes. Also inference's SQLAlchemy store (GPU deployments, `deployment_events`, reconciler, GPU health history). Inference's health reports `ok` because it only probes Supabase REST. The Node gateway (`supabaseApi.js`) uses Supabase REST and is not affected.
- **Leaks:** none found. Every checkout is a context manager that always returns the connection, and double or foreign returns are refused.
- **Our contributing defect (fixed 2026-12-17, uncommitted):** the notifications pool kept every returned connection open indefinitely, up to `DB_POOL_SIZE` = 5 per process. The inference process carries a second copy of that pool, plus its own SQLAlchemy pool (1 + 2 overflow). One local stack could pin up to **13 of the 15** session slots while idle. The fix is in `backend/notifications/db.py`:
  - keep at most `DB_POOL_MAX_IDLE` (default **1**) idle connections and close the rest on return; concurrency stays capped by `DB_POOL_SIZE`;
  - tag connections `application_name = 'inferxe-notifications-db'`, so batch 0 can attribute slots.
  - Tests: `test_db_pool.py` 61 passed (2 new tests, and the concurrency test now asserts simultaneous connections instead of total ever created). Notifications suite 403 passed. Inference tests using the pool: 13 passed.
- **Not changed (teammate file):** `backend/inference/database.py` keeps one idle SQLAlchemy connection (`pool_size=1`). That is acceptable, and its owners can tag it with `application_name` too.

### 4b. Session pooler investigation

- **Capacity:** session-mode `pool_size` 15 (from the error). Server `max_connections` will show in batch 0b.
- **Holders:** with the whole local stack stopped, all 15 were held externally, and a freed slot was re-taken within seconds. Batch 0 shows who. Likely candidates: teammates' local stacks running against the dev project (before this fix, up to 13 slots each), and any deployed backend whose `SUPABASE_DATABASE_URL` points at dev. `render.yaml` deploys `inferxe-backend` from `main`, and its URL is set in the Render dashboard, so check which project it uses.
- **Transaction mode (port 6543):** the code already supports it. `db.py` skips its session `SET statement_timeout`, so set the timeout with `ALTER ROLE` instead. psycopg2 uses no server-side prepared statements, and the only advisory lock is `pg_advisory_xact_lock` (transaction-scoped). So the notifications and inference code are compatible. It is not a workaround while session clients pin all 15 server connections, though, because both modes draw on the same pool.
- **Is a pool change necessary?** Not before batch 0. If the holders are stale, ending those sessions (your decision) is enough. If they are legitimate (several dev stacks, a deployed service), the options are:
  - after this fix, each stack holds at most about 3 idle connections;
  - move dev services to the transaction pooler (an env change per developer);
  - raise the pool size (a settings change, bounded by the compute tier; your approval).

### 4c. Drift found from the schema dump (confirm live with batch 7)

`wallet_subpaisa_entries_wallet_tx_fkey` has no supporting index on dev. Migration 037 defines `wallet_subpaisa_entries_wallet_tx_idx`, but dev doesn't have it (037 was applied outside the rehearsal process, apparently from an earlier version). The fix, after approval, is one statement, and it changes no data:
`CREATE INDEX CONCURRENTLY IF NOT EXISTS wallet_subpaisa_entries_wallet_tx_idx ON public.wallet_subpaisa_entries USING btree (wallet_transaction_id);`

## 5. Review findings

**GPU catalogue**
- Ownership, status sync, archival/suspension and FK restrictions are complete in 042/043.
- `gpu_listings.quantity` is shown in the catalogue (only `> 0` is listed) but is not decremented per deployment. That is the deferred listing-reservation decision.

**Orders and wallet**
- Settlement and release are atomic with order projection (044), with orders locked before wallets.
- Duplicate refunds are blocked by 033/036 and the notifications state machine.
- Time comes from the database clock.
- No second expiry system was added: reservations still expire through `wallet_expire_reservations` and the Python reconciler.
- `orders.deployment_id` is `ON DELETE SET NULL`. Deleting a deployment row would unlink its order from the IXO01 guard. Deployments are not deleted by the app, and their reservation and coupon links are RESTRICT.

**Coupons**
- INFERXE10 (10%), FRIEND15 (15%) and LAUNCH50 (₹500 flat) are seeded by 038 with no `max_uses`, no `per_user_limit` and no `valid_until`. 045 enforces whatever values are set. Choosing them is a **business decision** (not invented here).
- Python must call 045 before the wallet hold (`GPU_PREPAID_PYTHON_OWNERS.md`).

**Security**
- Supabase's `rls_auto_enable()` event-trigger function is on dev (not from our migrations). It is executable by `anon`, but event-trigger functions cannot be called directly, so it is harmless.
- Cognito stays the only authentication; nothing here references Supabase Auth.

**LLM schema** (no redesign needed; LLM Health Engine untouched)
- `llm_model_endpoints` (020/026): per-offer pricing, commission, `is_free`.
- `inference_requests`: tokens, latency, cost split, route, `attempt_no` and `request_group_id` for failover, idempotency key, links to wallet reservation and transaction, user and date index.
- `usage_records` and the sub-paisa tables (037) hold token cost.
- `routing_decisions` (008) holds routing.
- `api_keys`: hashed secrets, scopes, expiry.

Remaining LLM items:
1. `038_saved_llm_models` is not on dev (LLM portal owner; needs approval).
2. 037 was applied to dev outside the rehearsal process and still needs the database owner's sign-off.
3. `api_keys` has no per-key quota or spend limit (product decision; `rate_limit_counters` is generic).
4. `llm_health_check_history` has no retention job (Sathvik's area; question only).

## 6. Business decisions (not decided here; nothing invented)

1. Usage limits for INFERXE10, FRIEND15 and LAUNCH50: `max_uses`, `per_user_limit`, `valid_until`. Currently all are unlimited.
2. Whether a failed launch leaves a visible `cancelled` order (Python follow-up 1).
3. GPU listing quantity reservation: whether `quantity` is decremented per running deployment, and how capacity is released.
4. Per-API-key quotas or spend limits (`api_keys` has none; `rate_limit_counters` is generic).
5. Admin vs Super Admin boundaries and audit coverage. Which admin actions must write `audit_logs` beyond administrator wallet credits, and which provider/listing actions are Super Admin only. Upstream gates provider writes to `superadmin`.

## 7. Blockers and owners

| Blocker | Owner | Action |
|---|---|---|
| 038–041 and the registry exist only upstream | Anjana | approve Gate 1: commit local work, merge `origin/development` per `MERGE_PLAN.md` |
| Dev read-only verification | Anjana (dashboard access) | run `DEV_SQL_EDITOR_BATCHES.sql` batches 0–8 in the SQL Editor and paste the results |
| Session pooler full (all 15 slots external) | Anjana | read batch 0; end stale sessions or ask their owners (teammates, Render) to stop; decide on transaction mode or pool size only if holders are legitimate |
| Notifications pool idle-slot fix | Anjana | commit `backend/notifications/db.py` + `test_db_pool.py` (tested, uncommitted) |
| 037 index missing on dev (`wallet_subpaisa_entries_wallet_tx_idx`) | Anjana; tell the 037 author (diyal05) | confirm with batch 7, then approve the one `CREATE INDEX CONCURRENTLY` in §4c |
| 038 GPU prepaid possibly absent on dev despite `MIGRATIONS.md` | Prepaid GPU billing owner + Anjana | confirm with the read-only check; apply 038 on dev if absent (approval) |
| 042 needs the provider archive route to write `operational_status` | Diya | agree to and ship `DIYA_PROVIDER_STATUS_CHANGE_REQUEST.md` with 042 |
| Coupon fail-closed in Python | Python prepaid owners | agree to `patches/python-coupon-fail-closed.patch`; deploy after 045 |
| Coupon limits; visible `cancelled` orders for failed launches; listing quantity reservation | Business | decide values / policy |
| Catalogue read switched to `customer_gpu_catalog` | Anjana | small gateway change after 043 is on dev |

## 8. Ready for final integration?

**No, not yet.** The local database work is implemented and passes every local and throwaway-PostgreSQL test. Final integration still needs:
- the Gate 1 merge;
- the dev read-only verification (SQL Editor batches), including whether 038 is applied;
- a free session-pooler slot for the local services (notifications and inference's Postgres store fail while it is full);
- the dev migration applications, each approved separately;
- Diya's and the Python owners' changes.
