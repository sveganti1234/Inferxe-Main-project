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

Attempted 2026-12-17 with one guarded read-only session. The guard confirmed the target is project `iohvfpiadlonhyvkoohz`, not a listed production host. Four attempts over about 5 minutes were refused with `EMAXCONNSESSION` (session pooler `pool_size: 15` full). This machine held 3 of the 15 connections, from two local backend workers (uvicorn, started 13:28 and 13:55). No connection was made, no SQL ran, and no setting was changed.

To unblock: when the pool has room (for example, stop the local backend workers yourself), set `MIGRATION_DATABASE_URL` by hand for one shell session, pointing at the development project. Then run `py -3.12 database/scripts/migrate.py status`, which uses a read-only session, and `psql -X -v ON_ERROR_STOP=0 -f docs/handoff/DEV_READONLY_VERIFICATION.sql`, which forces read-only. Before the merge, `migrate.py status` on this branch knows no 038–041 markers; query 1 of the SQL file covers them.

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

## 6. Blockers and owners

| Blocker | Owner | Action |
|---|---|---|
| 038–041 and the registry exist only upstream | Anjana | approve Gate 1: commit local work, merge `origin/development` per `MERGE_PLAN.md` |
| Dev read-only verification | Anjana / whoever holds pool connections | free pool slots, then approve or run the read-only check |
| 038 GPU prepaid possibly absent on dev despite `MIGRATIONS.md` | Prepaid GPU billing owner + Anjana | confirm with the read-only check; apply 038 on dev if absent (approval) |
| 042 needs the provider archive route to write `operational_status` | Diya | agree to and ship `DIYA_PROVIDER_STATUS_CHANGE_REQUEST.md` with 042 |
| Coupon fail-closed in Python | Python prepaid owners | agree to `patches/python-coupon-fail-closed.patch`; deploy after 045 |
| Coupon limits; visible `cancelled` orders for failed launches; listing quantity reservation | Business | decide values / policy |
| Catalogue read switched to `customer_gpu_catalog` | Anjana | small gateway change after 043 is on dev |

## 7. Ready for final integration?

**No, not yet.** The local database work is implemented and passes every local and throwaway-PostgreSQL test. Final integration still needs:
- the Gate 1 merge;
- the dev read-only verification;
- the dev migration applications, each approved separately;
- Diya's and the Python owners' changes.
