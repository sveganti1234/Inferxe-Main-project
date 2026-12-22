# Prepaid GPU deployments: coupon fail-closed patch and order follow-ups

**To:** owners of `backend/inference/gpu_deployment_service.py`, `supabase_deployments.py`, `wallet_billing.py` · **From:** Anjana (database) · **Date:** 2026-12-17
**Patch:** `docs/handoff/patches/python-coupon-fail-closed.patch`, against `origin/development` `99651d7`. It is not applied to any branch. These are shared files, so they need your agreement. There is also a `.rej` for `gpu_deployment_service.py` in Anjana's working tree; this patch does not touch it.

## Problems found (upstream code)

1. PostgREST `count_coupon_redemptions` returns 0 on any store error, so limits **fail open**.
2. The redemption is inserted after the wallet hold and the deployment row, and its errors are swallowed (`IntegrityError` returns `None`). The discount can be granted with no redemption row.
3. Two concurrent requests can both pass the count before either inserts; nothing locks the coupon.
4. The 038 seed coupons have no limits, so findings 1–3 don't matter yet. They will as soon as limits are set (pending business decision).

## What the patch does

- `wallet_billing.reserve_coupon` / `attach_coupon` / `release_coupon` call migration 045's functions: `coupon_reserve`, `coupon_attach_redemption` and `coupon_release_redemption`.
- `create()`, prepaid path with a coupon:
  1. **Reserve the coupon in the database before `wallet_reserve`.** The reservation key is the hold reference. `coupon_reserve` locks the coupon row, checks the window on database time, the minimum and both limits, and inserts the redemption.
  2. Any coupon error refuses the request with 400 and holds no money. `IXC0x` errors give a specific message; anything else (store down, 045 missing) says "could not be verified".
  3. If the database discount differs from the quoted one, the coupon is released and the customer is asked to refresh the quote.
  4. If `wallet_reserve` or `repo.create` fails, the coupon is released.
  5. After the deployment row exists, `coupon_attach_redemption` links it. 038/044's settle and release find it by `deployment_id`. An attach failure is logged at ERROR. The use stays reserved and counts for one hour.
- `record_coupon_redemption` is no longer called from `create()`.
- PostgREST `count_coupon_redemptions` raises `DeploymentStoreUnavailableError` instead of returning zeros, so the quote's early check fails closed too.
- Deploying **without** a coupon is unchanged.

## Tests (run on a scratch export of `99651d7`, no `.env`, no network)

- `inference/tests/test_gpu_prepaid_billing.py` + `test_gpu_deployments.py`: **69 passed**. That includes 6 new tests:
  - reserve before hold;
  - store failure refuses the coupon and holds nothing;
  - 045 missing fails closed, and deploying without a coupon still works;
  - the database limit refuses even when the early count is stale;
  - insufficient balance releases the coupon;
  - a PostgREST count error is not zero.
- The whole `inference/tests` folder, live tests excluded: **932 passed, 6 failed, 76 skipped**. The same 6 tests fail on unmodified upstream (Cognito token and environment tests), so the patch adds no failures.
- `FakeWalletRpc` gained an in-memory mirror of 045 (`repo=` argument). The SQL itself is tested in `database/scripts/test_migrations.py` §1j (8-way concurrency, limits, window, idempotency, attach/settle/release).

## Deploy order

045 (and 038) must be applied **before** this patch goes live; otherwise every coupon is refused (fail closed, by design). Deploying without a coupon keeps working either way.

## Follow-ups for you (not in the patch; they change order semantics)

1. **Order `pending` → `running`:** create the linked order as `pending` right after `repo.create`, and move it to `running` in `_finalize_prepaid_launch`. Then a failed launch leaves a `cancelled` order, written by `gpu_release_reservation` (044), instead of no order. Product decision: customers would see cancelled orders for failed launches.
2. **Keep `update_linked_order` as the fallback** for databases without 044. With 044 the database has already projected the order and the call changes nothing. Note that 044's guard (IXO01) refuses `completed`/`cancelled` → `running`, so `upsert_linked_order` must not reopen a finished order. Its error is already swallowed.
3. **Settlement retry:** `_settle_prepaid_run` logs and returns when `gpu_settle_reservation` fails. The hold then expires (8 days max) and the reconciler's expiry path is the only retry. Consider a bounded retry or a "settlement pending" marker the reconciler picks up.
4. Optional: pass the resolved `order_id` to `gpu_settle_reservation`. 044 resolves it itself through `deployments.order_id` / `orders.deployment_id`.
