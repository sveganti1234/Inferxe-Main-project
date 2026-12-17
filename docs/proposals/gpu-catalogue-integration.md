# GPU catalogue and provider onboarding: shared contract

**Status:** agreed 2026-12-17 by Anjana (database) and Diya (GPU Provider Onboarding). This file replaces the earlier proposal, which used `gpu_providers.status` as the approval source; that approach is withdrawn.

**Implementation status (2026-12-17, later the same day):**
- Migrations written and tested locally, **not applied anywhere**: `042_provider_operational_status.sql` (P1), `043_gpu_catalogue_listing_source.sql` (C1). R1 is not needed: upstream `039_provider_onboarding.sql` / `040_provider_archival.sql` already record the onboarding schema (registered in `migrate.py` by `docs/handoff/patches/post-merge-registry.patch`).
- Decisions that replace the [Verify] items below: one-way sync (`operational_status` -> `status`; legacy-only or conflicting writes fail with IXP01); legacy `status` gains `suspended` and defaults to `pending`; `owner_user_id` and `gpu_listings.provider_id` are ON DELETE RESTRICT; a provider listing's `provider_id` and every listing's `listing_source` are immutable (IXP02/IXP03); eligibility lives in the view `customer_gpu_catalog`; a platform listing records a hosting provider only when the admin names one explicitly.
- Checkout (§7) moved to Deployments: the gateway's quote and order creation return 410. The view decides which database listings are eligible; it does not price offering-only GPUs (that stays with the Deployments quote).
- Still owned by others: Diya's provider routes (`docs/handoff/DIYA_PROVIDER_STATUS_CHANGE_REQUEST.md`), the admin listing route and sample-data gate (patches, after the merge). See `docs/handoff/README.md`.

**Labels:**
- **[Confirmed]** means agreed by both owners.
- **[Verify]** means an implementation detail that still needs technical verification or a decision before anyone builds it.

The "Dev" column below is the inferxe_Development schema, read-only, on 2026-12-16. Sources:
- a read-only catalogue session (`information_schema` and `pg_constraint`);
- the verified schema dump in backup `full-before-021e-20261216-155439`.

Production was not inspected. Its last snapshot (2026-11-30, `docs/DATABASE_SCHEMA_REFERENCE.md`) has none of the onboarding columns.

Related documents:
- `docs/WALLET_ORDERS_AND_REFUNDS.md` covers orders, the wallet and refunds.
- `database/migrations/MIGRATIONS.md` covers migration status.
- `docs/DATABASE_SCHEMA_REFERENCE.md` holds the production snapshot.

---

## 1. Architecture and responsibilities

```
Super Admin --(admin listing APIs)------------------+
Provider (Cognito) --(provider listing APIs)--------+--> gpu_listings ---+
Super Admin / Provider --(onboarding, Diya)--> gpu_providers ------------+
                                                                         v
                         one server-side eligibility rule (section 6) --> customer catalogue (workspace API)
                                                                      \-> checkout quote and order (section 7)
```

| Component | Responsibility | Owner |
|---|---|---|
| `gpu_listings` | **The single source of truth for the customer-facing catalogue.** [Confirmed] | Anjana (catalogue) |
| `gpu_providers` | Provider identity, onboarding (review) state, operational state, ownership. [Confirmed] | Diya |
| Provider onboarding UI and APIs | Create and submit a provider; review, approve and reject; archive. | Diya. Others must not change them without her agreement. |
| Gateway (`backend/api/supabaseApi.js`) | Customer catalogue and checkout eligibility; admin and provider listing APIs; derives the identity from the verified Cognito token or admin session. | Anjana, with the shared APIs coordinated with Diya |
| Deploy flow and live provider offerings (`/api/v1/gpu/offerings`, inference service) | **Out of scope; unchanged in this phase.** [Confirmed] | — |
| `gpu_inventory`, browser storage, sample cards | **Legacy. To be removed from the catalogue path** (section 10). | — |

## 2. Database contract

### 2.1 `gpu_providers`

| Column | Dev today | Contract | Status |
|---|---|---|---|
| `id` uuid PK, `name`, `slug` (UNIQUE), `region`, `integration_metadata`, timestamps | present | unchanged | [Confirmed] |
| `company_name`, `contact_name`, `business_email`, `operating_regions` (jsonb array, CHECK), `integration_mechanism` | present on dev, **not in any migration** | kept as they are; recorded in git by a reconciliation migration | [Confirmed] |
| `onboarding_status` | present: NOT NULL, default `'draft'`, CHECK `draft, submitted, under_review, approved, rejected`, index `idx_gpu_providers_onboarding_status` | unchanged | [Confirmed] |
| `submitted_at`, `reviewed_at`, `rejection_reason` | present | unchanged | [Confirmed] |
| `reviewed_by`, `archived_by` | present: uuid, FK → `admin_users(id)` ON DELETE SET NULL, indexed | unchanged | [Confirmed] |
| `archived_at` | present, with partial index `WHERE archived_at IS NULL` | an archived provider is one with `archived_at IS NOT NULL` | [Confirmed] |
| `operational_status` | **missing** | NOT NULL, default `'pending'`, CHECK `active, inactive, pending, maintenance, suspended` | [Confirmed] |
| `status` (legacy) | present: default `'active'`, CHECK `active, inactive, pending, maintenance` | **kept temporarily and kept in sync** with `operational_status` (section 10) | [Confirmed] |
| `owner_user_id` | **missing** | `text`, NULL allowed, FK → `profiles(user_id)`, **not unique**, indexed | [Confirmed] |

Other indexes present on dev and kept: `idx_gpu_providers_business_email` (on `lower(business_email)`, partial), `idx_gpu_providers_submitted_at`.

**Type check (done):** `profiles.user_id` is `text` (the Cognito id, primary key) on dev and in the baseline, so `owner_user_id text` matches. Every other user link in the schema uses the same pattern.

**[Verify]:**
- The ON DELETE rule for `owner_user_id`. Proposed: `RESTRICT`, so that a profile with providers can't be deleted.
- A partial index `WHERE owner_user_id IS NOT NULL`.

### 2.2 `gpu_listings`

| Column | Dev today | Contract | Status |
|---|---|---|---|
| `id` uuid PK, `name`, `gpu_model`, `vram`, `architecture`, `bandwidth`, `tflops`, `region`, timestamps | present | unchanged | [Confirmed] |
| `provider_id` | uuid, FK → `gpu_providers(id)` ON DELETE SET NULL, indexed | provider listing: the owning provider, required. Platform listing: optional; when set, it is the external hosting provider. | [Confirmed]. Using `provider_id` to record the hosting dependency is [Verify]. |
| `listing_source` | **missing** | NOT NULL, `platform` or `provider`, **can't change after creation**; existing rows become `platform` | [Confirmed] |
| `status` | CHECK `available, paused, maintenance, unavailable`, default `'available'`, indexed | unchanged. "Retired" = `unavailable`. | [Confirmed] |
| `quantity` | integer ≥ 0 | unchanged | [Confirmed] |
| `hourly_price` | numeric(12,2), CHECKs: ≥ 0, > 0 (026), not NaN | unchanged ("valid positive price") | [Confirmed] |
| `currency` | char(3), default INR | unchanged. Checkout accepts INR only today (section 7). | existing |

New constraints [Verify: names and the exact mechanism]:
- `CHECK (listing_source IN ('platform','provider'))`.
- `CHECK (listing_source <> 'provider' OR provider_id IS NOT NULL)`.
  - With the existing ON DELETE SET NULL, deleting a provider that still owns listings then **fails** rather than turning them into platform listings ("never silently convert", section 5).
  - Whether to change the foreign key to `RESTRICT` explicitly is [Verify].
- A BEFORE UPDATE trigger refuses any change to `listing_source`. Whether a provider listing's `provider_id` may change is [Verify]; proposed: it may not.

### 2.3 Related tables (unchanged)

- `saved_gpu_listings.listing_id` → `gpu_listings` ON DELETE **CASCADE**.
- `deployments.listing_id` → `gpu_listings` ON DELETE SET NULL.
- `orders.details.listing_id` is free text, not a foreign key.

These dependencies are why listings are retired and never hard-deleted (section 5).

## 3. Provider ownership and Cognito identity [Confirmed]

- Cognito authentication doesn't change. The gateway verifies the Cognito token (`authenticateCognitoRequest`) and reads `claims.sub`. That value equals `profiles.user_id`, because the profile is created by the existing Cognito profile sync.
- **Ownership is always derived on the server.** A provider caller's providers are `SELECT … FROM gpu_providers WHERE owner_user_id = claims.sub`.
  - A provider id from the browser is only a selector. It must match one of the caller's own providers, otherwise the call returns 404.
  - It is never used to authorize anything.
- **One Cognito user may own several providers.** There is no UNIQUE constraint.
- `owner_user_id IS NULL` is allowed for providers a Super Admin creates before an account is linked. Linking an account is a Super Admin action.
- Supabase Auth (`auth.users`) is not used. It has 0 rows on dev, so it can't be the target of the ownership foreign key.

[Verify]:
- Whether provider APIs also require `profiles.role = 'provider'`.
- The current gateway customer context rejects only `role = 'admin'`.

## 4. Onboarding and operational status [Confirmed]

The two fields are independent:

| | `onboarding_status` (review) | `operational_status` (service) |
|---|---|---|
| Values | draft → submitted → under_review → approved / rejected | active, inactive, pending, maintenance, suspended |
| Default for a new provider | `draft` | `pending` |
| Changed by | onboarding flow (Diya): submit (provider); review, approve, reject (Super Admin) | Super Admin operations |
| Rejection | sets only `onboarding_status = 'rejected'` | unchanged |
| Suspension | unchanged | sets only `operational_status = 'suspended'` |
| Approval | sets only `onboarding_status = 'approved'`; **does not activate** the provider | stays as it was until set separately |

- **Archiving:** set `archived_at` and `archived_by`. Archive a provider instead of deleting it when billing, rental or audit records depend on it.
- **No cascades:** rejection, suspension or archiving never changes individual listings' `status`. Their listings are hidden by the eligibility rule when read (section 6).

[Verify]:
- The allowed transitions, for example whether `rejected` can return to `draft` or `submitted`. That is Diya's flow.
- Whether a Super Admin can set `active` before approval. It is allowed by the fields, but provider listings stay hidden until approval either way.

## 5. Listing ownership and lifecycle [Confirmed]

| | Platform listing | Provider listing |
|---|---|---|
| `listing_source` | `platform` | `provider` |
| Created by | Super Admin (admin listing API) | the provider's owner (provider listing API); the owner comes from the token |
| `provider_id` | NULL, or the external hosting provider | the owning provider, required |
| Initial `status` | set by the Super Admin | **`paused`, always** (the server forces it) |
| Becomes `available` | Super Admin | **Super Admin** (admin approval), and only counts for customers once the provider is eligible (section 6) |
| Price and quantity changes | Super Admin | the approved provider (own listings only), or a Super Admin; validated and audit-logged |
| Pause, activate, retire | Super Admin | Super Admin |

- **Retire** = `status = 'unavailable'`. **Never hard-delete** a listing that has billing, rental, saved or audit dependencies. A hard delete would cascade into customers' saved lists and leave orders pointing at nothing.
- **Never convert** a provider listing into a platform listing, or the reverse.

[Verify]:
- Whether an approved provider may change its own listing's `status` (for example pause its own listing). The decision names only price and quantity; the proposal is that status stays admin-only.
- Price limits (minimum, maximum) and quantity limits.
- What happens when an available listing's price changes: it applies to new quotes and orders only. Existing orders keep their recorded price, which the current order code already does.

## 6. Customer catalogue eligibility (enforced on the server) [Confirmed]

A listing is customer-facing **only** if all of the rules for its kind hold.

**Provider listing:**
- `listing_source = 'provider'`;
- `p.onboarding_status = 'approved'`;
- `p.operational_status = 'active'`;
- `p.archived_at IS NULL`;
- `l.status = 'available'`;
- `l.quantity > 0`;
- `l.hourly_price > 0`.

**Platform listing:**
- `listing_source = 'platform'`;
- `l.status = 'available'`;
- `l.quantity > 0`;
- `l.hourly_price > 0`;
- if `l.provider_id` is set (external hosting): `p.operational_status = 'active'` and `p.archived_at IS NULL`. Onboarding status doesn't matter here.

The same rule in SQL:

```sql
l.status = 'available' AND l.quantity > 0 AND l.hourly_price > 0
AND ( (l.listing_source = 'provider' AND p.id IS NOT NULL AND p.onboarding_status = 'approved'
       AND p.operational_status = 'active' AND p.archived_at IS NULL)
   OR (l.listing_source = 'platform' AND (l.provider_id IS NULL
       OR (p.operational_status = 'active' AND p.archived_at IS NULL))) )
```

**Rules:**
- The catalogue response contains only eligible listings.
- **Provider fields sent to customers:** `id`, `name`, `slug`, `region` only. Only providers of eligible listings are included, so the names of pending, rejected or suspended providers are never sent. Onboarding, contact, review and ownership fields are never sent. [Confirmed]
- Frontend filtering is never relied on. The browser only displays what the server returns.
- Saved listings: saving requires an eligible listing. Saved listings that become ineligible are shown as unavailable and can only be removed (current behaviour).

[Verify]:
- **Where the rule lives.**
  - Proposed: one database view `public.customer_gpu_catalog` (with `security_invoker`, SELECT for `service_role` only), read by both the catalogue and checkout.
  - The alternative is one shared gateway function.
  - Either way there must be exactly one definition.
- **Cache refresh.** The catalogue cache (30 seconds, per process) must be cleared on admin and provider writes. Other gateway processes may still show the old data for up to 30 seconds.

## 7. Checkout eligibility and validation (enforced on the server) [Confirmed]

- The quote (`POST /api/customer/orders/quote`) and order creation (`POST /api/customer/orders`) both re-read the listing **through the same eligibility rule** at request time. Anything not eligible returns 404 "This GPU listing is not available."
- The price comes only from the stored listing at request time. Totals, statuses, currency and payment fields sent by the browser are ignored. This is implemented today for listing status; the provider rules are not yet enforced.

Current checkout rules (implemented, unchanged):
- `listing_id` must be a uuid;
- INR listings only;
- `duration_hours` a whole number from 1 to 720;
- coupons checked on the server;
- 18% GST;
- one idempotent wallet charge per order;
- refund policy as in `docs/WALLET_ORDERS_AND_REFUNDS.md`.

**[Verify]:** the gap between the eligibility read and the wallet charge is small, and an order placed in that gap succeeds. Decide whether to accept this or lock the listing row.

## 8. API responsibilities

| API | Who | Behaviour | Status |
|---|---|---|---|
| `GET /api/customer/workspace` (catalogue part) | Customer (Cognito) | eligible listings plus approved provider fields (section 6) | change needed |
| `POST /api/customer/orders/quote`, `POST /api/customer/orders` | Customer | section 7 | change needed (provider rules) |
| `POST /api/customer/saved-listings` | Customer | only eligible listings can be saved | change needed |
| `GET /api/admin/data/gpu-listings` | Super Admin | all listings, every status, with provider status; **shared** with the Provider Management pages | new |
| `POST /api/admin/data/gpu-listings` | Super Admin | creates a platform listing. Provider: none, or an explicit hosting provider. **Upstream code currently assigns the first active provider; this must change.** | exists on `origin/development` |
| `PATCH /api/admin/data/gpu-listings/:id` | Super Admin | price, quantity, status (pause, activate, retire); validated; audit row; cache refresh | new |
| Provider listing APIs (create, list own, update own price and quantity) | Provider (Cognito owner) | ownership from the token; source forced to `provider`; new listings forced to `paused` | new; payload agreed with Diya |
| Onboarding APIs (submit, review, approve, reject, suspend, archive, link owner) | Provider / Super Admin | write `onboarding_status` / `operational_status` / `archived_*` / `owner_user_id`, **never the legacy `status`** | Diya |

**Admin listing data comes from the server.** The admin listings table, its status actions and price edits currently use browser storage and `gpu_inventory`; they move to the APIs above. The Provider Management pages reuse the shared admin listing APIs. Provider-specific actions keep requiring Super Admin.

**[Verify] (conflict with the current code):**
- `/api/admin/data/*` accepts the roles `admin` **and** `superadmin` with permission `users:manage` (writes) or `users:view` (reads). The contract requires **Super Admin** for provider-specific actions.
- A dedicated permission is needed, and the role spelling (`superadmin` / `super_admin`, both accepted in parts of the code) needs settling.
- Admin audit records: `audit_logs.actor_user_id` references `profiles`, but admins live in `admin_users`. How admin actions are recorded needs to be agreed.

## 9. Authorization and RLS boundaries

- `gpu_providers`, `gpu_listings` and `gpu_inventory` have RLS enabled. `anon` and `authenticated` hold no privileges (verified on dev).
  - The dev policy on `gpu_providers` is `"Service role access on gpu_providers" TO service_role USING (true) WITH CHECK (true)`. It isn't in any migration yet.
  - `gpu_listings` has no policies.
- The browser never queries Supabase directly. All authorization happens in the gateway, from the verified Cognito token (customers, providers) or the verified admin session (Super Admin), using the service role.
- Any new view (`customer_gpu_catalog`) is SELECT for `service_role` only, revoked from `PUBLIC`, `anon` and `authenticated`.
- Provider routes check ownership in every query (`owner_user_id = claims.sub`), not only once at the start.

## 10. Migrations, dependencies and backward compatibility

Migrations (written 2026-12-17, tested on local throwaway PostgreSQL only, **not applied anywhere**):

| # | File | Needs | Content |
|---|---|---|---|
| R1 | (not needed) | — | Upstream 039/040 already record the onboarding columns, CHECKs, FKs, indexes and the service-role policy; they are present in the dev schema dump. |
| P1 | `042_provider_operational_status.sql` | 039, 040 | `operational_status` (backfilled from `status`, default `pending`, adds `suspended`), one-way sync trigger + mirror CHECK, `owner_user_id` (text, FK `profiles(user_id)` RESTRICT, indexed). |
| C1 | `043_gpu_catalogue_listing_source.sql` | 042 | `listing_source` (existing rows `platform`), CHECKs, guard trigger, FK RESTRICT, `customer_gpu_catalog`. |

**Legacy `status` during the transition [Confirmed, revised 2026-12-17]:**
- Keep `status` as a read-only mirror of `operational_status` (one-way). Writes that set only `status`, or both columns to different values, fail with IXP01.
- Don't rename or drop it until every reader and writer has moved over and been verified.

Known readers:
- `supabaseApi.js` `getGpuCatalog` (`.eq('status','active')`) and `WORKSPACE_SELECTS.gpu_providers`;
- upstream's admin listing create (`.eq('status','active')`);
- `backend/dev/mockSupabaseRest.js`;
- the frontend `GpuProvider` type (`features/customer/data/types.ts`) and test fixtures.

**Writers:** Diya's `adminProvidersApi.js` (upstream) creates providers with `status: 'pending'` (still accepted) and archives with `status: 'inactive'` (refused by 042 with IXP01). Her change request is `docs/handoff/DIYA_PROVIDER_STATUS_CHANGE_REQUEST.md`; ship it in the same window as 042. Supabase dashboard edits of `status` will also fail; edit `operational_status` instead.

**Sync details [decided 2026-12-17]:** legacy `status` accepts `suspended` too (mirror), and its default becomes `pending`.

**Other backward-compatibility rules:**
- Existing listings become `platform` and keep their current visibility.
- The customer API stops sending provider `status`, which changes the frontend type.
- Wishlist and order behaviour stay as they are.

**Legacy to remove after C1** (separate steps, with approval):
- `gpu_inventory` writes in `backend/notifications/service.py` (`process_gpu_listing_create`, `process_gpu_price_update`), its creation in `backend/notifications/db.py`, and the two notification routes' inventory part (keep the notifications);
- the admin browser listings: `MarketplaceWorkspace.tsx` `initialListings` and `inferxe_demo_provider_listings_v1`;
- the customer sample cards: `SAMPLE_GPU_LISTINGS`, the sample fallback in `GpusPage.tsx` and `WishlistPage.tsx`, and the sample default in `GpuListingCard.tsx`.

Removing the `gpu_inventory` table itself is later still, with a backup and approval.

## 11. Development vs Production

- **Development (inferxe_Development):**
  - Preserve every existing provider, listing and onboarding value.
  - Reconcile by migration only. Never recreate or overwrite onboarding fields.
  - Every apply goes through backup, local rehearsal, and the database owner's approval, then verification.
  - Live write tests need explicit approval and an exact cleanup.
- **Production:** untouched. No migration in this contract is approved for production.
  - Production's last snapshot has **none** of the onboarding columns, so R1 would add them there. That needs its own review.
- The repo's `MIGRATIONS.md` lists `038_gpu_prepaid_billing_and_coupons.sql` as applied to dev, but dev has **no `coupons` table** (checked 2026-12-16). That record must be corrected before numbering R1, P1 and C1.

## 12. Integration tests required (before release)

Run on a throwaway local PostgreSQL built from the migrations, through the real gateway routes (pattern: `docs/WALLET_ORDERS_AND_REFUNDS.md` §7):

**Visibility and checkout:**
1. Platform listing with no provider: visible and can be checked out.
2. Platform listing with a hosting provider in each operational state × archived: visible only when the provider is `active` and not archived; onboarding status is irrelevant.
3. Provider listing:
   - for each `onboarding_status` × `operational_status`, plus archived, visible only when the provider is approved, active and not archived;
   - approval alone (provider still `pending`) keeps it hidden.
4. Listing `paused`, `maintenance` or `unavailable`, quantity 0: hidden. For every hidden case, the quote and the order both return 404.
5. A price change between quote and order: the order uses the new server price. A listing that becomes ineligible between quote and order: 404.

**Provider APIs:**

6. A browser-sent `provider_id` or `listing_source` is ignored or refused. A provider can't read or modify another provider's listings. New provider listings are `paused`.
7. `listing_source` can't be changed. A provider listing can't be turned into a platform listing. Deleting a provider that still owns provider listings fails.

**Admin and the customer response:**

8. Admin create, PATCH price, quantity and status, and retire: saved to the database, audit row written, cache cleared. Customer and admin views show the same price and status.
9. The customer response contains only `id`, `name`, `slug`, `region` for providers, and no pending or rejected provider names.

**Migrations:**

10. Migrations R1, P1 and C1:
    - applied twice (no change the second time);
    - R1 is a no-op on a copy of dev's schema;
    - `status` and `operational_status` stay in sync both ways (including `suspended`);
    - each rollback is exact.

**Auth:**

11. Super Admin-only provider actions are refused for a plain `admin`, once the [Verify] item in section 8 is settled.

## Open [Verify] items (summary)

Resolved 2026-12-17: 1 (explicit hosting provider only), 2 (RESTRICT; provider listing's provider immutable), 6 (view `customer_gpu_catalog`; the gateway clears its cache on every write), 7 (gateway checkout retired; deployments hold money in the database), 9 (one-way sync, `suspended` mirrored, default `pending`; Diya's archive must change).

Still open:
3. Whether provider APIs require `profiles.role = 'provider'`.
4. Onboarding transitions (Diya); optional compare-and-set.
5. Whether providers may change their own listings' status; price and quantity limits.
8. Super Admin permission and role spelling (`superadmin`); how admin actions are written to `audit_logs`.
10. Fixing the `038` numbering and the false "applied" record before R1, P1 and C1 get numbers.
