# GPU catalogue reconciliation: handoff and rollout order

**Date:** 2026-12-17 · **Owner:** Anjana (database). Nothing here is committed, merged, applied to a database or deployed.

The local branch `development` is 38 commits behind `origin/development` (`99651d7`). The prepaid deployment flow, provider onboarding, the admin listing route and migrations 038–041 exist only there. Work that targets that code is delivered as patches against `99651d7`. Each patch is checked with `git apply --check` on a clean export and tested in a scratch copy.

## Contents

| File | For | What |
|---|---|---|
| `database/migrations/042_provider_operational_status.sql` | DB | P1 provider operational status, one-way sync, owner (needs 039, 040) |
| `database/migrations/043_gpu_catalogue_listing_source.sql` | DB | C1 listing source, guard, FK RESTRICT, `customer_gpu_catalog` (needs 042) |
| `database/migrations/044_gpu_order_projection.sql` | DB | C2′ orders completed/cancelled inside settle/release, orders locked first, IXO01 (needs 038 GPU prepaid) |
| `database/migrations/045_coupon_reserve.sql` | DB | atomic coupon reservation + attach/release (needs 038 GPU prepaid) |
| `DATABASE_STATUS.md` | Anjana | what is done locally, tested, verified on throwaway PostgreSQL, and not yet verified on dev; blockers and owners |
| `MERGE_PLAN.md` | Anjana | Gate 1: per-file conflict resolution, the three leftover files, steps and approvals, scratch verification |
| `DEV_SQL_EDITOR_BATCHES.sql` | Anjana | the same checks as single-statement batches for the Supabase SQL Editor, plus who holds the pooler slots; tested locally |
| `DEV_READONLY_VERIFICATION.sql` | Anjana | read-only dev checks before 038/042–045 (not run; tried on a local restore of the dev schema dump) |
| `patches/post-merge-frontend.patch` | Anjana | after the merge: Rewards coupon list back in `marketplace.ts`, Rewards test updated for the Checkout notice |
| `patches/post-merge-registry.patch` | Anjana | `migrate.py` entries for 038 GPU prepaid, 039–045 with dependencies (and a self-check that every dependency is registered); the 022 marker fix now comes from the local `migrate.py` change, not this patch; `test_migrations.py` lists, counts and the new §1j checks; `MIGRATIONS.md` rows and the corrected 038 "applied to dev" note |
| `patches/admin-gpu-listing-route.patch` | Anjana | admin create: platform only, no first-provider fallback, explicit provider validated (422), `listing_source:'platform'`; mock no longer auto-assigns; new route test |
| `patches/gpus-sample-data-dev-only.patch` | Anjana (customer UI) | sample cards only in local development, never in production builds; test |
| `patches/python-coupon-fail-closed.patch` | Python prepaid owners | see `GPU_PREPAID_PYTHON_OWNERS.md` |
| `DIYA_PROVIDER_STATUS_CHANGE_REQUEST.md` | Diya | required route changes for 042 |

## Rollout order (each step needs its own approval)

1. **Merge** `origin/development` into `development` (Gate 1), following `MERGE_PLAN.md`. The two `.rej` files and `conflict-supabaseApi.txt` are already resolved in `HEAD`: keep them as archives, don't apply or commit them.
2. **Apply the patches** from the repo root: `post-merge-frontend.patch`, `post-merge-registry.patch`, then the admin route and sample-data patches. Run the test suites (below). The Python patch waits for its owners.
3. **Read-only checks on dev** (approval needed): run `migrate.py status` and `DEV_READONLY_VERIFICATION.sql`.
4. **Apply on dev, one file at a time with `migrate.py apply`**, after a backup:
   - 038 GPU prepaid (if `status` reads it NOT applied), then 045, then 044;
   - 042, together with Diya's route change; then 043.
5. **After 043 on dev:** switch the gateway catalogue read (`getGpuCatalog`) to `customer_gpu_catalog`. This is a small code change, not done yet because the view doesn't exist on any database. Then remove the provider `status` field from the customer payload.
6. Python coupon patch live (needs 045), then the owners' order follow-ups.

## Tests run (local / scratch only)

- `test_migrations.py` (patched, scratch export of `99651d7`, throwaway PostgreSQL 18): **501 passed, 0 failed, 2 skipped**. Unpatched baseline: 382 / 0 / 2. Section §1j covers:
  - 042–045 applied on existing data, then rerun as a no-op;
  - every IXP01 case, mirror CHECK, RESTRICT;
  - catalogue eligibility matrix, IXP02/IXP03, grants;
  - settle/release projection and idempotency, IXO01, no deadlock between cancel and settle;
  - coupon limits, window, scope, rounding, idempotency, 8-way concurrency;
  - rollback sections, then reapply.
- 038 GPU prepaid + 042–045 applied twice on a **local restore of the 2026-12-16 dev schema dump**: all succeed. Markers there: 038 GPU prepaid NOT applied, 039/040 applied, 022 applied (after the marker fix).
- Admin route patch: new test 4/4. Full upstream backend suite: 304 passed, 2 failed. The same 2 fail on unmodified upstream (they read frontend files the scratch export does not have).
- Sample-data patch: upstream GPU marketplace tests 6/6 and serverless 9/9. The new test fails on the old gate.
- Python patch: see its document.

## Live database checks still required (read-only, need approval)

- `migrate.py status` on dev: confirm 038 GPU prepaid is really absent, and that 039/040 are present.
- Duplicate deployment links (would break 038's `orders_deployment_key`): `select deployment_id, count(*) from orders where deployment_id is not null group by 1 having count(*) > 1;` (the schema dump has no data, so this was not checkable).
- Rows 038's NOT VALID + VALIDATE checks would reject: none expected, since the columns are new.
- Provider rows by `status` (P1 backfill) and listings by provider (C1 becomes `platform` for all).
- Writers of `gpu_providers.status` outside git (dashboard edits, scripts).

## Consolidated approvals needed

1. Gate 1: merge `origin/development` into `development` (plus resolution of the `.rej` and conflict files).
2. Apply the three Anjana-owned patches after the merge.
3. Read-only SQL on dev for the checks above.
4. Apply 038 GPU prepaid / 045 / 044 / 042 / 043 on dev (each file separately, after a backup).
5. Diya agrees to the change request; Python owners agree to the patch and the order follow-ups.
6. Business decisions: coupon limits (`max_uses`, `per_user_limit`, `valid_until`) for INFERXE10, FRIEND15 and LAUNCH50; whether failed launches should leave a visible `cancelled` order; listing quantity reservation (deferred).
