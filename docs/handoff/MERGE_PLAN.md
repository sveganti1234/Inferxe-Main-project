# Merge plan: `origin/development` into local `development` (Gate 1)

**Status:** plan only. Nothing here has been run on the repository. Every git step marked **(approval)** needs Anjana's explicit go-ahead.
**Prepared:** 2026-12-17 from local refs only (no fetch).

## 1. Where things stand

| | |
|---|---|
| Local `HEAD` | `5aa21c7` (also the merge base) |
| `origin/development` (as last fetched) | `99651d7` "Merge pull request #65", 38 commits ahead, local 0 ahead |
| Uncommitted local work | 24 modified tracked files, plus untracked migrations 042–045, docs, tests |
| Must stay untouched | 9 stashes; `backend/inference/gpu_deployment_service.py.rej`, `backend/notifications/router.py.rej`, `conflict-supabaseApi.txt`; all backups |

Git can't fast-forward while uncommitted changes touch the files the merge updates. And `git stash` is off the table. So the local work must be committed first (step B), which turns the update into a normal 3-way merge.

## 2. The three leftover files: already resolved in `HEAD`, keep them as archives

| File | What it was | Where its content is now | Action |
|---|---|---|---|
| `gpu_deployment_service.py.rej` | `_sync`/`terminate` calling `record_run_usage(..., verified=)` | `HEAD` already records run usage inside the guarded status update (`record_run_usage(self.repo, expected_statuses[0], res, verified=verified)`). Upstream extends that further (prepaid settlement). The `verified = False` lines are in both. | None. Never apply the hunk: it would record usage twice. |
| `router.py.rej` | wallet credit/debit using `_scoped_idempotency_key(user, ...)` | Present in `HEAD`, local and upstream (definition and both calls). | None. |
| `conflict-supabaseApi.txt` | a stash-pop conflict in the workspace upload route: `nextUsage` vs remove-orphan-object-on-error | `HEAD` has both: the error branch removes the new object, then `nextUsage` is returned. Upstream is identical. | None. |

Don't commit them, don't delete them. Exclude them from `git add`.

## 3. Per-file resolution

Simulated with `git merge-file` (base = `HEAD`, ours = working tree normalised to LF, theirs = `origin/development`).

### Textual conflicts (5)

| File | Local | Upstream | Resolution |
|---|---|---|---|
| `frontend/src/features/customer/pages/CheckoutPage.tsx` (2 hunks) | Notice page that forwards to Deployments (`deploymentsUrlForCheckout`), retired checkout | Live wallet balance and session-stored coupon added to the old checkout | **Take local** (`git checkout --ours`). Upstream's wallet/coupon logic only fed the retired client checkout. Upstream Deployments reads `?coupon=` and the session coupon itself. |
| `frontend/src/pages/dashboard/MarketplaceWorkspace.tsx` (2 hunks; admin/provider workspace, Diya/Teju area) | Wallet sync refactor and a **real** `createOrder` checkout | Large rework (+152/−281), `clearLegacyLocalWalletBalance`, simulated checkout kept | **Take upstream** (`--theirs`). The local real checkout calls `POST /api/customer/orders`, which the local gateway now answers with 410. It is broken in the current working tree too (shows "retired", moves no money). Delete the local `frontend/src/tests/adminCheckout.test.tsx`, which tests that flow. |
| `database/migrations/MIGRATIONS.md` (2 hunks) | next free 046; 021 applied to dev; 037 applied-to-dev note; rows 042–045; dev drift note; "record to correct" note | rows 038 (two files), 039, 040, 041; next free 042 | **Take upstream**, then apply `post-merge-registry.patch` (adds 042–045, next free 046, corrected 038 note). Then re-add the local **021** status line and the **037** note by hand. Drop the local "development-only drift" and "record to correct" blocks: 039/040 now record that drift, and the patch corrects 038. |
| `backend/.env.example` (1 hunk) | LLM/wallet billing flags block | Welcome-credit block | **Keep both blocks** (local first). |
| `backend/notifications/tests/live_db_guard.py` (1 hunk) | `test_order_cancel_refund_live.py` in the live list | `test_welcome_credit_live.py` | **Keep both entries.** |

### Merges cleanly; check these by eye

| File | Local | Upstream | Watch for |
|---|---|---|---|
| `backend/api/supabaseApi.js` | GPU checkout 410 (`gpu_checkout_retired`), order PATCH rules (409 `deployment_managed`), removed checkout helpers | LLM wishlist routes, provider-admin auth with `deps`, `getGpuCatalog` invalidation, middleware, admin listing route | Upstream references none of the removed helpers; `node --check` passes. The admin-route patch applies afterwards at offset +36. |
| `frontend/src/features/customer/data/marketplace.ts` | Removed the client checkout (`calculateCheckoutCost`, `VALID_COUPONS`, `CheckoutCoupon`, `SAMPLE_ORDERS`); "Ended" projection | `offerId`/`gpuId`, prepaid deployment fields | **Compile break:** upstream's new `ui/RewardsSection.tsx` imports `VALID_COUPONS`. Post-merge fix 1 below. |
| `frontend/src/features/customer/data/serviceClients.ts` | Removed `quoteOrder`/`CheckoutQuote`, added refund types | `quoteGpuDeployment`, prepaid types, `fetchPaymentOrders` | No upstream user of the removed symbols. |
| `frontend/src/features/customer/pages/OrdersPage.tsx`, `ui/orderDetailsImage.ts`, `checkoutRestoration.test.tsx`, `customerOrders.test.mjs`, `customerDeploymentGuards.test.mjs` | local only | none | — |
| `backend/notifications/service.py` / `router.py` | Order cancel and refund state machine (`OrderStateConflict`), 409 mapping | Welcome credit, no-store headers on wallet routes | Disjoint hunks. |
| `database/scripts/migrate.py` | 022 marker counts 022's own 23 index names | 038–041 registrations | Clean. The registry patch now leaves 022 alone (its own 022 hunk was removed today). |
| `database/scripts/test_migrations.py` | 021 grant test, 022 extra-index test | 038–041 lists | Clean. |
| `gpu_deployment_service.py` | none | +659/−28 prepaid | Take upstream. The Python patch is for its owners. |
| `021_deployment_events.sql`, `apiKeys.ts`, `ApiKeysPage.tsx`, `apiKeysRestoration.test.tsx`, `DATABASE_SCHEMA_REFERENCE.md`, `test_llm_wallet_debit.py`, `test_wallet_payment_notifications.py` | local | none or disjoint | — |

### Post-merge fixes (in the same merge commit, or straight after it)

Fixes 1 and 2 are `docs/handoff/patches/post-merge-frontend.patch` (checked against the simulated merged files).

1. `marketplace.ts`: put back the display-only coupon list for Rewards (`CheckoutCoupon` + `VALID_COUPONS`, 12 lines). The server and database still decide the discount.
2. `frontend/src/tests/customer/rewardsRestoration.test.tsx` (new upstream test): the last two assertions expect the old Checkout page. Replace them with: the notice is shown, and the forward link is `/dashboard/app/deployments?action=new&coupon=INFERXE10`.
3. Delete `frontend/src/tests/adminCheckout.test.tsx` (see MarketplaceWorkspace above).
4. Optional: `CheckoutPage` sends old `?gpu=<listing uuid>` links on as `listing_id`, which upstream Deployments ignores. Upstream matches only offer IDs and GPU names, so a catalogue listing UUID can't preselect a GPU either way. The coupon carries over; the GPU is chosen again. Optional: point Rewards straight at `/dashboard/app/deployments?action=new&coupon=…`.

## 4. Steps

- **A. Safety copies (no approval needed; nothing in git changes).**
  1. `git diff HEAD > ../Inferxe_Local_Backups/pre-merge-<date>/working-tree.patch`.
  2. Copy every untracked file listed by `git status --porcelain` into the same folder.
  3. Record `sha256sum` of the three leftover files and `git stash list`.
- **B. Commit local work on `development` (approval).** *Done for the database part on 2026-12-17: `369c4dc` (migrations, registry, docs, handoff). Still uncommitted: the app changes (backend order/refund and checkout retirement, frontend checkout/orders/API keys/MarketplaceWorkspace, their tests, `.env.example`, `docs/WALLET_ORDERS_AND_REFUNDS.md`). Git refuses the merge while uncommitted files overlap upstream changes, so they need their own commit approval before step D.* Suggested commits: (1) migrations 042–045 and `MIGRATIONS.md`, `migrate.py`, `test_migrations.py`, 021; (2) backend and notifications; (3) frontend; (4) docs and handoff. Use explicit paths, never `git add -A`. **Exclude:**
  - `.rej` files, `conflict-supabaseApi.txt`;
  - `.claude/`, `.agents/`, `skills-lock.json`;
  - `backend/api/checkoutPricing.js` (nothing imports it since checkout was retired).
- **C. Optional `git fetch origin` (approval).** If `origin/development` has moved past `99651d7`, rerun this simulation before step D.
- **D. `git merge --no-ff origin/development` (approval).** Resolve the five conflicts as in §3, apply post-merge fixes 1–3, then:
  - `git apply docs/handoff/patches/post-merge-frontend.patch`;
  - `git apply docs/handoff/patches/post-merge-registry.patch`;
  - `git apply docs/handoff/patches/admin-gpu-listing-route.patch`;
  - `git apply docs/handoff/patches/gpus-sample-data-dev-only.patch`.

  Run every suite (§5) and commit the merge only when green.
- **E. Push `development` (approval).** Never `main`.

Alternative if you'd rather not touch `development` until it is green: do steps B and D on a new branch such as `integration/gpu-catalogue`, then fast-forward `development` to it. Same approvals.

## 5. Verification already done in scratch (not the repository, not any database)

Scratch tree = upstream export + planned resolutions + post-merge fixes + patches.

| Check | Result |
|---|---|
| Frontend `tsc -b` | 0 errors (before fix 1: the single `VALID_COUPONS` error) |
| Frontend vitest | 832 passed / 3 failed / 10 skipped. The 3 failures are not from the merge: `deploymentsRestoration` "custom duration" fails identically on plain upstream; `viteDevMiddleware` and `chatAttachments` can't resolve `../backend` / `node_modules` in the scratch layout. |
| Rewards, checkout, cancel/refund tests after fixes 2–3 | 22/22 |
| Backend Node suite (merged `supabaseApi.js` + admin patch + local tests) | 311 passed / 2 failed / 14 skipped. Both failures read files the scratch tree lacks (`database/migrations/004…`, root `.env.example`). |
| Notifications pytest (merged `service.py`/`router.py`, live tests excluded) | 400 passed. The other 67 fail identically with plain upstream files (no Cognito config in scratch); one module needs `validate_knowledge`, which isn't in scratch. |
| `test_migrations.py` (merged scripts + trimmed registry patch + 042–045 + local 021) | **503 passed, 0 failed, 2 skipped** |
| Admin-route patch on merged `supabaseApi.js` | applies (offset +36) |

After the real merge, rerun all of these in the repository: `npm --prefix backend test`, `npm --prefix frontend test`, `npx tsc -b`, notifications pytest from the repo root, `py -3.12 database/scripts/test_migrations.py`.
