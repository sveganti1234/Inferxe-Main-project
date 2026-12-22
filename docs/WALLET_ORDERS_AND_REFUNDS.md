# Wallet, GPU orders and refunds

Status: 2026-12-17. Owner: Anjana (database). The GPU catalogue contract is in `docs/proposals/gpu-catalogue-integration.md`; the work still owned by other people is in `docs/handoff/README.md`.

**Since 2026-12-17 there is one way to buy GPU time: Deployments.** Marketplace "Deploy" goes to the Deployments page, and the prepaid deployment flow (Python, migration 038 `gpu_prepaid_billing_and_coupons`, on `origin/development`, not merged here yet) quotes, holds, settles and creates the linked order. The gateway's own GPU order creation is retired:
- `POST /api/customer/orders` and `POST /api/customer/orders/quote` return **410 `gpu_checkout_retired`** and write nothing;
- `/checkout` is a notice page that links to `/dashboard/app/deployments?action=new` (listing and coupon carried over);
- simulated card orders no longer exist outside tests.

Orders created before that (legacy gateway orders) stay readable and keep the refund rules in section 3.

## 1. Components and data flow

| Step | Component | Tables |
|---|---|---|
| Deployment order (new) | Python deployments: quote, coupon reservation (045), wallet hold, order `ORD-<deployment>`; settle or release update the order in the same transaction (044) | `deployments`, `wallet_reservations`, `orders`, `coupon_redemptions` |
| Legacy order: cancel | Gateway `PATCH /api/customer/orders/:id {status:'cancelled'}`. Wallet orders go to `POST /api/wallet/internal/order-cancel`. | `orders`, `wallets`, `wallet_transactions` (key `order:<id>:refund`) |
| Archive / restore | Gateway `PATCH` (`archived`, then back to the status the order finished with) | `orders` |

## 2. Order lifecycle

```
pending --charge ok--> running --cancel--> cancelled --archive--> archived --restore--> cancelled
   |                     |  \--complete--> completed --archive--> archived --restore--> completed
   |--declined/down--> failed
   \--timeout: stays pending (customer is told to check wallet history; support settles it)
```

- A `pending` or `failed` order can't be made `running` or `completed`.
- A cancelled order can never be reactivated (409), including after it has been archived. Every cancellation records `details.cancelled_at`.
- A completed order can't be cancelled or made `running` again (409 `order_completed`).
- Restore from history: when `cancelled_at` (or, for deployment orders, `release_reason`) is set, it brings the order back as `cancelled` and never calls the wallet again. Otherwise it brings it back as `completed`.

**Deployment-linked orders** (`orders.deployment_id` set) are a projection of the deployment:
- `running` after launch; `completed` when the deployment is stopped, terminated or expires and is settled; `cancelled` when the hold is released (launch failed, stopped before start). With 044 applied, this happens inside `gpu_settle_reservation` / `gpu_release_reservation`, and a finished deployment order can never reopen (IXO01).
- The gateway and the wallet service refuse to cancel them: **409 `deployment_managed`** ("stop or terminate the deployment from the Deployments page"). The Orders page shows "Manage deployment" instead of Cancel.
- The only gateway change allowed is archive / un-archive of a finished order.
- A completed order whose deployment's reserved time ran out (`metadata.reservation_expired` or `reserved_until` passed) is shown as **"Ended"**.

## 3. Refund policy for legacy gateway orders (approved 2026-12-16)

- **Full refund** of the remaining charge, GST included, if the order is cancelled before `details.reservation_starts_at` (written when the order was paid).
- **After the start:** cancelled, no refund (`reason: reservation_started`). This also covers older orders that have no start time.
- **Simulated card or unpaid orders:** cancelled, no refund (`no_wallet_charge`).
- **Pending orders:** cancellation is refused (409), because a charge may still be in flight. Support settles these.
- **Completed or archived orders:** refused (409 `order_completed`). **Deployment orders:** refused (409 `deployment_managed`); their money is settled by the deployment.
- The window is judged on the **database clock** (`SELECT now()` in the cancel transaction), not the application server's clock.
- Out of scope: GST credit notes, provider earnings reversal, partial (pro-rata) refunds.

`ORDER_REFUND_GRACE_MINUTES` is gone with gateway order creation: no new order gets a start time, and existing orders keep the one they were paid with.

**Integrity:**
- **One transaction.** The service locks in a fixed order: the `orders` row, then `wallets`, then the charge row.
- **Idempotency.** Concurrent and repeated cancels produce exactly one refund. The idempotency key `order:<id>:refund` is unique. Migration 024 keeps `wallet_transactions` append-only and stops `refunded_amount` from going above `amount`.
- **Failure.** A failed refund rolls back everything, and the order stays `running`.
- **Wallet service unreachable.** The gateway returns 503 and changes nothing. A retry later works.

## 4. API key security (summary)

- Keys are created and listed only by the backend (`/api/v1/api-keys`, table `api_keys`).
- The plaintext key is shown once.
- Storage holds `key_prefix` plus a hash: SHA-256, or a peppered HMAC when the server secret is set; migration 034 governs the format.
- The browser keeps no key copy. Legacy localStorage copies are deleted on load (`frontend/src/features/customer/data/apiKeys.ts`).

## 5. GPU catalogue ownership

The agreed contract (2026-12-17, Anjana and Diya) is in `docs/proposals/gpu-catalogue-integration.md`. It covers listing ownership (`listing_source`), the separate provider `onboarding_status` and `operational_status`, `owner_user_id`, and the eligibility rule that applies to both the catalogue and checkout. In short:

- **Customer catalogue:** `gpu_listings` through the view `customer_gpu_catalog` (migration 043, written and tested locally, not applied anywhere). It holds the provider rules (approved and active, not archived, quantity > 0), contract §6. The gateway still reads the tables directly until 043 is applied and the catalogue read is switched (handoff step 5).
- **Legacy admin path:** `/api/notifications/gpu-listing` and `/price-update` (wallet service) write `gpu_inventory`, which nothing reads for customers. They are to be replaced by the admin listing APIs (contract §8, §10).
- **Ownership:** provider onboarding (`gpu_providers`, provider pages under `/dashboard/provider/*`) belongs to Diya. Health and capacity views (`backend/gpu_health/**`, `gpu_health_history`) belong to Sathvik. Don't change those from the orders path.

## 6. How far each part is verified

| Part | Code | Automated tests (fakes) | Local integration (throwaway PostgreSQL) | Dev DB verified | Production |
|---|---|---|---|---|---|
| Gateway GPU order creation retired (410) | yes | yes (`customerOrders.test.mjs`, `checkoutRestoration.test.tsx`) | n/a | no | no |
| Cancel and refund in grace, duplicate, concurrent, after start | yes | yes (`test_order_cancel_refund.py`, 22 tests incl. deployment-managed, completed, database clock) | yes (`test_order_cancel_refund_live.py`, plus a gateway-to-service HTTP run, before the 2026-12-17 changes) | **no** (not approved) | no |
| Deployment orders: 409 on cancel, "Ended", Manage deployment | yes | yes (`customerOrders.test.mjs`, `ordersCancelRefund.test.tsx`) | n/a | no | no |
| Order projection in settle/release (044), coupon reservation (045) | migrations | n/a | yes (`test_migrations.py` §1j on a scratch copy of `origin/development` + a local restore of the dev schema dump) | no | no |
| Wallet service down during order or cancel | yes | yes | yes (service stopped, then restarted, retry refunds) | no | no |
| Wallet service startup (`init_db`) on a migrated schema | existing | n/a | yes: starts cleanly; schema identical before and after (pg_dump diff) | not re-run | no |
| Restore keeps cancelled orders cancelled | yes | yes (gateway, service, UI) | yes | no | no |

## 7. Testing safely

- **Unit and fake tests:**
  - `npm --prefix backend test`
  - `py -3.12 -m pytest backend/notifications/tests/test_order_cancel_refund.py`
  - `npm --prefix frontend test`
- **Real PostgreSQL, local only:** set `INFERXE_TEST_DATABASE_URL` to a localhost database, then run `py -3.12 -m pytest backend/notifications/tests/test_order_cancel_refund_live.py`. `live_db_guard.py` refuses non-local targets.
- **Never run refund tests against inferxe_Development or production without the database owner's approval.** Live tests must clean up every synthetic row and verify that none remain.

## 8. Known limitations

- Partial or pro-rata refunds after the start are not supported. Support can still refund through the admin refund route.
- Pending (unconfirmed) orders need manual settlement.
- Coupons: the only source is the `coupons` table (038), reserved atomically by `coupon_reserve` (045) before the wallet hold; the Python patch in `docs/handoff/patches/python-coupon-fail-closed.patch` makes the deployment flow use it and fail closed. 038 is recorded upstream as applied to dev, but dev had no `coupons` table on 2026-12-16. The seed coupons have no usage limits (pending business decision). `backend/api/checkoutPricing.js` is no longer imported and can be deleted.
- `notification_outbox` is an idempotency ledger written already `PROCESSED`. There is no worker, and `retry_count` and `error` are unused.
