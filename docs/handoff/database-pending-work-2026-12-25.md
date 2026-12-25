# Database pending work: proposals and contracts (2026-12-25)

Owner: Anjana (database). Status as of 2026-12-25: the database-owned work is closed. The only database change made was
migration 050, applied to inferxe_Development with approval. Everything else here is a decision record or a handoff to
another workstream, and none of that work has been done yet.
inferxe_Development facts come from read-only sessions on 2026-12-25 (`default_transaction_read_only=on`, rolled back).
Production was not accessed.

## 1. 021 `llm_health_check_history` privileges: migration 050

**Update:** applied to inferxe_Development on 2026-12-25 at about 06:00 UTC, with Anjana's approval, through
`migrate.py apply`. The before/after check passed 15 of 15. `service_role` now has SELECT and INSERT only. Not applied on Production.
The rest of this section describes the state before it was applied.

On Development, `service_role` has `SELECT, INSERT, TRUNCATE, REFERENCES, TRIGGER` (acl `arDxtm`, so MAINTAIN on
PostgreSQL 17 too). anon and authenticated have nothing. RLS is on, and the table has one policy
(`Service role full access on llm_health_check_history`, ALL, service_role). The owner is `postgres`, and the table has 3 rows.

021 grants SELECT and INSERT but never revokes Supabase's default privileges. The only user of the table is the
SQLAlchemy model in `backend/llm_health`, which inserts and reads rows. Nothing updates, deletes or truncates them.

`database/migrations/050_llm_health_check_history_service_role_grants.sql` revokes everything from service_role, then
grants SELECT and INSERT back. It doesn't touch RLS, the policy or the data, and it can safely be re-run. Its rollback is in
the file. It is registered in `migrate.py` (dependency: 021) and is in the test chain. **Applying it needs approval.**
Afterwards, run `migrate.py status`: the 050 marker should then read applied.

## 2. `038_saved_llm_models`: what "applied" means

038 is a strict subset of `000_baseline_schema.sql`, so on a database built from 000 its effects are already there.
The new marker checks 038's effects **by shape**, not just that the table exists:
- the 7 columns and their types;
- a foreign key on `user_id` to `profiles` ON DELETE CASCADE;
- unique (`user_id`, `model_id`);
- a CHECK on each of the 4 text columns;
- RLS on;
- nothing for anon or authenticated;
- SELECT, INSERT, UPDATE and DELETE for service_role (the API reads, upserts and deletes).

Development's table has other constraint names (`saved_llm_models_user_model_unique`, `char_length` checks), so neither
038 nor 000 created it as written. It matches 038's shape, and the marker reads applied there.

## 3. GPU capacity overrides on Development: kept unchanged (decision 2026-12-25)

Read-only state on 2026-12-25: 11 overrides and 22 history rows. The history is consistent for every override:
- versions are contiguous from 1;
- each update's `old_version` is `new_version - 1`;
- each override has exactly one `created` row;
- the latest history row equals the override's status, version and `updated_by`;
- 0 history rows disagree with their override's key.

| Key | Status | Finding |
|---|---|---|
| `55b29af2-…\|h100-sxm5\|Hyderabad, IN` | available v6 | Provider "seema" (approved, active) |
| `provider-e2e\|sample-gpu-105\|default` | available v1 | Orphan (matches no provider or offer) |
| `provider-ctrls\|sample-gpu-102\|default` | maintenance v1 | Orphan |
| `provider-sify\|sample-gpu-103\|default` | maintenance v2 | Orphan |
| `provider-yotta\|sample-gpu-101\|default` | maintenance v2 | Orphan |
| `mock\|mock-listing-6d37f0cb-…-0\|default` | maintenance v2 | Unit 0 of listing "NVIDIA L4" (platform, not activated) |
| `mock\|mock-listing-fac4a3f4-…-3\|default` | maintenance v1 | Unit 3 of listing "NVIDIA H100" (platform, not activated) |
| `platform\|mock-listing-810501f3-…-0\|default` | maintenance v4 | Unit 0 of "NVIDIA GB200 / GB300" (not activated) |
| `platform\|mock-listing-810501f3-…-1\|default` | maintenance v1 | Unit 1 of the same listing |
| `platform\|mock-listing-810501f3-…-3\|default` | paused v1 | Unit 3 of the same listing |
| `platform\|mock-listing-fac4a3f4-…-0\|default` | maintenance v1 | Unit 0 of "NVIDIA H100" |

**Decision: every override and every history row stays as it is.** None is restored, changed or deleted.

Why the 3 orphaned `maintenance` overrides (`sample-gpu-101/102/103`) are left alone:
- **They are harmless.** Their provider ids aren't `gpu_providers` ids, and their GPU ids are the GPU health mock collector's.
  No provider adapter offers such a key, so they block nothing a customer can select. Restoring them would change no
  behaviour.
- **A restore would have to be written with a real administrator id.** The only safe way is the admin capacity API, which
  records the signed-in admin. A direct SQL update would need an admin id supplied by an approver, and would add history
  rows for no functional gain.
- **The history is the audit record.** Overrides are never deleted (IXG02) and history is append-only for every role
  (IXG03). Leaving the rows alone keeps the full record of who changed what (see section 4 on `'admin'`).

The 6 `mock-listing-*` overrides name real Development listings, unit by unit, under two prefixes (`mock|` and
`platform|`). No code in this repository or its Git history builds such keys, so another build wrote them. None of these
listings is activated, so customers see none of them. Whoever owns that build decides whether they are deliberate test
state.

**Future cleanup** needs explicit approval. It should go through the admin capacity API
(`POST /api/admin/capacity-overrides/:id/restore` with `expected_version`, signed in as a real superadmin), so the
history records that administrator. Restore to `available`; never delete. A direct-SQL route is a last resort: it would
also need approval and a real `admin_users.id`, and should use the version filter so a concurrent change isn't
overwritten.

## 4. Handoff: administrator attribution (`updated_by`). Owner: backend / deployment

**Issue.** Every override and history row on Development has `updated_by` / `changed_by` = `'admin'`. That matches no
`admin_users.id` and no email (9 admin users: 1 superadmin, 8 admins). The history can't show which administrator made a
change.

**Evidence that this repository is not the source:**
- `backend/api/adminCapacityOverridesApi.js` sets `updated_by: adminId(admin)` on create (line 174), update (line 202) and
  restore (line 210).
- `adminId()` (line 81) returns the verified session's `admin.id` or `admin.sub`, trimmed to 128 characters, and the route
  answers 401 if it is empty.
- `admin` comes from `verifyAdminRequest` (`backend/api/supabaseApi.js:771`), then `verifyAdminSession`
  (`backend/auth/adminAuth.js`), then the admin session store.
- No code, commit, branch or stash in this repository writes the literal `'admin'`.

So the rows were written by a build that isn't in this repository, or by a client that called the database or PostgREST
directly with the service-role key.

**Source found (2026-12-25, when origin/development was merged).** Upstream commit `78156e1` ("Sync GPU health capacity
overrides and mock listing changes with development") adds a second writer: `PUT /api/v1/gpu/health/capacity`
(`backend/gpu_health/routes.py`, `backend/gpu_health/capacity_service.py`).
- The route passes `updated_by=req.updated_by or "admin"`, and `upsert_capacity_override` falls back to `"admin"` again.
- The route *is* admin-only (`backend/inference/main.py` mounts the router with `Depends(require_admin_session)`), but the
  verified administrator's id is never passed on, so every write is recorded as `'admin'`.
- Callers in the merged frontend: `updateGpuCapacityStatus` (`frontend/src/lib/gpuHealthApi.ts`), called by
  `MarketplaceWorkspace.tsx` on every listing edit and status change of a provider-backed listing, without an
  administrator id.
- This matches the `'admin'` rows and the `mock-listing-*` / `platform|` keys on Development.

**It must be corrected by its owner before it is used for administrator capacity changes:**
- take the administrator id from the verified session (`require_admin_session`), never from the request body or a
  constant;
- send `expected_version` for optimistic concurrency.

The merge kept this endpoint and its Marketplace callers unchanged. The admin dashboard's Capacity tab keeps
`GpuCapacityPanel`, which uses the Node admin API (`/api/admin/capacity-overrides`) and records the signed-in
administrator. The upstream inline Capacity tab was not taken (decision by Anjana, 2026-12-25).

**The database is correct as it is:**
- `updated_by` is required, 1–128 non-blank characters;
- the audit trigger (SECURITY DEFINER) copies `updated_by` and `reason` into the history, which no role can update,
  delete or truncate.

`updated_by` has no foreign key by design: admins can be Cognito or local users, and neither is guaranteed to be in
`admin_users`. **No migration is proposed, no constraint is weakened, and existing history is not rewritten.**

**Integration boundary.** The admin capacity API route (`handleAdminCapacityOverridesApi`, reached through
`handleAdminApi` in `supabaseApi.js`) is the only supported writer. The database trusts whatever `updated_by` that writer
sends.

**Required backend correction:**
1. Find the build or client that wrote `'admin'` (check deployed admin backends and any scripts holding the service-role
   key) and retire it, or route it through the admin capacity API.
2. Every write must pass the authenticated administrator's id from the verified session, never a constant or a
   client-supplied value.
3. Optionally, the route can refuse placeholder identities such as `'admin'`. That is backend validation; the database
   won't hard-code it.

**Expected result:** new history rows carry a real administrator id. The existing `'admin'` rows stay as historical fact.

## 5. Handoff: coupon reservation integration (045). Owner: GPU prepaid backend

**Database: verified and unchanged.** Section 1o of the harness tests `coupon_reserve`, `coupon_attach_redemption` and
`coupon_release_redemption`, and all of it passes:
- discounts: percent capped by max, half-up to paise, flat never above the base;
- error codes: IXC01–IXC06 and 22023;
- idempotent replay;
- `per_user_limit` and the 1-hour rule for unlinked reservations;
- attach-once and release semantics;
- concurrency: 8 simultaneous reservations against `max_uses` 3 give exactly 3 successes and 5 IXC04 refusals;
- grants: `service_role` only; the functions are SECURITY DEFINER with an empty `search_path`.

The row lock (`FOR UPDATE` on the coupon) serialises reservations of one code, and the count is taken after the lock.
No new tables or functions are needed.

**Gap: backend.** Nothing calls these functions yet.
- `backend/inference/supabase_deployments.py` `count_coupon_redemptions` (about line 250) counts redemptions over REST
  before the hold. Two concurrent checkouts both see room, so `max_uses` / `per_user_limit` can be exceeded.
- `gpu_deployment_service.py` (about lines 1021–1031) calls `record_coupon_redemption` *after* the wallet hold and
  deployment, catches every exception and only logs a warning. A failed insert leaves a discounted deployment with no
  redemption, uncounted against the limits.

**Function contract**

| Function | Returns | Errors |
|---|---|---|
| `coupon_reserve(p_user_id text, p_code text, p_base_inr numeric, p_reservation_key text, p_portal_scope text DEFAULT 'gpu')` | one row: `redemption_id, coupon_code, discount_type, discount_value, discount_amount_inr, created` | IXC01 invalid / inactive / out-of-scope; IXC02 outside the validity window; IXC03 below the minimum subtotal; IXC04 `max_uses` reached; IXC05 `per_user_limit` reached; IXC06 key reused with other terms; 22023 bad input |
| `coupon_attach_redemption(p_user_id text, p_redemption_id uuid, p_deployment_id uuid DEFAULT NULL, p_order_id uuid DEFAULT NULL)` | `true` if linked, or already linked to these ids; `false` otherwise | none for normal use |
| `coupon_release_redemption(p_user_id text, p_redemption_id uuid)` | `true` if a `reserved` redemption was released; `false` if not found, another user's, already released or applied | none for normal use |

**Transaction behaviour.** The backend calls the database over PostgREST, so each RPC is its own transaction. There is
no transaction spanning reserve, hold and launch. Correctness comes from ordering and compensation:
1. **Reserve first.** Call `coupon_reserve(...)` before the wallet hold, with a `reservation_key` that stays the same
   across retries of one checkout (for example the deployment request's idempotency key) and `base_inr` in whole paise.
   Retrying with the same key returns the same redemption (`created = false`), so retries never double-count.
2. **Hold the discounted amount**, `base - discount_amount_inr`. Compare amounts numerically: a flat discount equal to the
   base comes back with the base's own scale.
3. **Attach** with `coupon_attach_redemption(user_id, redemption_id, deployment_id, order_id)` once the deployment or
   order row exists. **Remove the old `record_coupon_redemption` insert**: the unique index on `deployment_id` would refuse
   a second row.
4. **Compensate.** If the hold, the deployment insert or the launch fails, call
   `coupon_release_redemption(user_id, redemption_id)`. If that call itself fails, log it as an error (not a warning) and
   leave it: an unlinked reservation stops counting after 1 hour.
5. **Settlement.** 038's `gpu_settle_reservation` marks the redemption `applied`. An applied redemption can't be released.

**Concurrency.** Don't count redemptions in the backend at all: the database's row lock is the limit check. Concurrent
checkouts of the same code queue for a moment on the lock; there is nothing to retry except on transport errors, and then
with the same key.

**Error propagation (fail closed).**
- Any error from `coupon_reserve` means "coupon not applied". Return a 4xx with the reason (IXC01–IXC05 → "invalid /
  expired / below minimum / limit reached"; IXC06 or 22023 → a request error), or continue without the discount only if
  the customer agreed to that.
- Never treat an error as zero uses, and never swallow it.
- `wallet_billing.py` (about lines 454 and 489) falls back only on `42883`; a PostgREST missing-function error
  (`PGRST202`) should be handled the same way.

**Minor database observations (no change proposed):**
- A replay after the coupon expires or is deactivated returns IXC02 / IXC01 instead of the existing reservation.
- Attach doesn't check that the deployment belongs to the same user; the backend passes only its own ids.
- Release also releases a reservation that is already attached.
- Unlinked reservations older than an hour stop counting but aren't swept (documented `shortcut:` in 045).

## 6. Handoff: settlement (047). Owner: settlement workstream

047 stays reserved: no file, no table. The database design is in `docs/handoff/047-settlement-database-proposal.md`.
It can't be finalised until two decisions are made (section 6 of that file):
1. **Backend:** deployment creation must populate `deployments.listing_id`.
2. **Business:** provider earnings at list price, or at the amount actually charged after discounts, refunds and taxes.

## 7. Status and remaining work

| Item | Status | Owner |
|---|---|---|
| 050: narrow `service_role` on `llm_health_check_history` | **Done:** applied and verified on inferxe_Development (2026-12-25, 15/15). Not on Production. | Database (closed) |
| 038 shape-based marker | **Done:** reads applied on Development. | Database (closed) |
| Registered migrations on Development | **All 48 read applied** (read-only, 2026-12-25) | Database (closed) |
| GPU capacity overrides | **Kept unchanged** (section 3). Future cleanup: explicit approval, admin capacity API, real admin id. | Admins, with approval |
| `mock-listing-*` overrides | Keep or restore | Owner of the build that wrote them |
| `'admin'` attribution | **Open:** fix `PUT /api/v1/gpu/health/capacity` (from `78156e1`) and its Marketplace callers (section 4) | Owner of `backend/gpu_health/capacity_service.py` / backend |
| Coupon reservation integration | **Open:** adopt the contract (section 5) | GPU prepaid backend |
| `deployments.listing_id` population | **Open** | Backend (deployment service) |
| Earnings amount definition | **Open:** decision | Business / settlement |
| 047 settlement migration | **Reserved:** waits for the two items above | Settlement workstream (database review by Anjana) |
| Any of the above on Production | Not started; needs a separate approval | Anjana |
