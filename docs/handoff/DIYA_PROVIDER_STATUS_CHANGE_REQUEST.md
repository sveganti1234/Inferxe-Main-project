# Change request: provider routes and `operational_status` (migration 042)

**To:** Diya (GPU Provider Onboarding) · **From:** Anjana (database) · **Date:** 2026-12-17
**Files (yours, not edited by us):** `backend/api/adminProvidersApi.js`, `backend/dev/mockSupabaseRest.js` (provider part), `backend/tests/adminProvidersApi.test.mjs`. Line numbers are from `origin/development` at `99651d7`.

## Why

Migration `042_provider_operational_status.sql` (agreed contract §4 and §10) makes `gpu_providers.operational_status` the provider's operational state. The old `status` column stays, but only as a read-only copy that the database keeps in sync.

After 042, the database **refuses** (SQLSTATE `IXP01`, which PostgREST returns as an error):
- an UPDATE that changes `status` alone;
- an UPDATE that sets `status` and `operational_status` to different values;
- an INSERT that sets `status` to anything other than `pending` without setting the same `operational_status`.

It **accepts** writes of `operational_status`, and writes that set both columns to the same value.

## What breaks today, checked against your code

| Route | Current write | After 042 |
|---|---|---|
| Create (~line 666) | `status: 'pending'` | works (pending/pending) |
| Archive (~lines 956–960) | `status: 'inactive'`, `archived_at`, `archived_by` | **fails with IXP01** |
| Approve / reject / submit / review | `onboarding_status` and review fields only | works |
| Hard delete (no links) | delete | works; a provider that still has listings now fails with a foreign-key error (043 makes `gpu_listings.provider_id` RESTRICT), as your link check expects |

## Required changes

1. **Archive:** write `operational_status: 'inactive'` instead of `status: 'inactive'`. Keep `archived_at` / `archived_by`.
2. **Create:** drop `status` from the insert, or write `operational_status: 'pending'`. Both work. Dropping it is cleaner.
3. **Read:** add `operational_status` to `PROVIDER_SELECT`. In `formatProviderRecord`, read the operational state from `operational_status`, not `status`.
4. **Mock and tests:** in `mockSupabaseRest.js`, give provider rows `operational_status`, mirror it into `status` the way the trigger does, and refuse a `status`-only PATCH. Update `adminProvidersApi.test.mjs` for the new field, including one test where archive sends `operational_status`.
5. **Order of release:** ship 1–4 **after 042 is applied** and in the same window. Before 042, PostgREST rejects the unknown `operational_status` column. After 042, the old archive route fails.

## Optional (suggested, your call)

- Compare-and-set on onboarding transitions (`.eq('onboarding_status', currentStatus)` on the update) so two admins cannot race; today it is read-then-write.
- Decide who owns the suspend / reactivate routes (`operational_status` `suspended` / `active`); none exist yet.

## How it was verified (our side)

- 042 and 043 run on a throwaway local PostgreSQL built from all migrations, including your 039/040, then rerun as a no-op. Their rollback sections also run, and the files reapply cleanly afterwards.
- The test cases reproduce your exact write shapes: create with `status 'pending'` passes; archive with `status 'inactive'` fails IXP01; archive via `operational_status` passes; approve passes.
- They also apply to a local restore of the 2026-12-16 dev schema dump (schema only).
- Nothing was run against inferxe_Development or production.

Please reply with agreement or changes. Nothing on your side is edited by us.
