# Migration 047 (provider settlements): database proposal

Status: **proposal only.** No 047 file exists and no settlement table has been created. 047 stays reserved for this work.
Prepared 2026-12-25 by the database owner (Anjana) for the settlement owners.

## 1. Why

`backend/api/adminEarningsApi.js` (Earnings & Payouts) reads, inserts and updates `public.provider_settlements`, but no
migration creates that table. The route already handles a missing table:
- the list reports `settlements_ready: false`;
- creating a settlement returns 503 "migration 047 is not applied";
- **mark-paid has no such check**: it returns a 500 with the raw error.

The table holds money owed to providers, so it must be append-mostly, with a database-enforced single settlement per
provider, period and portal.

## 2. Table: `public.provider_settlements`

The columns are exactly the ones the route reads and writes, so no code change is needed to adopt it.

| Column | Type | Rule |
|---|---|---|
| `id` | uuid PK | `DEFAULT gen_random_uuid()` |
| `settlement_no` | text NOT NULL UNIQUE | route sets `GPU-YYYYMM-<first 8 of provider id>`; CHECK `length 1..64` |
| `portal` | text NOT NULL | CHECK `IN ('gpu')` for now (LLM has no provider payouts); widen when it does |
| `provider_id` | uuid NOT NULL | FK `gpu_providers(id)` **ON DELETE RESTRICT** (providers are archived, never deleted) |
| `period_start` | date NOT NULL | CHECK `period_start = date_trunc('month', period_start)::date` (first of month) |
| `gross` | numeric(14,2) NOT NULL | CHECK `> 0`, not NaN |
| `fee_rate` | numeric(6,4) NOT NULL | CHECK `0 <= fee_rate < 1` (route: 0.12) |
| `platform_fee` | numeric(14,2) NOT NULL | CHECK `>= 0`, not NaN |
| `net` | numeric(14,2) NOT NULL | CHECK `>= 0`, not NaN; CHECK `platform_fee + net = gross` (the route splits in whole paise) |
| `currency` | text NOT NULL DEFAULT `'INR'` | CHECK `~ '^[A-Z]{3}$'` (as 033's currency checks) |
| `status` | text NOT NULL DEFAULT `'pending'` | CHECK `IN ('pending', 'paid')` |
| `created_at` | timestamptz NOT NULL DEFAULT now() | |
| `created_by` | text NOT NULL | admin email from the route; CHECK `length 1..320`; no FK (Cognito or local admins) |
| `paid_at` | timestamptz | |
| `paid_by` | text | |

**Constraints:**
- `UNIQUE (provider_id, period_start, portal)`. The route maps 23505 to 409 "already exists".
- `CHECK ((status = 'paid') = (paid_at IS NOT NULL AND paid_by IS NOT NULL))`.

**Indexes:**
- The unique key above covers per-provider lookups.
- `(period_start DESC, created_at DESC)` for the list order.
- `provider_id` is already the unique key's leading column, so the foreign key is covered.

**Guard trigger (BEFORE UPDATE/DELETE), with its own error codes, e.g. IXS01–IXS03:**
- Only `pending -> paid` is allowed, setting `paid_at` and `paid_by` only.
- Amounts, provider, period, portal and number never change.
- A paid row is final.
- No DELETE and no TRUNCATE (revoke from service_role as well; a correction is a new, adjusting row, which is a later decision).

**Security:**
- RLS enabled, no policies.
- REVOKE ALL from PUBLIC, anon and authenticated.
- service_role: SELECT, INSERT, UPDATE only. Revoke its default DELETE/TRUNCATE/REFERENCES/TRIGGER/MAINTAIN, as 049 and 050 do.

**Dependencies:**
- 000 (`gpu_providers`, `deployments.listing_id` with its FK ON DELETE SET NULL);
- 022 (`idx_deployments_listing_id_fk`);
- 027 (`usage_records.billable_amount` / `billing_status`);
- 033 (currency convention).

Register it in `migrate.py` with marker = table plus guard trigger, dependencies 027 and 033. Add it to the test chain
after 046, and keep 050's number.

## 3. Attribution: `deployments.listing_id` (backend-owned)

Earnings attribute GPU usage to a provider by joining `usage_records.deployment_id`, then `deployments.listing_id`, then
`gpu_listings.provider_id`. `backend/inference/gpu_deployment_service.py` never sets `listing_id` when it creates the
deployment row (around lines 955–990). So today **all GPU earnings are unattributed**, and no settlement can be created.

The column, its FK and its index already exist, so **no schema change is needed**. The deployment service must write
the listing the customer chose. If the backend cannot tell the listing, leave it NULL; don't guess one. A backfill of
existing deployments, if wanted, is a separate data change that needs approval and must use a reliable mapping.

## 4. Amount definition (business decision needed)

The route sums `usage_records.billable_amount` of rows with `billing_status = 'billed'`, which is the list-price charge.
It doesn't net out coupon discounts (045) or refunds (033 / 036), and it doesn't say how taxes are treated. Before 047 is applied, the settlement owners must
decide whether provider gross is:
- **(a)** billable at list price (today's code), or
- **(b)** the amount actually debited from the customer's wallet: the usage debit minus linked refunds.

(b) can be derived from `wallet_transactions` (idempotency key `usage:<id>:charge` and `parent_transaction_id`) without
new tables. Either way, store the definition's version on the row only if the definition is ever expected to change.

## 5. Related fixes outside the database (settlement or backend owners)

- Mark-paid should map 42P01 / PGRST205 to 503, as create does.
- `deployments.listing_id` must be written at creation (section 3).
- The settlement number uses the first 8 characters of the provider UUID. The table's `UNIQUE (settlement_no)` will
  refuse a rare prefix collision within one month (23505, reported as "already exists"). Use the full id or the row id
  if that is not acceptable.

## 6. Outstanding decisions and dependencies (status 2026-12-25)

047 stays **reserved**: no file is created and nothing is applied. The design above is ready for review, but it
shouldn't be written as a migration until both open items below are resolved. Each workstream owns a different part:

**Database (Anjana): ready, waiting.**
- The table, constraints, guard trigger, indexes, RLS and grants in section 2.
- Registration in `migrate.py` and the test chain.
- No database change is needed for attribution: `deployments.listing_id`, its foreign key (ON DELETE SET NULL) and
  `idx_deployments_listing_id_fk` already exist.
- Creating and applying 047 each need explicit approval.

**Backend (deployment service): open, blocks provider attribution.**
1. `backend/inference/gpu_deployment_service.py` must write `deployments.listing_id` when it creates the deployment row.
   Until it does, every GPU usage row is unattributed and no settlement can be created.
2. If the listing can't be determined, leave it NULL; never guess.
3. Any backfill of past deployments is a separate data change that needs approval and a reliable mapping.
4. Mark-paid in `adminEarningsApi.js` should treat a missing table (42P01 / PGRST205) as 503, as create already does.

**Business / settlement: open, blocks the amount columns' meaning.**
5. Decide what provider gross is:
   - (a) list price: `billable_amount` of billed usage, today's code; or
   - (b) the amount actually charged after coupon discounts and refunds.
   Also decide whether taxes are included or excluded.
   The answer decides the earnings query, not the table. If it may change later, add a column recording the definition
   used.
6. Confirm the 12 % platform fee and the monthly period. The proposed table keeps `fee_rate` per row, so a later change
   doesn't rewrite past settlements.

**Order:** decisions 1 and 5, then the backend change and earnings query, then the 047 file (database), then review and
approval, then apply to Development. Production follows only with its own approval.
