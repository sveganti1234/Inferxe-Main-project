# Backend, integration and security readiness: 2026-11-30 to 2026-12-01 (second to thirteenth passes)

This is for the Inferxe team and whoever approves production changes. It covers backend, database, authentication, notifications and deployment.

**Out of scope for this pass:** workspace storage and quotas, notebooks, frontend UI, real payments, real GPU providers.

**Nothing was committed, pushed, deployed or applied to any database.**
- **Production database:** queried read-only only. Each session was forced read-only with `set_session(readonly=True)` and confirmed with a refused write. (A startup option alone is ignored by the Supabase pooler.)
- **Migrations:** tested on a local PostgreSQL 18 cluster.
- **Teammate-owned files:** were not edited. Their fixes are patches in `docs/proposals/`.

**Status labels:**
- **COMPLETED:** implemented and verified by tests.
- **PARTIALLY COMPLETED:** done in part; the rest is named.
- **PENDING APPROVAL:** ready; needs a named person's approval.
- **PENDING:** not started or needs work.
- **BLOCKED:** cannot proceed without something external.

## Thirteenth pass (2026-12-01): release-candidate hardening

**Scope and safety:**
- **Excluded:** GPU providers, Paytm, notebook isolation.
- **Nothing staged, committed, pushed, deployed or applied to production;** production was not contacted.
- **Git:** all 5 stashes unchanged.
- **Backup:** `C:\Users\anjana\inferxe-backups\pre-phase13-20261201\` (tar of all changed files, plus per-file copies).
- **GPU Health:** there were no teammate GPU Health changes in the tree to integrate (only this effort's own).

### 1. Changes

| Area | Change | Verified by |
|---|---|---|
| **Cognito: no production fallback** | The production pool and client ids were hard-coded as defaults in `main.tsx` (Amplify) and `authStore.ts` (token checks), so a build or dev server without configuration silently used production. New `frontend/src/lib/cognitoConfig.ts` is the only source: it validates the pool id, client id, region consistency and placeholders, and the hosted UI must be complete with absolute URLs. **`vite build` fails** with a list of the problems (`vite.config.ts`); **`main.tsx` shows a configuration-error page** instead of starting; `authStore` treats tokens as implausible when unconfigured (no crash on import). | `cognitoConfig.test.ts` (5); a build with a placeholder client id fails before writing output; the normal build passes |
| **Frontend tests were non-deterministic** | They depended on the developer's `frontend/.env` (Vitest loads it) and on the production fallback. Six test files minted tokens with the production pool and client ids. `vitest.config.ts` now pins **test-only** Cognito values, and the tests use them. **No production Cognito id remains in `frontend/src` or `backend`.** | Frontend 555/555 |
| Environment templates | Pool and client ids marked **required** (no default); hosted-UI variables commented out (optional, all three or none), with the callback rules | Review |
| **Migration tool** | New `database/scripts/migrate.py`. **`status`:** a read-only session showing which of 007, 008 and 013 to 018 are applied (catalog markers), with approvers and what needs each. **`apply <file> --confirm <file>`:** one file at a time through psql, with `ON_ERROR_STOP` and `lock_timeout` 5 s; it refuses unknown files, repeats and missing dependencies, then re-checks. It reads only `MIGRATION_DATABASE_URL`, never `.env`. The markers for 013 and 014 were strengthened after the first run showed earlier migrations could make a single-object check look applied. | New `test_migrations.py` section 1g (9 checks) on a database in production's state; a probe on a fully migrated database shows all 8 applied |
| RAG configuration | `render.yaml` declares `OLLAMA_BASE_URL` (optional, `sync: false`). Documented: with no Ollama the chatbot answers from its curated fallback, and admin uploads are refused as `failed`. **The Chroma store is not persistent on the free Render plan** (vectors lost on deploy or restart): attach a disk, or use a managed store, before relying on uploaded documents. | RAG suite (33/33 with ChromaDB) |
| Deployment checklist | Cognito requirement and build failure; the migration tool; authentication, storage and RAG smoke tests; RAG limits; disabled features | — |

**Ollama:** still not installed (installing it needs an installer and multi-GB models). Answer generation remains untested; the exact requirement is in the checklist, section 5.

**Integration review:**
- **No duplicates or unused dependencies:** none beyond those removed in passes 11 and 12.
- **Admin-cookie logic:** one implementation (`notifications/auth.py`, reused by `inference/admin_auth.py`).
- **Authentication flows:** re-run end to end (gateway 43/43, Chrome 21/21) with the new frontend configuration.

### 2. Results

| Suite | Passed | Failed | Skipped | Twelfth pass |
|---|---:|---:|---:|---|
| Node backend (Node 24.23.0) | 236 | 0 | 13 | same |
| Python inference + providers + GPU Health | 549 (+111 subtests) | 0 | 1 | same |
| Notifications | 323 | 0 | 17 | same |
| Notifications, live on a migrated PostgreSQL | 339 | 0 | 25 | same |
| RAG (system / with ChromaDB) | 28 / 33 | 0 | 1 / 0 | same |
| `backend/tests` + `search` | 48 | 0 | 6 | same |
| Database migrations | 131 | 0 | 2 | 122 |
| Frontend | 555 | 0 | 0 | 550 |
| TypeScript, production build | pass | | | same |
| Gateway end to end (memory / supabase) | 43 / 43 | 0 | – | same |
| Admin browser end to end (Chrome) | 21 | 0 | – | same |

### 3. Release-candidate status

**Ready:**
- **Code:** verified locally across all suites.
- **Remaining steps before release:**
  1. Owner reviews and commits.
  2. **Confirm the `VITE_COGNITO_*` values in Vercel** (builds now fail without them).
  3. A Render preview build.
  4. The approved migrations (016, 008) through `migrate.py`.
  5. One coordinated backend-plus-frontend release.

**External blockers:**
- a staging Cognito pool and mailbox;
- Ollama (and a persistent disk) for RAG;
- a read-only production schema dump;
- Docker or a Render preview;
- migration approvals.

## Twelfth pass (2026-12-01): browser verification, RAG on ChromaDB, deployment preparation

**Scope and safety:**
- **Excluded:** GPU providers, Paytm, notebook isolation.
- **Nothing staged, committed, pushed, deployed or applied to production;** production was not contacted.
- **Git:** all 5 stashes unchanged.
- **Backup:** `C:\Users\anjana\inferxe-backups\pre-phase12-20261201\` (tar of all 123 changed files, plus copies of `App.tsx`, `render.yaml` and both `.env.example` files).
- **No tools were installed on the machine:**
  - **Chrome:** the installed one, driven by `playwright-core` 1.49.1 in the session scratchpad (no browser download);
  - **ChromaDB 1.5.9:** in a scratchpad virtual environment (`--system-site-packages`); the system Python is unchanged;
  - **Node 24.23.0:** portable, as before.

**The deployment checklist is now its own document:** [`docs/DEPLOYMENT_CHECKLIST.md`](DEPLOYMENT_CHECKLIST.md) (order, migrations, environment variables, health checks, smoke tests, rollback, limitations).

### 1. Verification

| Area | Result |
|---|---|
| **Admin authentication in a real browser** | New `database/scripts/admin_browser_e2e.py` (+ `.mjs`, `serve_dist.mjs`): the built frontend is served with `/api` forwarded to the isolated gateway (the same `.env`-free stack as `gateway_e2e.py`), and Chrome is driven headless. **21/21** (list below). |
| Cognito | **Offline only** (the token matrix, sign-in sync and profile-state tests pass). No staging pool or mailbox: sign-up, verification, refresh and sign-out live are **not tested**. Procedure: tenth pass, section 4. **A configuration defect was found and fixed** (section 2). |
| **RAG** | **New `backend/rag/tests/test_rag_vector_store_e2e.py` on a real ChromaDB: 5/5.** Covers validation, multi-chunk ingestion, ChromaDB indexing with security metadata, retrieval filtered by tenant (another organization's chunks are never candidates; guests see public only; legacy vectors excluded), the embedding-down path (503, status `failed`, no partial vectors) and deletion (all chunk vectors; unknown ids give 404; malformed ids give 422). The embedding model is a deterministic stand-in, because Ollama is not installed (it needs an installer and multi-GB models). **Chat answer generation is not tested.** RAG suite: 33/33 with ChromaDB; without it the new module skips (28 passed, 1 skipped). |
| Migrations | Recovery suite 122/0/2. **Live suites on a PostgreSQL built from 000 → 018: 339/0/25** (wallet idempotency, the 018 payment-order store, notifications). Routing history (008), the signed-upload RPC (016) and the limiter RPC (017) contracts were checked against the SQL in the eleventh pass; the RPC callers are unchanged. A fresh production schema comparison **still needs a read-only production dump** (not taken). |
| Docker / Render | **Docker and WSL are not installed**, and installing Docker Desktop needs admin rights and a reboot, so **the image was not built**. **Static check:** `node:24` meets `engines`; every backend dependency is in `requirements.txt`; `USER node` owns only `/app/database`, where every runtime write lands (customer SQLite, RAG cache, Chroma); `healthCheckPath: /healthz`; Render deploys `main`, free plan, one instance. **Also:** the end-to-end harnesses run the gateway from a copy containing only `backend/` and `database/` (the image's file set). **Remaining:** a Render preview build (checklist, step 2). |

**Browser checks (21):**
- **Wrong password** stays on `/login`.
- **Superadmin sign-in:**
  - reaches the dashboard;
  - the cookie is HttpOnly, `SameSite=Lax`, `Path=/api`;
  - the token is **not visible to page scripts**, and there is no JWT in `localStorage`, `sessionStorage` or `document.cookie`;
  - the stored record holds only the marker.
- **Superadmin page and API** work with the cookie only.
- **Header rule:** a cookie write without `X-Inferxe-Admin` gets 403; with it, it passes.
- **Persistence:** the session survives a reload.
- **UI sign-out:** returns to `/login`, clears storage, removes the cookie, and the old cookie replayed afterwards is refused (401).
- **Admin role separation:** an admin is redirected away from superadmin pages, and the API refuses (403).
- **Revocation mid-session:** a server-side revocation sends the UI to `/login`.
- **Expired local record:** not honoured.
- **Forged cookie with a tampered local record:** sent to `/login`, and the API refuses it (401).

### 2. Bugs fixed

| Bug | Fix | Test |
|---|---|---|
| **Google/GitHub sign-in could not complete.** The environment templates documented the Cognito return URL as `/login/callback`, which had no route ("not found"), while the login page finishes the sign-in from `?code=` on `/login`. An app client configured as documented stranded users. | `/login/callback` is now an alias of `/login` (`App.tsx`, both route blocks plus the auth-layout check), so existing configurations work. Both `.env.example` files now document `/login`. | New `frontend/src/tests/loginCallbackRoute.test.tsx` (2; fails on the old routes) |
| `render.yaml` asked for `ADMIN_EMAIL`/`ADMIN_PASSWORD`, which are read only by the local-development admin fallback (never on Render: production plus the fallback off). Deployers were prompted to put an admin password into the dashboard for nothing. | Both keys removed (25 environment variables remain; the YAML parses). Delete them from the Render dashboard if set. | Static check |
| The browser test needed the isolated stack | `gateway_e2e.py` refactored: the setup and teardown are now a reusable `isolated_gateway()` context manager (43/43 unchanged) | Both harnesses |

**Observed, not changed:** `frontend/src/main.tsx` falls back to hard-coded production pool and client ids when `VITE_COGNITO_*` is unset. These are public values, not secrets, but a misconfigured build silently uses production Cognito. Prefer failing the build (owner: frontend auth).

### 3. Results (compared with the eleventh pass)

| Suite | Passed | Failed | Skipped | Eleventh pass |
|---|---:|---:|---:|---|
| Node backend (Node 24.23.0) | 236 | 0 | 13 | same |
| Python inference + providers + GPU Health | 549 (+111 subtests) | 0 | 1 | same |
| Notifications | 323 | 0 | 17 | same |
| Notifications, live on a migrated PostgreSQL | 339 | 0 | 25 | same |
| RAG (system Python) | 28 | 0 | 1 | 28/0/0 (+1 skipped module) |
| RAG with ChromaDB | 33 | 0 | 0 | new |
| `backend/tests` + `search` | 48 | 0 | 6 | same |
| Database migrations | 122 | 0 | 2 | same |
| Frontend | 550 | 0 | 0 | 548 |
| TypeScript, production build | pass | | | same |
| Gateway end to end (memory / supabase) | 43 / 43 | 0 | – | same |
| **Admin browser end to end (Chrome)** | 21 | 0 | – | new |

### 4. Deployment readiness

**Ready to deploy after:**
1. owner review and commits;
2. a Render preview build of the Dockerfile;
3. the approved migrations (016 for large uploads, 008 for routing history);
4. a single coordinated backend-plus-frontend release.

**Not ready, and outside these passes:** real GPU providers, payments, notebooks.

**Untested live:**
- Cognito flows (staging pool and test mailbox needed);
- RAG answer generation (Ollama needed);
- the production schema comparison (read-only dump needed).

## Eleventh pass (2026-12-01): cleanup, teammate integration, live-database verification

**Scope and safety:**
- **Excluded:** GPU providers, Paytm integration, notebook isolation.
- **Nothing staged, committed, pushed, deployed or applied to production;** production was not contacted.
- **Git:** all 5 stashes unchanged.
- **Backup** of all 118 changed files: `C:\Users\anjana\inferxe-backups\pre-phase11-20261201\working-tree.tar`, plus `tracked.diff` and per-file copies.

### 1. Audit

- **All fixes from passes 2 to 10 are still present** (18 markers checked).
- **No TODO, FIXME or debug output** in the changed lines.
- **No mixed line endings.** Git's "LF will be replaced by CRLF" warnings are normal: the repository stores LF, and this checkout uses `core.autocrlf=true`.

### 2. Issues found and fixed

| # | Issue | Fix | Verified by |
|---|---|---|---|
| 1 | `frontend/package.json` depended on `"inferxe-platform": "file:.."`: unused (no import), and it linked the repository root into `frontend/node_modules` (a cycle, since the root lists `frontend` as a workspace) | Removed. `package.json` and `package-lock.json` are now byte-for-byte the committed versions (the lockfile diff was only that entry). | A clean `npm ci` from the lockfile (259 packages, no link); frontend tests, TypeScript and build |
| 2 | **A Cognito account with no profile (never completed the console sign-in sync) passed `assert_profile_active`** in both Python services. Wallet, deployment, SSH-key and API-key rows reference `profiles` in production, so its requests ended in an unhandled foreign-key error (500). Found by running the live suites on a schema built from the migrations. | Both services now answer **403** "Finish signing in to the Inferxe console…" (`notifications/auth.py`, `inference/auth.py`), the same rule as the chat (eighth pass). Active customers are unaffected (sign-in sync creates the profile first). | New `notifications/tests/test_profile_required.py` (3) and a new case in `inference/tests/test_profile_status_client.py`; the live suites below |
| 3 | The CSP had no Supabase origin, but large uploads now `PUT` straight to Supabase Storage | `connect-src` gains `https://*.supabase.co` in both `vercel.json` files (the CSP is still Report-Only) | JSON validated |
| 4 | **The live notification suites could not pass on production's schema**, so they had only ever run on an `init_db`-only database: fixture inserts used `now()::text` and `notif_…` ids (production has `timestamptz` and `uuid`), omitted the `NOT NULL` `full_name`, and created notifications for users without profiles | Schema-neutral inserts; profiles created for the users the tests use (`test_live_db_extras.py`). The "money without a profile" test now checks the rule the schema enforces: production refuses it. | Live runs below |
| 5 | `test_multi_user_notifications.py` enabled self-recharge for the whole module, then asserted that self-recharge is refused (it could never pass), and its admin had no profile (in production one is created at sign-in) | The flag is off for that one request; the admin gets a profile. It skips with a reason on an `init_db`-only database (no `audit_logs`). | Live runs below |
| 6 | The end-to-end harness left an open log handle, so its temporary folder was not deleted on Windows | `log.close()` before cleanup | No new leftovers after two runs |

### 3. Teammate changes reviewed

| File | Purpose | Verdict |
|---|---|---|
| `CheckoutPage.tsx` + `orderNumber.ts` (new) | CSPRNG order numbers; no receipt when order creation fails | Correct; tests pass |
| `ApiKeysPage.tsx` | No invented secret is copied (the secret is shown once) | Correct |
| `ProfilePage.tsx` | No hard-coded personal name or email; a failed save is reported (caught by the outer handler) | Correct |
| `SshKeysPage.tsx` | Removes the device-wide demo key list; a failed delete is not reported as removed | Correct |
| `DashboardLayout.tsx` | Removes invented alerts and demo wallet balances | Correct |
| `frontend/package.json` / lockfile | Accidental `file:..` dependency | **Fixed** (issue 1) |

Earlier passes' teammate-owned backend files were re-checked by their suites (all green). The remaining admin-token compatibility check found no issue: every `session.token` decode is customer-only or guarded, so the admin marker never reaches one.

### 4. Migrations verified locally (disposable PostgreSQL 18; production not contacted)

- **Recovery suite:** 007, 008 and 013 to 018 applied twice, verified and rolled back: **122 passed, 0 failed, 2 skipped**.
- **New: application code against the migrated schema.** `INFERXE_TEST_DATABASE_URL=…127.0.0.1…?sslmode=disable` (the notifications service requires SSL unless the URL disables it) runs the seven live notification suites plus the new `test_payment_orders_live.py`.

| Database | Passed | Failed | Skipped |
|---|---:|---:|---:|
| Built from `database/migrations` (000 → 018, production's shape) | 339 | 0 | 25 |
| `init_db` only (the earlier setup) | 335 | 0 | 29 (4 need the migrated schema, with stated reasons) |

- **Contracts checked against the SQL:**
  - **008:** the routing history query selects only 008's columns (`service_role` has SELECT; the index matches the order).
  - **016:** the `customer_storage_used_bytes(p_user_id)` RPC name and argument match `supabaseApi.js`.
  - **017:** `rate_limit_hit(p_keys, p_window_ms)` returns `hit_count`/`reset_at`, as `rateLimit.mjs` reads them.
  - **018 + wallet:** the order store and the wallet credit work on the real tables; a duplicate settlement credits once; failed and mismatched payments credit nothing; 018's CHECK and UNIQUE constraints hold.
- **Production-shaped rehearsal:** the only local production dump (`pre-migrations-20261126/public-schema.sql`) predates production's later changes, so section 6 of the suite fails on it for that reason only (missing `customer_workspace_files` and `deployments.provider_id`; older GPU index names). On that layout 014 still dropped nothing whose replacement was missing. **A fresh read-only schema dump is needed** to repeat section 6; it needs production access, which this pass did not use.

### 5. Results (compared with the tenth pass)

| Suite | Passed | Failed | Skipped | Tenth pass |
|---|---:|---:|---:|---|
| Node backend (Node 24.23.0) | 236 | 0 | 13 | same |
| Python inference + providers + GPU Health | 549 (+111 subtests) | 0 | 1 | 548 |
| Notifications | 323 | 0 | 17 | 320 |
| Notifications, live on a migrated PostgreSQL | 339 | 0 | 25 | not run |
| RAG | 28 | 0 | 0 | same |
| `backend/tests` + `search` | 48 | 0 | 6 | same |
| Database migrations | 122 | 0 | 2 | same |
| Frontend | 548 | 0 | 0 | same |
| TypeScript, production build | pass | | | same |
| Gateway end to end (memory / supabase store) | 43 / 43 | 0 | – | same |

### 6. Deployment readiness

**Ready in code and verified locally:**
- admin cookie authentication;
- role separation;
- storage quota and signed uploads;
- the shared limiter (opt-in);
- CORS;
- CSP (Report-Only);
- the non-root Dockerfile (not built: no Docker here).

**Must happen around deployment:**
1. Deploy backend and frontend together.
2. **Migrations:** 016 (large uploads) and 008 (routing history) after approval.
3. **Production config:** the P7 `render.yaml` stops mock GPUs and demo inference.
4. **Docker:** a Render preview build for the non-root image.

**New behaviour to announce:** customers who never completed the console sign-in sync now get 403 on API calls until they sign in through the console. Previously they got 500s on wallet and deployment operations.

**External blockers (unchanged):**
- a staging Cognito pool and test user;
- `chromadb` plus Ollama for RAG end to end;
- a fresh read-only production schema dump;
- Docker for the image build;
- migration approvals;
- the excluded areas.

## Tenth pass (2026-12-01): Node 24, gateway end-to-end, uploads, review

**Scope:**
- **Excluded by instruction:** GPU provider integrations, Paytm, notebook isolation.
- **Nothing was staged, committed, pushed, deployed or applied to any database.** Production was not contacted.
- **Git:** all 5 stashes unchanged.
- **Backups:** `C:\Users\anjana\inferxe-backups\pre-run10-20261201\`.

### 1. Results

| Area | Result |
|---|---|
| Node 24 | No Node 24 or version manager was installed. A portable **Node v24.23.0** (official zip, SHA-256 verified) was unpacked into the session scratchpad; the system Node 22.23.3 is unchanged. Node backend suite: **236 passed, 0 failed, 13 skipped**. The Argon2 failure was only the Node 22 runtime (`crypto.argon2` exists from 24.7); no code change was needed. |
| Gateway end to end | New `database/scripts/gateway_e2e.py`: the real gateway plus both Python workers, on a temporary copy of the tree with **no `.env` files**, a throwaway PostgreSQL built from the migrations, and the local Supabase mock. **43/43 with `RATE_LIMIT_STORE=memory` and 43/43 with `RATE_LIMIT_STORE=supabase`** (the mock has no `rate_limit_hit`, so this run proves the fallback: one warning, limits still enforced). |
| Admin authentication | End to end over HTTP (the section 2 list). **Not browser-verified:** no browser automation in this environment. The `localStorage` side is covered by the frontend unit tests (no token stored; legacy records converted). |
| Cognito | No staging pool or test user exists, so **sign-up, email verification, hosted login, refresh rotation and logout were not tested live** (procedure in section 4). Offline: the token matrix (25), Node sign-in sync, and the suspended/inactive/pending profile tests all pass. |
| RAG | `chromadb` and the Python `supabase` package are still not installed, and Ollama is not running. Offline RAG suite 28/28; guest chat answers through the fallback in the end-to-end run. Live ingestion, embeddings and retrieval are **not tested** (section 4). |
| Routing history | `GET /api/v1/recommend/decisions`: unit tests (owner scoping, limits, 503) pass; end to end it refuses missing and forged keys. |
| Large workspace uploads | **Implemented** (section 3). |
| Shared rate limiter | Unit tests (17) and the migration concurrency test (4 connections × 25 hits counted exactly 1..100) pass; the end-to-end fallback passes. **A live multi-instance run against PostgREST was not possible locally.** |
| Docker | Docker is not installed here: the non-root image (P8) was **not built**. It needs a Render preview build. |

### 2. Gateway end-to-end checks (43)

- **Health:** both workers healthy.
- **Admin login:**
  - wrong password 401;
  - superadmin and admin login 200 with **no token in the JSON**;
  - cookie `HttpOnly; SameSite=Lax; Path=/api`;
  - cookie-only verify returns the database role.
- **Role separation:** superadmin route 200 for a superadmin, 403 for an admin, 401 without credentials.
- **GPU Health:**
  - admin cookie read allowed;
  - write without `X-Inferxe-Admin` 403, with it allowed;
  - none, forged cookie, or forged Bearer: 401.
- **Notifications:** admin cookie read allowed; a cookie wallet credit without the header 403, with it passes authentication.
- **Logout:** clears the cookie; the revoked session is refused by Node, GPU Health and notifications.
- **Customer routes:** profile, workspace, wallet balance, routing history, usage and signed upload refuse missing and forged credentials. Paytm endpoints answer 503 while unconfigured.
- **CORS:** the configured origin is allowed; another `vercel.app` origin gets no CORS.
- **Rate limiting:**
  - admin login limited at request 21 despite a new spoofed `X-Forwarded-For` each time;
  - another client unaffected;
  - health never limited;
  - guest chat below 500.

### 3. Bugs found and fixed

| Bug | Fix | Test |
|---|---|---|
| **Folder delete removed unrelated files.** The descendant query put the folder path raw into a PostgREST filter (`path.like.<path>/%`): `_`/`%` in a name are LIKE wildcards (deleting `a_b` also deleted `axb/…`) and `,` adds a filter clause. Limited to the customer's own files (separate `user_id` filter). | Descendants are matched in code by exact path prefix (`api/supabaseApi.js`) | `storageQuota.test.mjs` (fails on the old code) |
| **Files over about 12 KB could not be uploaded:** the Storage page sent them base64 inside a JSON body capped at 16 KB | Files over 8 KB go through a signed URL. For workspace uploads the **server builds the object path** under the caller's prefix (from `folder_path`/`name`), the browser `PUT`s the file straight to Storage **without Inferxe credentials**, then `register-file` records the size Storage measured. Nothing is registered if the Storage upload fails. Signed URLs use `upsert`, so re-uploads replace, as direct uploads do. The 16 KB API limit is unchanged. **Needs migration 016** (until then large uploads show the 503 message; small files keep working). | `storageSignedUpload.test.ts` (4), `storageQuota.test.mjs` (+1) |
| Dev mock: an `api_keys` lookup by `secret_hash` with no match returned the seeded demo keys (so forged keys got 503 instead of 401 locally) | Exact matches only for hash lookups (`dev/mockSupabaseRest.js`; local development only) | Gateway end to end |
| `payments.py` guarded the interpolated column names with `assert`, which `python -O` strips | Explicit check raising `ValueError` | Payments suite |

### 4. Exact requirements for what could not be tested

- **Cognito (staging):**
  - a staging user pool and app client (`COGNITO_USER_POOL_ID`, `COGNITO_CLIENT_ID`, region);
  - a staging Supabase project with migrations 000 → 015 applied;
  - one test mailbox;
  - frontend `VITE_COGNITO_*` pointing at the staging pool.
  - **Procedure:**
    1. Sign up; the profile must not be active before verification.
    2. Verify the email code; sign in; `POST /api/customer/sync` creates an active profile.
    3. Call the protected customer APIs.
    4. Wait past the ID-token lifetime: Amplify refreshes, and the old token is refused with 401.
    5. Sign out: the refresh token is revoked in Cognito.
    6. Set the profile `suspended`, then `inactive`, then `pending`: each gets 403 on the APIs and the chat.
    7. Edit the token (any byte): 401.
- **RAG (local or staging):**
  - `py -3.12 -m pip install chromadb supabase`;
  - Ollama running with `nomic-embed-text` and the chat model in `backend/rag/server.py`;
  - then admin document upload, customer listing (organization and quarantine visibility, which needs 007), retrieval and chat; and a stopped vector store to check the fallback.
- **Admin browser check:** the list in the ninth pass, section 3, on a deployed build.
- **Shared limiter, multi-instance:** migration 017 on a staging Supabase, then two gateways with `RATE_LIMIT_STORE=supabase`.

### 5. Teammate-owned changes in the working tree (by last commit author; review before commit)

| Owner | Files | Notes |
|---|---|---|
| Jyotirmayee | `api/supabaseApi.js`, `auth/adminAuth.js`, `inference/routes.py`, `notifications/auth.py`, `notifications/main.py`, `serviceClients.ts`, `StoragePage.tsx`, `ApiKeysPage.tsx`, `SshKeysPage.tsx`, `adminNotificationService.ts`, `customerApi.ts`, `gpuInfrastructureService.ts`, `walletService.ts`, `consoleShell.test.tsx`, `superadminNotificationsIntegration.test.mjs` | Security fixes from passes 8 to 10 (storage, cookie auth, folder delete). Teammate UI edits in the Keys and SSH pages were reviewed: no security concern. |
| diyal05 | `inference/main.py`, `inference/supabase_telemetry.py`, `inference/tests/test_routing.py`, `render-gateway.mjs`, `authStore.ts`, `http.ts`, `DashboardLayout.tsx`, `adminAuthPhaseA1.test.ts`, `adminSignOutFlow.test.tsx`, `superadminRoleSeparation.test.mjs`, `backend/.env.example` | `DashboardLayout.tsx` removes invented alerts and demo wallet balances: good. |
| Gaddam Sathvik Reddy | `gpu_health/routes.py`, `service.py`, `tests/test_api_routes.py`, `rag/server.py`, `llmService.ts` | P2 and the RAG fallback |
| Inferxe Engineer | `adminSessionStore.js`, `supabaseCustomerService.js`, `supabaseProfiles.js`, `dev/mockSupabaseRest.js`, `inference/auth.py`, `supabase_config.py`, `lib/supabase.js`, `CheckoutPage.tsx`, `ProfilePage.tsx`, three customer tests, `superadminKeyGovernance.test.mjs` | The `CheckoutPage` change (secure order numbers, no receipt for a failed order) looks correct. |
| duvvaraputejithvasu | `customerDatabase.js`, `inference/scripts/init_db.py`, `jarvislabs/client.py`, `routingService.ts`, `render.yaml`, **`frontend/package.json` and lockfile** | **Flag:** `frontend/package.json` gained `"inferxe-platform": "file:.."`, making the frontend depend on the repository root package (which lists the frontend as a workspace). It is not used by any import. The build passes locally, but it should be removed by its author before deploy (Vercel runs `npm --prefix frontend install`). |
| divyateja2219 | `.env.example`, `notifications/tests/test_security_hardening.py`, `userStore.ts` | |

### 6. What would break if deployed now

- **Migrations not yet applied in production:**
  - **016:** large workspace uploads answer 503 until it is applied.
  - **008:** routing history answers 502 until it is applied.
- **`render.yaml` (P7) turns off demo inference and mock GPUs:** GPU launches fail visibly until a provider exists (outside this pass's scope).
- **Backend and frontend must deploy together:** the admin login contract changed on both sides.
- **The non-root Docker image is not built yet:** run a Render preview build first.
- **The `file:..` dependency in `frontend/package.json`:** see section 5.
- **CSP:** the Vercel CSP is Report-Only. Before enforcing it, add the Supabase Storage origin to `connect-src`, because large uploads `PUT` there directly.

## Ninth pass (2026-12-01): security fixes, integrations, shared limits, payments

**Nothing was committed, pushed, deployed or applied to any database.** Production was not contacted. Nothing is
staged. All 5 stashes are unchanged. Every edited file was backed up first under
`C:\Users\anjana\inferxe-backups\pre-phase{A,B,C,D,E}-20261201\`.

### 1. Status of the ten tasks

| # | Task | Status | Summary |
|---|---|---|---|
| 1 | GPU Health authorization | **COMPLETED** | Admin/superadmin only (section 2) |
| 2 | Admin token out of the login JSON | **COMPLETED** in code | Cookie-only admin sessions end to end (section 3). Needs a signed-in browser check after deploy. |
| 3 | Cognito testing | **PARTIALLY COMPLETED** | Offline token matrix on both Python verifiers; one gap fixed (section 4). Live flows need a staging user pool. |
| 4 | Migrations 007, 008, 013, 014 (+015) | **PENDING APPROVAL** | Unchanged, re-rehearsed: 122 passed, 0 failed, 2 skipped. New 016, 017, 018 proposed (section 8). |
| 5 | RAG and routing integration | **PARTIALLY COMPLETED** | Routing decision history added and tested; RAG end-to-end **BLOCKED** (no `chromadb` or Ollama locally). |
| 6 | Real GPU providers | **PARTIALLY COMPLETED** | Production config no longer simulates (P7); bounded retries for read-only JarvisLabs calls. **BLOCKED:** no JarvisLabs credentials, so endpoint paths are unverified. |
| 7 | Payment gateway (Paytm) | **IMPLEMENTED, NOT VERIFIED LIVE** | Server-verified Paytm top-ups (section 7). **BLOCKED:** no Paytm staging MID/key; no frontend checkout yet. |
| 8 | Workspace storage quota | **COMPLETED** in code | Both bypasses closed (section 5). Signed uploads need migration 016 (fail closed until then). |
| 9 | Notebook isolation | **BLOCKED (infrastructure)** | Audited; the remaining hole needs one origin per notebook (section 6). Notebooks stay off in production. |
| 10 | Shared rate limiting | **COMPLETED** in code | Postgres-backed shared counters, opt-in (section 6b); needs migration 017 before use. |

### 2. GPU Health authorization (task 1)

- **Before:** the router was mounted with `require_cognito_user`, so any signed-in customer could run checks on the host GPU and write fleet history, while the admin dashboard (the only UI) was refused.
- **Now:** new `backend/inference/admin_auth.py` `require_admin_session` mounts every GPU Health route for **admin and superadmin sessions only** (the existing roles). It reuses the notifications verifier: HS256 signature, then `admin_sessions`/`admin_users` (revocation, expiry, active account, session version). Roles come from the database; Cognito claims never grant admin.
- **Results:** guests 401; customers 403 (including tokens claiming `custom:role`, `role` or `cognito:groups` admin); forged, `alg: none`, wrong-secret and malformed tokens 401; revoked, expired and deactivated sessions 401; internal errors never echoed.
- **Tests:** new `backend/gpu_health/tests/test_api_authorization.py` (12 tests, 111 subtests).

### 3. Admin token removed from the login response (task 2)

Follows `docs/proposals/admin-session-cookie-migration.md`, all phases:

| Phase | Change | Files |
|---|---|---|
| 1. Python services accept the cookie | `admin_session_cookie_token()`: the HttpOnly `inferxe_admin_session` cookie is read when no Bearer is sent; **HS256 admin sessions only** (a Cognito token in the cookie is 401); state-changing requests also need `X-Inferxe-Admin: 1` (CSRF defense). Used by `get_current_user`, `get_optional_user` and the GPU Health dependency. | `backend/notifications/auth.py`, `backend/inference/admin_auth.py` |
| 2. Frontend stops sending the token | Admin session records store the non-secret marker `admin-cookie-session`; `sessionAuthHeaders()` (new `frontend/src/lib/sessionAuth.ts`) sends `Authorization: Bearer` for customer tokens and, for admins, only `X-Inferxe-Admin: 1` (the browser sends the cookie on same-origin `/api`). Records saved by older builds are converted on read, so no JWT stays in `localStorage` and admins stay signed in. | `authStore.ts`, `apiConfig.ts`, `customerService.ts`, `adminNotificationService.ts`, `walletService.ts`, `gpuInfrastructureService.ts`, `routingService.ts`, `llmService.ts`, `userStore.ts`, `customerApi.ts`, `features/customer/data/http.ts` |
| 3. Login stops exposing it | `token` removed from the `/api/admin/login` JSON. | `backend/auth/adminAuth.js` |

- **Unchanged:** cookie `HttpOnly; Path=/api; SameSite=Lax; Secure` (production); server-side session validation; logout and revocation.
- **Tests:** new `backend/notifications/tests/test_admin_cookie_auth.py` (7). Node login tests now read the token from `Set-Cookie` (`backend/tests/support/adminSessionCookie.mjs`) and assert the JSON has none. Frontend admin tests are updated to the cookie model, plus a new test that a token from an older backend is never stored.
- **Logs:** no token values are logged (reviewed).
- **After deploy, check in a browser:** admin sign-in and sign-out, superadmin pages, a wallet credit, a broadcast, GPU Health. DevTools must show no token in `localStorage` and no `token` in the login response.

### 4. Cognito (task 3)

- **New** `backend/inference/tests/test_cognito_token_matrix.py` (25 tests): the same token matrix against the inference and notifications verifiers on their production paths (real RS256, test mode off, no network). Cases: expired, wrong issuer, wrong audience, access token, another key, unknown kid, `alg: none`, missing `exp`, truncated, garbage, and RS256-to-HS256 algorithm confusion. Plus fail-closed 503 when the JWKS is unreachable or the pool is not configured.
- **Fixed:** the inference verifier accepted a correctly signed token **without `exp`** (it never expires). It now requires `exp, iat, iss, aud, sub, token_use` (`backend/inference/auth.py`). Notifications already did.
- **Already covered by tests:**
  - Node `aws-jwt-verify` sign-in sync;
  - suspended, inactive and pending profiles;
  - the verified-email requirement;
  - chat profile rules (eighth pass).
- **Needs a staging Cognito user pool and test users (none exist):** sign-up, email verification, hosted login and logout, refresh-token rotation, the live JWKS, and profile sync against a staging Supabase. **Not tested; nothing is claimed.**

### 5. Workspace storage quota (task 8)

| Bypass | Fix |
|---|---|
| `register-file` stored the client's `size_bytes` (including negative values, which lowered usage) | The size is now read from Supabase Storage's own metadata (`storage.info`); the client value is ignored. A missing object gives 404. Over 500 MB, or over the quota, the object is **deleted** and refused. |
| Signed upload URLs had no size limit, and unregistered objects were never counted | The upload action needs a declared `size_bytes` (1 B to 500 MB), checked against **trusted usage measured from `storage.objects`** (migration 016's `customer_storage_used_bytes`), which counts unregistered objects too. 016 also sets a 500 MB `file_size_limit` on the customer buckets, which Storage enforces on the upload itself. Fails closed (503) until 016 is applied. |

- **Also:** re-uploading a file no longer counts it twice.
- **Concurrent requests:** quota check-and-write is serialized per customer, so parallel uploads cannot each pass the same check. This is per process (`shortcut:` comment); before scaling out, use a Postgres advisory lock.
- **Tests:** new `backend/tests/storageQuota.test.mjs` (7); `storageSignedUrl.test.mjs` updated.
- **Found, not changed:** customer JSON bodies are capped at 16 KB (`MAX_BODY_BYTES` in `auth/customerAuth.js`), so `/api/customer/storage/upload` only takes tiny files. Large files must use signed upload + `register-file`, which the frontend does not wire up yet.
- **Not implemented:** per-workspace (organization) quotas. The quota is per customer across all customer buckets.

### 6. Notebook isolation (task 9)

- **Already sound:**
  - single-use tickets;
  - signed HttpOnly session cookies bound to one notebook and its token hash;
  - the upstream resolved server-side;
  - customer credentials stripped;
  - WebSocket Origin checks;
  - session TTL.
- **Remaining hole, by design of the URL scheme:** every notebook is served at `/nb/<id>/` on **one origin** (the Render backend). Path-scoped cookies are not a boundary inside an origin. A notebook page whose JupyterLab server is attacker-controlled (for example, a notebook token shared with a victim) can fetch, open a WebSocket to, or script a window on another notebook's `/nb/<other>/` with the victim's cookie.
- **Why no partial fix:** header checks cannot close this (WebSocket handshakes, same-origin windows), and none could be tested against a real JupyterLab here.
- **Fix (infrastructure):** serve each notebook from its own origin, for example a wildcard domain `<id>.nb.<domain>` with TLS on Render, and route by `Host`. Until then **keep notebooks disabled in production** (no `NOTEBOOK_PROXY_*` in `render.yaml`, which is the current state).

### 6b. Shared rate limiting (task 10)

- **Code:** `backend/scripts/rateLimit.mjs` now has pluggable stores.
  - `createMemoryStore`: the default, unchanged behaviour for one instance.
  - `createSupabaseStore`: migration 017's `rate_limit_hit`, one atomic upsert per key and one round trip per request for both keys.
  - Selected with `RATE_LIMIT_STORE=supabase`.
- **Unchanged:** limits, keys (hashed credentials, trusted client IP) and spoofing rules.
- **Database outage:** each instance falls back to its own in-process limits and logs one warning per outage. Limiting is never removed, and traffic is never refused because of the outage.
- **Gateway:** the async check runs before routing; a limiter defect is logged and the request served.
- **Tests:** `rateLimit.test.mjs` 17 (12 existing, now async, plus 5 new):
  - several instances share one allowance;
  - admin login with spoofed `X-Forwarded-For` across 3 instances;
  - outage fallback;
  - malformed database answers;
  - store selection.
- **Migration test:** 4 real connections × 25 concurrent hits count exactly 1..100.

### 7. Paytm payments (task 7)

- **New** `backend/notifications/payments.py`, mounted at `/api/wallet/payments` (already routed by the gateway).

| Endpoint | Who | Behaviour |
|---|---|---|
| `POST /paytm/orders` | Signed-in customer (admins 403) | Validates the amount (1 to `PAYTM_MAX_AMOUNT`, 2 decimals), records the order, and calls Paytm Initiate Transaction **server-side** (signed). Returns only the checkout token. |
| `POST /paytm/callback` | Paytm (unauthenticated) | Verifies `CHECKSUMHASH`, then **does not trust the posted status**: asks Paytm's Order Status API and credits only `TXN_SUCCESS` with the same MID, order and amount. Credit through the wallet's existing idempotent recharge with key `paytm:<order id>`. |
| `GET /orders/{id}` | The order's owner only (others 404) | Status, re-checked with Paytm while pending |

- **Results:**
  - forged or unsigned callbacks give 400 with no credit;
  - repeated callbacks credit once;
  - amount or merchant mismatch is never credited (`MISMATCH`);
  - a Paytm outage leaves the order pending;
  - with no configuration, every endpoint answers 503.
- **Tests:** `backend/notifications/tests/test_payments_paytm.py` (17).
- **Storage:** migration 018 `payment_orders` (constraints: a paid order needs a gateway transaction id and credit time; one gateway transaction per order).
- **Not done:**
  - refunds to the original payment method (Paytm Refund API);
  - the frontend JS Checkout integration (`CheckoutPage.tsx` has uncommitted teammate work);
  - **any live or staging transaction.** The checksum follows Paytm's published PaytmChecksum scheme and the request shapes follow Paytm's documented APIs, but both must be confirmed on Paytm staging with a test MID before enabling. **Not production-ready until then.**

### 8. Database migrations

| File | Status | Rehearsal |
|---|---|---|
| 007, 008, 013, 014 | **PENDING APPROVAL** (unchanged owners) | Recovery suite, unchanged checks pass |
| 015 | **Approved, not applied** (no-op on production) | Pass |
| new 016 `customer_storage_usage` | **PENDING** Anjana and Jyotirmayee | Section 1e: usage sums only the customer's prefix, refuses `/`, service_role only, bucket limits |
| new 017 `rate_limit_counters` | **PENDING** Anjana | Section 1f: concurrency, windows, validation, grants, RLS |
| new 018 `payment_orders` | **PENDING** Anjana and the wallet owner | Section 1: constraints, grants, rollback |

- All three are new objects only, idempotent (applied twice) and rolled back in the suite. **Suite:** `py -3.12 database/scripts/test_migrations.py`: **122 passed, 0 failed, 2 skipped** (the skips need a production schema dump). Next free number: **019**.

### 9. Teammate patches

| Patch | Owner | Status this pass |
|---|---|---|
| WAL retry, RAG fallback, test fixes, notifications dev gate | Jyotirmayee; Jyothi/Sathvik; Jyotirmayee/Manya; Manya | Integrated (eighth pass); still applied (reverse-apply check). **Owner review before commit.** |
| P12 notifications explicit CORS origins | Manya | **Applied** (still needed: the `*.vercel.app` regex was present). +2 tests. |
| P2 GPU Health local-only schema | Sathwik | **Applied** (still needed: `create_all` ran against Supabase on every history request). +2 tests. |
| P7 production `render.yaml` | Anjana | **Applied:** `INFERXE_ENV=production`, `INFERENCE_DEMO_MODE=false`, `GPU_PROVIDERS=""`, gateway default demo mode off. The obsolete `ALLOW_VERCEL_PREVIEW_ORIGINS` key removed. **On the next deploy, demo inference and mock GPUs stop:** launches fail visibly until a real provider is configured. |
| P8 non-root Docker | Anjana | **Applied:** runs as `node`. Every runtime write is under `/app/database` (checked); that directory is owned by `node`. **Needs a Render preview build before deploy.** |

### 10. Test results (this working tree, 2026-12-01)

| Suite | Passed | Failed | Skipped |
|---|---:|---:|---:|
| Node backend | 233 | 1 | 13 |
| Python inference + providers + GPU Health | 548 (+111 subtests) | 0 | 1 |
| Python `backend/tests` + `search` | 48 | 0 | 6 |
| Notifications | 320 | 0 | 17 |
| RAG | 28 | 0 | 0 |
| Database recovery and migrations | 122 | 0 | 2 |
| Frontend | 544 | 0 | 0 |
| TypeScript | pass | | |
| Production build | pass | | |

- **The 1 Node failure is environmental:**
  - "async admin password verification … does not block the event loop" needs `crypto.argon2`, which exists only in **Node ≥ 24.7**;
  - this machine runs Node 22.23.3, while the project (`engines`, `.nvmrc`, Dockerfile) requires 24;
  - it fails identically on the unmodified tree; install Node 24 locally to clear it.
- **Fixed flaky test:** `consoleShell` "Deployments" raced a lazy-loaded page with a fixed 30 ms wait (2 of 3 runs failed). It now waits for loading to finish; 5/5 runs pass and no assertion changed (`consoleShell.test.tsx`, Jyotirmayee).
- **Skips:** pre-existing; they need live Supabase or optional packages.
- **Not run:**
  - the gateway end-to-end harness (it starts all services);
  - signed-in browser checks;
  - anything live (Cognito, Paytm, JarvisLabs).

### 11. Security fixes this pass

1. GPU Health was open to every customer; now admin/superadmin only.
2. The admin session token is no longer readable by page scripts (not in the login JSON, not in `localStorage`).
3. The cookie-authenticated admin writes on the Python services need `X-Inferxe-Admin: 1` (CSRF defense).
4. Storage quota: client-reported sizes are ignored; signed uploads are checked against trusted usage; there is a per-object bucket limit; concurrent uploads are serialized.
5. The inference Cognito verifier accepted tokens without `exp`.
6. The notifications `*.vercel.app` CORS regex (P12).
7. GPU Health no longer runs `create_all` against Supabase (P2).
8. Production no longer silently simulates GPUs or inference (P7); the container runs as non-root (P8).
9. Payment callbacks cannot be forged into wallet credit.

### 12. Remaining production blockers and what each needs

| Blocker | Needs |
|---|---|
| Real GPU provider | JarvisLabs (or other) API credentials; verify the adapter's endpoint paths against the provider |
| Real payments | Paytm staging MID, key and website; a staging transaction; the frontend JS Checkout; a refund flow; migration 018 |
| Notebook isolation | A wildcard notebook domain with TLS and per-origin routing |
| Cognito live flows | A staging user pool and test users |
| RAG end to end | `chromadb` plus Ollama with `nomic-embed-text` (locally or staging) |
| Migrations | Approvals: 007 Jyothi, 008 diyal05, 013 Anjana, 014 Anjana and Sathwik, 016 to 018 as above; apply 015 |
| More than one Render instance | Migration 017 plus `RATE_LIMIT_STORE=supabase`; the storage lock as a Postgres advisory lock |
| Large workspace uploads | Migration 016, then a frontend for signed upload + `register-file` |

### 13. Files (this pass)

- **New:**
  - `backend/inference/admin_auth.py`, `backend/notifications/payments.py`, `frontend/src/lib/sessionAuth.ts`;
  - `database/migrations/016_customer_storage_usage.sql`, `017_rate_limit_counters.sql`, `018_payment_orders.sql`;
  - `backend/tests/support/adminSessionCookie.mjs`;
  - tests:
    - `gpu_health/tests/test_api_authorization.py`;
    - `inference/tests/test_cognito_token_matrix.py`;
    - `notifications/tests/test_admin_cookie_auth.py`, `test_payments_paytm.py`;
    - `tests/storageQuota.test.mjs`, `tests/test_jarvislabs_client_retry.py`;
  - from patches: `notifications/tests/test_cors_origins.py`, `gpu_health/tests/test_service_persistence.py`.
- **Modified:**
  - **backend:** `inference/main.py`, `inference/auth.py`, `inference/routes.py`, `inference/supabase_telemetry.py`, `notifications/auth.py`, `notifications/main.py`, `gpu_health/service.py` (P2), `api/supabaseApi.js`, `auth/adminAuth.js`, `scripts/rateLimit.mjs`, `scripts/render-gateway.mjs`, `providers/jarvislabs/client.py`;
  - **frontend:** the 11 frontend files in section 3;
  - **configuration:** `render.yaml`, `Dockerfile`, `.env.example`, `backend/.env.example`;
  - **tests:** `gpu_health/tests/test_api_routes.py`, `inference/tests/test_routing.py`, 8 Node test files (login token from the cookie), `storageSignedUrl.test.mjs`, `rateLimit.test.mjs`, 3 frontend admin tests, `consoleShell.test.tsx`;
  - **database:** `database/scripts/test_migrations.py`;
  - **docs:** this report, `MIGRATIONS.md`, `MIGRATION_EXECUTION_PLAN.md`, `DATABASE_RECOVERY_CHECKLIST.md`, `DATABASE_SCHEMA_REFERENCE.md`.
- **Deleted:** none.
- **Teammate-owned files needing owner review before commit:**
  - Manya: `notifications/auth.py`, `notifications/main.py`;
  - Jyotirmayee: `api/supabaseApi.js`, `inference/routes.py`, `superadminNotificationsIntegration.test.mjs`, `consoleShell.test.tsx`;
  - diyal05: `inference/supabase_telemetry.py`, `inference/tests/test_routing.py`, `render-gateway.mjs`, `superadminRoleSeparation.test.mjs`;
  - Sathwik: `gpu_health/service.py`;
  - duvvaraputejithvasu: `providers/jarvislabs/client.py`;
  - "Inferxe Engineer": `superadminKeyGovernance.test.mjs`.

### 14. Deployment instructions (when authorized; not done)

1. **Commit by owner with explicit file lists**, never `git add .`. Approvals first.
2. **Render preview build** (P8 non-root). Check `/healthz`, then that `/app/database` is writable (a customer sign-in creates the SQLite file).
3. **Before deploying P7:** confirm the platform can show "no GPU provider configured". Demo inference and mock GPUs stop.
4. **Deploy backend and frontend together.** An old frontend needs `token` in the login JSON, so it cannot sign admins in against the new backend; the new frontend needs the new notifications service to read the cookie.
5. **Browser checks:** section 3's list, a customer sign-in, GPU Health as admin (200) and as a customer (403).
6. **Migrations:** only with their approvals, following `docs/MIGRATION_EXECUTION_PLAN.md`.
7. **Rollback:** redeploy the previous commit of **both** backend and frontend together (the admin login contract changed on both sides). Every change here is code or config; no migration was applied. Admins sign in again afterwards.

## Eighth pass: patch integration, chatbot profile security, integration run

**Nothing was committed, pushed or deployed.** Production was not contacted. Nothing is staged.
- **Teammate files:** changed in the working tree at your direction. Each was backed up first (`C:\\Users\\anjana\\inferxe-backups\\pre-integration-20261130\\`). Their owners should still review them before they are committed.

### 1. Integrated patches

All four applied cleanly to the current tree (`git apply --check` first; no conflicts, no unrelated lines touched).

| Patch | Files | Owner (review before commit) | Effect |
|---|---|---|---|
| `customer-sqlite-wal-retry.patch` | `backend/database/customerDatabase.js` | Jyotirmayee | Bounded retry around the WAL switch: removes the intermittent "database is locked" (0/15 failed runs with it vs 3/15 without, seventh pass) |
| `rag-vector-store-unavailable-fallback.patch` | `backend/rag/server.py`, `backend/rag/tests/test_offline_answers_not_grounded.py` | Jyothi/Sathvik | Chat answers from fallbacks instead of 500 when the vector store can't be opened |
| `teammate-test-fixes-dffc2bf.patch` | `backend/notifications/tests/test_broadcast_batch.py`, `backend/tests/superadminNotificationsIntegration.test.mjs` | Jyotirmayee (and Manya) | Tests updated to the profile pre-filter; missing isolation-guard import added |
| `notifications-dev-fallback-production-gate.patch` | `backend/notifications/auth.py`, new `backend/notifications/tests/test_dev_fallback_production_gate.py` | Manya | `ADMIN_DEV_FALLBACK` / local-mock flags ignored on production and staging hosts in the notifications service too |

**Not integrated (not requested):**
- `notifications-cors-explicit-origins.patch` (P12, Manya): the notifications app's own `*.vercel.app` regex, which Render's gateway overrides;
- `gpu-health-local-only-schema.patch` (Sathwik).

### 2. Chatbot customer-profile security fix

- **Where:** `backend/notifications/main.py`, `chat_handler` (`POST /api/chat`): Manya's module; the handler has several authors.

**What was wrong:**
1. **A chat request created an `active` customer profile** for any verified Cognito token without one. That skipped the sign-in sync (`POST /api/customer/sync`), which requires a verified email and refuses suspended or inactive accounts. Every other service then treated the account as an active customer.
2. **A profile row's `role` became the chat role,** so a customer token whose row said `admin` got admin treatment in RAG (`user_role == "admin"`).
3. **Admin sessions got an arbitrary inserted profile,** instead of the validated `_ensure_admin_profile` (which requires an active `admin_users` row).

**Fix:**
- Chat never creates customer profiles: no profile gives **403** "Finish signing in to the Inferxe console…".
- A profile whose status is present and not `active` gives **403**. This repeats `assert_profile_active`, which stays the authoritative check and answers 503 when the status can't be read.
- The role is `admin` only for a DB-backed admin session, otherwise `customer`.
- Admins without a profile get one only through `NotificationService._ensure_admin_profile`, otherwise 403.
- Guests are unchanged: they chat as `guest`, can't claim `customer`/`admin` (401), and can't send `user_id`/`organization_id` (401).
- **Existing active customers keep working.**

**Tests** (`backend/notifications/tests/test_rag_security.py`): 13 new or updated checks, all pass:
- guest;
- no profile, with an unverified, absent or verified email claim (×3, and no profile is created);
- suspended, inactive or pending (×3);
- active customer;
- profile role `admin` on a customer token (gets `customer`);
- a failed status check answering 503;
- an admin with or without an active `admin_users` row (×2);
- the updated impersonation test, now 403.

**8 of them fail on the original handler.**

### 3. Rate limiter verification

| Property | Verified by |
|---|---|
| Per-credential and per-IP limits | `rateLimit.test.mjs`: per-credential isolation on a shared egress address; IP ceiling against rotating forged tokens |
| Trusted proxy IP extraction | Unit tests (Render and Vercel chains, hops 0/1/2, IPv6, ports, malformed entries). End-to-end, a different client address was not limited. |
| Forwarded-header spoofing | Unit test (a new spoofed address per request still hits the limit at 21). **End-to-end: admin login limited at request 21 despite a new spoofed `X-Forwarded-For` on every request.** |
| Admin login, chat, inference limits | Unit tests (20, 20, 120 per minute). End-to-end for admin login and guest chat. |
| Memory and cleanup | Expired windows are removed when the map reaches `maxKeys` (default 50,000); the oldest window is dropped if it's still full. Unit test: 5,000 addresses with `maxKeys=1000` stays at or below 1,000. |
| **Horizontal scaling** | **The counters are per process.** That's correct only while Render runs one instance (`shortcut:` comment in `rateLimit.mjs`). **Before adding instances,** move the counters to a shared store (Redis, or a Postgres table with atomic upserts); otherwise each instance allows the full limit. |

### 4. Test results (full working tree, after integration)

| Suite | Passed | Failed | Skipped |
|---|---:|---:|---:|
| Node backend | 227 | 0 | 13 |
| Python inference + providers + GPU Health | 521 | 0 | 1 |
| Notifications | 294 | 0 | 17 |
| RAG | 28 | 0 | 0 |
| Database recovery suite (default) | 84 | 0 | 2 |
| Database recovery suite with a production schema dump | 112 | 0 | 0 |
| Frontend (verification only) | 543 | 0 | 0 |
| TypeScript | pass | | |
| Production build | pass | | |
| Isolated gateway integration run | 36 | 1 | — |

**Every suite is green.** The 5 failures reported in the seventh pass are gone: the WAL retry, the updated tests and the guard import fixed them. Notifications grew from 271 to 294: +4 from the broadcast tests (3 fixed, 1 new), +7 production-gate tests, and +12 new chat-security tests (1 more updated). The 13 Node and 17 notifications skips are pre-existing: they are live-database and optional-dependency tests. The database-recovery skips need a production schema dump.

### 5. Integration test results

- **Setup:** an isolated run of the real gateway in a temporary copy with **no `.env` files**: local PostgreSQL built from migrations 000 → 015, the local Supabase mock, no provider keys.
- **Result: 36 passed, 1 not verifiable locally.**

| Flow | Result |
|---|---|
| Gateway and both Python workers | **Pass**: healthy; all stopped and ports freed afterwards |
| **Admin and Super Admin authentication** (real login against the mock, with a test password set through the mock's REST API) | **Pass:** wrong password refused; superadmin login, `HttpOnly; SameSite=Lax; Path=/api` cookie, verify, admin list; admin login, superadmin routes refused (403), admin route allowed; **logout revokes the session in Node and in the notifications service** |
| Customer API authorization | **Pass**: 401/403 without credentials on GPU Health, notifications, wallet, customer profile, `/recommend` and superadmin routes; forged tokens refused |
| Admin token across services | **Pass**: notifications accepts the DB-backed admin session; GPU Health refuses it (customer-only mount; known, pending Sathwik) |
| Chatbot | **Pass**: guest chat answers 200 with the vector store unavailable (patch R1); a guest can't claim `customer`; a forged customer token is refused. **Signed-in admin chat: not verifiable locally.** The Python `supabase` package isn't installed on this machine, so the handler's existing check answers 503 before identity resolution. Production installs it (`backend/requirements.txt`). The new admin path is covered by unit tests instead. |
| Rate limiting, CORS | **Pass** (section 3; another `vercel.app` origin gets no CORS) |
| **Cognito customer flows** | **NOT TESTED.** They need real ID tokens from the Cognito user pool; no test account or credentials were used. Covered only by unit tests with locally signed test tokens. |
| RAG document processing | **NOT TESTED end-to-end**: `chromadb` isn't installed locally. Unit tests only. |
| Routing-decision persistence | **NOT TESTED end-to-end**: needs a customer API key. Migration 008 is tested locally (recovery suite); the table is missing in production until 008 is approved. |
| GPU Health persistence | **NOT TESTED end-to-end** (customer-only routes need Cognito tokens). Persistence fallback and 014 are covered by unit and migration tests. |
| Notifications and wallet with a customer | **NOT TESTED end-to-end** (Cognito). Admin notifications path tested; suites pass. |

**To close the gaps:**
- **Install the missing packages locally:** `py -3.12 -m pip install supabase chromadb`. This changes this machine, so it needs your go-ahead; then rerun the harness.
- **Or use a staging Supabase project with a staging Cognito test user.** None exists today.

### 6. Remaining production blockers

1. Simulated payments; simulated GPUs and demo inference (render patch P7).
2. Workspace storage quota bypass (out of scope here).
3. Notebook-origin isolation and billing (out of scope here).
4. GPU Health routes open to every signed-in customer, with no admin/operator role (Sathwik).
5. The admin token still in the login JSON (cookie migration; Manya first).
6. **Fixed in the working tree, pending review and commit:** the chatbot creating active profiles.
7. Pending migrations: 015 approved (a no-op); 014, 008, 007 and 013 awaiting approvals.
8. **Not verified end-to-end:** Cognito customer flows, RAG processing, routing persistence (section 5).

### 7. Files modified (this pass)

| File | Change | Owner |
|---|---|---|
| `backend/database/customerDatabase.js` | WAL retry (patch) | Jyotirmayee |
| `backend/rag/server.py` | Vector-store fallback (patch) | Jyothi/Sathvik |
| `backend/rag/tests/test_offline_answers_not_grounded.py` | +1 test (patch) | yours (untracked) |
| `backend/notifications/tests/test_broadcast_batch.py` | Tests updated (patch) | Manya/Jyotirmayee |
| `backend/tests/superadminNotificationsIntegration.test.mjs` | Guard import (patch) | Jyotirmayee |
| `backend/notifications/auth.py` | Dev flags gated on production markers (patch) | Manya |
| new `backend/notifications/tests/test_dev_fallback_production_gate.py` | 7 tests (patch) | Manya |
| `backend/notifications/main.py` | Chatbot profile security fix (section 2) | Manya |
| `backend/notifications/tests/test_rag_security.py` | 13 new or updated chat tests | yours |

### 8. Final deployment-readiness assessment

- **The backend changes in the working tree are ready for review and commit.** All suites pass (section 4); each change fails closed, and none needs a configuration change.
- **Commit order:**
  1. your own files;
  2. the teammate files above, once each owner has reviewed them (they're listed with owners so they can be committed separately, never with `git add .`).
- **The platform is still not ready for paying customers,** because of blockers 1–5.
- **Before go-live,** test the Cognito customer flows end-to-end in a staging environment with a test user.

## Seventh pass: rate limiting, test failures, integration run

**Nothing was committed, pushed, deployed or applied to production.**
- **Production:** contacted once, read-only (the 015 pre-check; the session was forced read-only and a write was refused).
- **Teammate files:** not edited; their fixes are patches.

### 1. Completed fixes

| # | Fix | Status |
|---|---|---|
| L1 | **Request rate limiting for every `/api` route** at the Render gateway, covering the in-process Node APIs and the proxied inference and notifications services (section 4) | **COMPLETED** |
| L2 | **Trusted client IP.** Admin login lockout and the audit-log IP used the socket address, which behind Render's proxy is the same for everyone. They now use the gateway's trusted address. | **COMPLETED** |
| T1 | **The intermittent `sqliteConcurrentOpen` failure: cause found and fixed by a patch.** `PRAGMA journal_mode = WAL` needs an exclusive lock, and SQLite answers "database is locked" immediately instead of honouring `busy_timeout`. A bounded retry fixes it: **0/15 runs failed with the patch, 3/15 without.** The file is Jyotirmayee's `customerDatabase.js`, so this is a patch. | **PENDING APPROVAL** (`docs/proposals/customer-sqlite-wal-retry.patch`) |
| T2 | **The other 4 failures** (3 `test_broadcast_batch`, 1 "isolation guard first") are outdated tests and a missing import in Jyotirmayee's commit `dffc2bf`. The patch is unchanged since the second pass. **With T1 and T2 applied: Node 226 pass, 0 fail; notifications 275 pass, 0 fail.** | **PENDING APPROVAL** (`docs/proposals/teammate-test-fixes-dffc2bf.patch`) |
| R1 | **Guest chat answered 500 whenever the vector store couldn't be opened**, found by the integration run (section 7). The chat endpoint opened ChromaDB before any fallback. The patch catches that and answers from the knowledge store and fixed summaries. RAG tests: **28/28** with it (27 plus a new test that fails without it). In the integration run, guest chat went from **20 × 500 to 20 × 200**. | **PENDING APPROVAL** (Jyothi/Sathvik: `docs/proposals/rag-vector-store-unavailable-fallback.patch`) |
| M1 | **Migration 015: production pre-check done (read-only).** Only `postgres` and `service_role` hold privileges, `anon`/`authenticated` can't select, and RLS is on. That is exactly 015's end state, so **015 is a no-op on production.** | **COMPLETED** (check); application still approved but not applied |

### 2. Files changed (this pass)

| File | Change |
|---|---|
| new `backend/scripts/rateLimit.mjs` | Limiter, trusted client IP, route rules |
| `backend/scripts/render-gateway.mjs` | Sets `req.inferxeClientIp`; enforces limits before `/api` routing (not on `/nb`, `/healthz`, `/`, or preflight) |
| `backend/auth/adminAuth.js` | Login lockout key uses `req.inferxeClientIp` (falls back to the socket in local development) |
| `backend/api/supabaseApi.js` | Audit-log IP uses `req.inferxeClientIp` |
| new `backend/tests/rateLimit.test.mjs` | 12 tests |
| `.env.example` | `TRUSTED_PROXY_HOPS` documented |
| new `docs/proposals/customer-sqlite-wal-retry.patch`, new `docs/proposals/rag-vector-store-unavailable-fallback.patch` | Patches for T1 and R1 |

**Backups:** `C:\Users\anjana\inferxe-backups\pre-ratelimit-20261130\`.

### 3. Security audit (phase 3)

| Area | Result | Status |
|---|---|---|
| Cognito customer auth | The JWT signature is verified; a forged bearer token was refused end-to-end (section 7) | **COMPLETED** (verified) |
| Admin and Super Admin auth | Sessions are database-backed, and roles come from `admin_users`. Superadmin routes give 401 without a session (verified end-to-end). Dev fallbacks are gated on production markers (second pass). | **COMPLETED** |
| Session validation and expiry | Checked against the database on every request; logout revokes server-side | **COMPLETED** (earlier passes) |
| Secure cookies | `HttpOnly; Path=/api; SameSite=Lax; Secure` | **COMPLETED** |
| Account-status verification | Fails closed in inference and Node. Notifications ignores production markers until P3 (Manya). | **PARTIALLY COMPLETED** |
| Customer data isolation | Queries filter on the verified `sub` (unchanged) | **COMPLETED** |
| Supabase RLS | On for all 36 tables, no browser-role grants; 015 confirmed a no-op | **COMPLETED** |
| CORS | Explicit allowlist (third pass); verified end-to-end (another `vercel.app` origin got no CORS) | **COMPLETED** (gateway, inference); notifications P12 pending |
| Database SSL | `sslmode=require` for non-local hosts (third pass) | **COMPLETED** |
| Rate limiting | Section 4 | **COMPLETED** |
| Error handling | 429 returns JSON plus `Retry-After`. Chat returned 500 when the vector store failed (R1 patch). | **PARTIALLY COMPLETED** (R1 pending) |

### 4. Rate-limiting implementation

**Where:** `backend/scripts/rateLimit.mjs`, enforced once in the gateway before any `/api` handler, so it covers Node and both Python services.

**Rules** (first match wins; fixed one-minute windows):

| Route | Limit per minute | Key |
|---|---:|---|
| `/api/admin/login` | 20 | Client IP. This is in addition to the existing failed-login lockout per address plus email. |
| `/api/sso/*` | 30 | Credential, else client IP |
| `/api/chat*` (each request is an LLM call) | 20 | Credential, else client IP |
| `/api/v1/*` (inference and API keys) | 120 | Credential (Bearer token or `x-api-key`/`x-inferxe-key`), else client IP |
| any other `/api/*` | 300 | Credential, else client IP |
| every `/api` request, additionally | 1200 | Client IP: a ceiling, so rotating made-up tokens gains nothing |
| `/healthz`, `/`, `/nb/*`, `/docs`, preflight | not limited | — |

**Client IP and proxies:**
- The address is taken `TRUSTED_PROXY_HOPS` entries **from the right** of `X-Forwarded-For` plus the socket address. Clients control the left side; the proxies append on the right.
- **Default:** 1 on Render (`RENDER=true`): the address Render's proxy saw. 0 elsewhere: the socket only.
- Malformed entries are never used as keys.
- **Requests through the Vercel rewrite therefore key on Vercel's egress address.** That's why authenticated traffic, which is most of it, is keyed on the credential instead. Raising the setting to 2 would reach the browser's address, but a request sent straight to the Render URL could then choose its own key. Leave it at 1 unless Render becomes reachable only through Vercel.

**Credential keys:** a SHA-256 of the token or key, never the unverified `sub`. That stops a forged token from using up someone else's allowance.

**Limits of this design:**
- The counters are per process (a `shortcut:` comment in the code). That's correct for the single Render instance; move them to a shared store before scaling out.
- The Python services see only the gateway's address; that's not needed today.

**Tests:** `backend/tests/rateLimit.test.mjs`, **12/12**. They cover:
- the IP rules: spoofed left entries ignored, Vercel and Render chains, malformed headers, ports and IPv6;
- the hop defaults;
- guest-chat enforcement and recovery after the window;
- spoofing that doesn't create fresh buckets;
- per-credential isolation on a shared egress address;
- forged-token rotation stopped by the IP ceiling;
- the admin-login and SSO limits, and the unlimited paths;
- normal console use (240 calls per minute for 10 minutes) never limited;
- the 429 format;
- bounded memory.

The end-to-end check is in section 7.

### 5. Test results (full working tree, after this pass)

| Suite | Passed | Failed | Skipped | Failures |
|---|---:|---:|---:|---|
| Node backend | 226 | 1 | 13 | "every Node test file imports the isolation guard first": Jyotirmayee's test file (T2 patch). `sqliteConcurrentOpen` passed this run but is intermittent (T1 patch). |
| Python inference + providers + GPU Health | 521 | 0 | 1 | |
| Notifications | 271 | 3 | 17 | `test_broadcast_batch.py` ×3 (T2 patch) |
| RAG | 27 | 0 | 0 | |
| Database recovery suite (default) | 84 | 0 | 2 | The skips need a production schema dump |
| Database recovery suite with a production schema dump | 112 | 0 | 0 | |
| TypeScript | pass | | | |
| Frontend (verification only) | 543 | 0 | 0 | |
| Production build | pass | | | |
| Isolated gateway integration run | 18 | 0 | 0 | |

**With the pending T1 and T2 patches applied** (in a temporary copy): Node **226 passed, 0 failed, 14 skipped**; notifications **275 passed, 0 failed, 17 skipped**.

### 6. Remaining bugs

| Bug | Owner | State |
|---|---|---|
| Guest chat 500 when the vector store can't be opened | Jyothi/Sathvik | R1 patch ready |
| Intermittent "database is locked" on parallel first opens of the customer SQLite database | Jyotirmayee | T1 patch ready |
| 4 outdated or misconfigured tests from `dffc2bf` | Jyotirmayee | T2 patch ready |
| Notifications honours dev flags on production hosts | Manya | P3 patch ready |
| The notifications app still has a `*.vercel.app` CORS regex (overridden on Render) | Manya | P12 patch ready |
| GPU Health routes open to every signed-in customer (no admin/operator role) | Sathwik | Pending |
| Workspace storage quota bypass; notebook-origin isolation | Jyotirmayee; Shivraj/diyal05 | Out of this pass's scope; see the earlier passes |
| Admin token still in the login JSON | Manya first, then Anjana | Pending (cookie migration) |

### 7. Integration status (phase 4)

**Isolated end-to-end run of the real gateway.**
- **Setup:** a temporary copy of the working tree with **no `.env` files**, so no production credentials existed in the process. Every database URL pointed at a local PostgreSQL database built from the migrations (000 → 015). The local Supabase mock was used, with no provider keys.
- **Result: 18/18 pass.**
  - The gateway and **both Python workers healthy**.
  - Without credentials, 401/403 from GPU Health, notifications, wallet, customer profile, `/recommend` and superadmin routes.
  - A forged bearer token refused.
  - The local origin allowed while another `vercel.app` origin got no CORS.
  - **Admin login limited at request 21 despite a new spoofed `X-Forwarded-For` on every request;** another client unaffected.
  - Guest chat limited at request 21; health checks never limited.
  - All processes stopped and ports freed.
- **Not covered end-to-end:**
  - routing-decision persistence and RAG document processing, which need API keys and documents in the mock (covered by unit and migration tests);
  - signed-in Cognito flows, which need real tokens;
  - wallet operations with a signed-in user.

| Area | Status |
|---|---|
| Customer API (authorization, isolation) | **COMPLETED** (unit tests + end-to-end refusals) |
| RAG processing | **PARTIALLY COMPLETED** (unit tests; chat fallback bug found, R1) |
| Routing-decision persistence | **PARTIALLY COMPLETED** (008 tested locally; the table is missing in production until 008 is approved) |
| GPU Health persistence and authorization | **PARTIALLY COMPLETED** (persistence fallback and 014 tested; customer-only access pending Sathwik) |
| Notifications and wallet APIs | **PARTIALLY COMPLETED** (suites pass; end-to-end refusals verified) |
| Database connectivity | **COMPLETED** (SSL verified read-only, third pass) |
| Service-to-service | **COMPLETED** (gateway to both workers verified end-to-end) |

### 8. Production-readiness assessment

**Not ready for paying customers yet.**
- **Unchanged blockers:**
  - simulated payments and GPUs, plus demo inference (the render patch, P7);
  - the workspace storage quota;
  - notebook isolation;
  - the chat handler creating active profiles (Manya).
- **This pass closed:** missing rate limiting, and the spoofable or always-identical client IP.
- **This pass's code changes are safe to deploy:** they only add limits, which are generous for normal use, plus the trusted-address plumbing.

### 9. Remaining deployment tasks

1. **Review and commit** this pass's files (section 2), together with the earlier passes' uncommitted changes in your scope.
2. **After deploy, watch for 429s** in the Render logs. If shared Vercel egress addresses cause guest-chat 429s for real users, raise the `chat` limit in `rateLimit.mjs` rather than the proxy-hop setting.
3. **Teammates apply** T1, T2 and R1 (Jyotirmayee; Jyothi/Sathvik), and P3 and P12 (Manya).
4. **Apply migration 015** in the next window (approved; confirmed a no-op). Then 014, 008, 007 and 013 as their approvals arrive (`docs/MIGRATION_EXECUTION_PLAN.md`).
5. **Before running more than one Render instance,** move the rate-limit counters to a shared store.

## Sixth pass: migration approval execution plan

**New `docs/MIGRATION_EXECUTION_PLAN.md`:**
- the approval table;
- dependencies;
- prerequisites and exact commands;
- for each of 015, 014, 008, 007 and 013: affected objects, application changes, locks, pre-check, backup, apply, verification SQL with expected results, and when rollback is safe;
- recovery steps;
- outstanding approvals.

**Nothing was applied.** Production was not contacted in this pass.

| Migration | Approver(s) | Status | Production effect | App change needed |
|---|---|---|---|---|
| 000 baseline | Anjana | **APPROVED, new environments only** | Never run on production | — |
| 007 document isolation | Jyothi and Anjana | **PENDING APPROVAL** (Jyothi) | 2 columns, 2 CHECKs and 1 index on `document_metadata`. The 4 documents become `quarantined`. | None. Admin uploads and customer listings start using Supabase instead of the local cache. |
| 008 routing decisions | diyal05 and Anjana | **PENDING APPROVAL** (diyal05) | New table, index, RLS and policy | None. `/recommend` starts returning a `decision_id`. |
| 013 function grants | Anjana | **PENDING APPROVAL** | Revokes browser-role EXECUTE on 3 functions | None |
| 014 GPU Health cleanup | **Anjana and Sathwik** | **PENDING APPROVAL** (both) | Drops 4 duplicate indexes, adds the CHECK, narrows `service_role` | None (the backend connects as `postgres`) |
| 015 workspace files grants | Anjana | **APPROVED, not applied** | No-op on production | None |

**The 4 RAG documents (007), corrected:**
- **Customers already don't see them.** The customer listing filters on `visibility`, which production lacks, so the query errors and falls back to the local SQLite cache.
- **After 007:** they become `quarantined`, so they stay hidden from customers and visible to admins. Their rows are untouched (rehearsed).
- **Chatbot retrieval** uses the vector store's own tags and is unaffected.
- **To publish any of them,** an admin re-uploads it as `public` or `organization`. Jyothi decides.

**Rehearsal on production's exact schema** (new section 6 of `database/scripts/test_migrations.py`, using a read-only schema dump):
- 015, 014, 008, 007 and 013 each applied twice, verified and rolled back: **112 passed, 0 failed, 0 skipped**.
- The default run without the dump: **84 passed, 0 failed, 2 skipped**.

**Rollback safety, in short:**
- **014:** safe at any time; no data change.
- **015:** no rollback on production. It is a no-op there, and its rollback would add grants.
- **008:** safe only if the recorded decisions can be lost; export them first.
- **007:** safe only while every row is still `quarantined` and has no `uploaded_by_admin_id`. The plan has the check query.

**Files this pass:**
- new `docs/MIGRATION_EXECUTION_PLAN.md`;
- `database/scripts/test_migrations.py` (section 6);
- `database/migrations/MIGRATIONS.md` (approval statuses; a rule to follow the plan);
- `docs/DATABASE_RECOVERY_CHECKLIST.md` (statuses, section 6, counts);
- this report.

## Fourth pass: database recovery and migration audit

**Scope:** schema recovery and migrations only. Production was accessed **read-only**:
- a schema-only `pg_dump` (no data; `pg_dump` reads inside a read-only transaction and the session was also forced read-only);
- row counts and catalog queries.

Nothing was applied to production, no data was read or changed beyond counts, and no service was started.

### Findings

| # | Finding | Detail |
|---|---|---|
| R1 | **18 production tables were never created by a file in git history** | `admin_sessions`, `admin_users`, `audit_logs`, `deployments`, `gpu_listings`, `gpu_providers`, `inferxe_notifications`, `notebook_sessions`, `order_reviews`, `orders`, `organization_members`, `organizations`, `profiles`, `saved_gpu_listings`, `ssh_public_keys`, `usage_records`, `user_access_policies` and `wallet_accounts`. A search of every commit, including deleted files and stashes, found no `CREATE TABLE` for them, only a test fixture and the local SQLite equivalents. They were most likely created in the Supabase dashboard or SQL editor; Postgres records no creation time. |
| R2 | **13 more tables exist only because application code creates them** | `api_keys`, `gpu_deployments`, `gpu_inventory`, `gpu_maintenance_schedules`, `inference_requests`, `notebook_instances`, `notification_outbox`, `notifications`, `ssh_keys`, `users`, `wallet_transactions`, `wallets` and `workspace_settings`. Migrations 004, 005, 006, 011 and 012 reference them, so a fresh database cannot be built from the repository. |
| R3 | **Three functions are created by no migration** | `set_updated_at` (used by 11 triggers, and assumed to exist by 004), `bump_admin_session_version` and `sync_customer_profile` |
| R4 | **The 18 tables only reference each other** | 30 foreign keys, including the cycle `profiles.organization_id` <-> `organizations.owner_user_id`. RLS is on for all of them. Policies exist on 3 (`admin_sessions`, `admin_users`, `profiles`, all for `service_role`). 11 have the `set_updated_at` trigger. Rows (production, 2026-11-30): `audit_logs` 222, `profiles` 191, `admin_sessions` 153, `organizations` 9, `admin_users` 5, `deployments` 5, `ssh_public_keys` 3, `notebook_sessions` 2, `organization_members` 2, `orders` 1; the other 8 have 0. |
| R5 | **`004_admin_users_role_and_sessions.sql` is a data migration** | It promotes one fixed production admin and fails on any other database. It can't run in a new environment; its schema parts are now in 000. |
| R6 | **009 leaves browser-role grants in new environments** | `009_customer_workspace_files.sql` creates its table without a REVOKE. Production has no such grants; a rebuilt database does. Fixed for new environments by 015. |
| R7 | **A database built from 010 lacks the one GPU Health index production uses** | `ix_gpu_health_history_created_at`, used for fleet history. 014 now creates it when missing. |
| R8 | **Overlapping and unused tables** | Pairs: `ssh_keys`/`ssh_public_keys`, `notifications`/`inferxe_notifications`, `wallets`/`wallet_accounts`, `gpu_deployments`/`deployments`. `inferxe_notifications` has 0 rows and **no code references it**: a cleanup candidate for its owner. Nothing is proposed for removal here. |

### Migration proposals (none applied)

| File | Purpose | Local test | Status |
|---|---|---|---|
| new `database/migrations/000_baseline_schema.sql` | Recovered definitions of the 31 tables (R1, R2) and the 3 functions (R3): columns, defaults, CHECK/PK/UNIQUE/FK constraints, 53 indexes, 11 triggers, RLS, 3 policies and grants. Generated from the read-only dump. Idempotent; for new environments only. | **Rebuilt database matches production on 319 statements;** all remaining differences explained (`docs/DATABASE_RECOVERY_CHECKLIST.md` section E). Run against a copy of production's schema: **343/343 statements unchanged**, so an accidental production run is harmless. | **PENDING APPROVAL** (Anjana), to add for new environments |
| `007_document_metadata_tenant_isolation.sql` (existing) | RAG tenant isolation columns | Applies on a fresh build and a second time; the CHECK works; its rollback works | **PENDING APPROVAL** (Jyothi and Anjana). **Impact:** production's **4** existing documents (status `reindexed`, no organization) become `quarantined`. *Corrected in the sixth pass:* customers already don't see them today, because the customer listing query fails on the missing column and falls back to the local cache. Admins still see them, and chatbot retrieval is unaffected. |
| `008_routing_decisions.sql` (existing, diyal05) | Routing decision log | Applies twice; `service_role` can insert; `anon` refused; invalid `mode` rejected; foreign key types match production (`api_keys.id` uuid). Its mode values match `routing.py`. | **PENDING APPROVAL** (diyal05 and Anjana). The file has no rollback section; the rollback is `DROP TABLE public.routing_decisions`, written in the recovery checklist. |
| `014_gpu_health_history_cleanup.sql` (updated) | Now also creates `ix_gpu_health_history_created_at` when missing (R7). On production that index exists, so behaviour there is unchanged. | Production-shaped table **13/13**; 010-built table **5/5** | **PENDING APPROVAL.** No approval from Anjana or Sathwik is recorded. |
| new `015_customer_workspace_files_revoke_public.sql` | Removes browser-role grants on `customer_workspace_files` (R6). No-op on production. | In the recovery test | **PENDING APPROVAL** (Anjana) |

**Full recovery test (local PostgreSQL 18, a fresh database set up like a Supabase project): 60/60 pass.**
1. Every file applied on a fresh database, then the whole list again: all 38 runs (19 files, twice) succeeded.
2. End state: 37 tables, RLS on all, no browser-role table grants, and no browser-role EXECUTE on our functions.
3. Behaviour as each role: the trigger fires; the 007, 008, 013 and 015 rules hold.
4. Rollbacks of 015, 014, 013, 007 and 008, each verified.

**Now permanent in the repository (fifth pass):** `py -3.12 database/scripts/test_migrations.py`.
- **Default run:** 84 passed, 0 failed, 1 skipped.
- **With `--production-schema-dump`:** 87 passed, 0 failed, 0 skipped.
- **Coverage:** the original 60 recovery checks unchanged, plus the 014 tests (13 and 5), baseline idempotency, and new end-state checks.
- **Isolation:** it builds a temporary local cluster on `127.0.0.1` and deletes it afterwards. Non-loopback hosts are refused (tested: exit 1 before connecting). It never reads `.env` or database URLs.
- **Documentation:** `docs/DATABASE_RECOVERY_CHECKLIST.md`, section F.

### Documentation added or updated

- **new `docs/DATABASE_SCHEMA_REFERENCE.md`:** every column, type, nullability and default of the 18 tables, plus constraints, foreign keys, indexes, triggers, RLS and policies, and production row counts.
- **new `docs/DATABASE_RECOVERY_CHECKLIST.md`:** prerequisites, build order (`000` -> `015`, with the 004 data-step exception), verification queries, per-file rollbacks, known differences from production, and the production rules.
- **`database/migrations/MIGRATIONS.md`:** rows for 000 and 015; the 004 data-step warning; next free number now **016**; recovered-drift section.

### Approvals needed

1. **Anjana:**
   - adopt 000 for new environments;
   - approve 014 (with Sathwik) and 015 for production;
   - approve 007 and 008 together with their owners.
2. **Sathwik:** 014.
3. **Jyothi:** 007, accepting that the 4 existing documents are quarantined (or plan their re-upload first).
4. **diyal05:** 008.
5. **Table owners:** decide on `inferxe_notifications` (unused) and the overlapping pairs (R8).

## 0. Third pass: CORS and database SSL

**Scope:** CORS and database SSL only. No live Render variable was changed, nothing was deployed, and no database was modified. The live database check was read-only.

### Which origins need access

| Caller | How it reaches the backend | Needs CORS? |
|---|---|---|
| Production frontend `https://inferxe-main-project-ouf1.vercel.app` | `/api/*` on its own origin; `vercel.json` rewrites it to `https://inferxe-backend.onrender.com` server-side | No (same-origin to the browser). Kept in `FRONTEND_URL`/`CORS_ALLOWED_ORIGINS` anyway, so a direct call still works. |
| Vercel preview deployments | Same `vercel.json` rewrite, on their own origin | No |
| Local development (`npm run dev`, port 5173; preview 4173) | Vite proxy (`frontend/vite.config.ts`) to the local services | No. Only a developer who points `VITE_*_API_ENDPOINT` straight at a service needs it, and localhost stays allowed outside production. |
| Anything else on `*.vercel.app` | — | **Must not** get credentialed CORS: anyone can deploy there |

**Checks behind this table:**
- No frontend code or local `frontend/.env*` file points at `onrender.com`.
- All admin cookies are `SameSite=Lax`, so other sites never receive them.
- All 17 credentialed `fetch` calls in the frontend go to same-origin `/api`.

### Changes

| Change | Files | Status |
|---|---|---|
| **Explicit CORS allowlist on Render.** The gateway's policy moved into its own module. Allowed: `FRONTEND_URL` and `CORS_ALLOWED_ORIGINS` (exact matches), and `http://localhost:*`/`http://127.0.0.1:*` **only when the host is not marked production or staging** (`NODE_ENV`/`INFERXE_ENV`/`APP_ENV`). The `*.vercel.app` pattern and `ALLOW_VERCEL_PREVIEW_ORIGINS` are gone. `Vary: Origin` is now sent on every response, so caches can't reuse one origin's answer for another. | new `backend/scripts/corsPolicy.mjs`; `backend/scripts/render-gateway.mjs` (3 functions removed, 1 import) | **COMPLETED** |
| **Inference app:** removed `allow_origin_regex=r"^https://.*\.vercel\.app$"`. On Render the gateway replaces these headers anyway; this closes the same hole for direct access. | `backend/inference/main.py` (CORS block only; Sathwik's held GPU Health router change in the same file is untouched) | **COMPLETED** |
| **Notifications app:** the same regex | patch `docs/proposals/notifications-cors-explicit-origins.patch` (Manya's file). With it: 272 pass, and only the 3 known failures. Its test fails without it. | **PENDING APPROVAL** |
| **Database SSL required.** The inference engine adds `sslmode=require` for any non-local PostgreSQL host when the URL has no `sslmode`. An explicit `?sslmode=` (e.g. `verify-full` with `sslrootcert`) wins, and local hosts are left alone. The notifications service already did this (`notifications/db.py:323-329`). Node uses Supabase over HTTPS only. Before, the inference engine got libpq's default `prefer`, which silently falls back to plaintext. | `backend/inference/database.py` | **COMPLETED** |
| **Env templates:** the connection-string format with `?sslmode=require`; what `FRONTEND_URL`/`CORS_ALLOWED_ORIGINS` are for; that `ALLOW_VERCEL_PREVIEW_ORIGINS` is no longer read | `backend/.env.example`, `.env.example` | **COMPLETED** |

**Driver compatibility:**
- `sslmode` goes to psycopg2 2.9.12 through SQLAlchemy 2.0's `connect_args`, the same path already used for `connect_timeout`.
- It also works for `postgresql+psycopg`.
- psycopg2 parses it; the test checks that.
- **Live, read-only:** the engine built from `backend/.env`'s `SUPABASE_DATABASE_URL`, with `DATABASE_URL` removed as on Render, connected with `sslmode=require`, `ssl_in_use=True`, a read-only session, and a successful catalog query.

### Tests

| Test | Result |
|---|---|
| new `backend/tests/corsPolicy.test.mjs`: configured origins allowed; other `vercel.app` sites, preview URLs, look-alike hosts, wrong scheme, `null` and empty refused, even with the old flag set to `true`; localhost refused on production hosts unless listed; localhost allowed in development; headers echo only allowed origins, with credentials and `Vary: Origin` | **5/5 pass** |
| new `backend/inference/tests/test_database_ssl.py`: `require` for remote hosts (`postgresql://`, `+psycopg2`, `postgres://`, ports 5432/6543); an explicit `sslmode` wins; local hosts untouched; psycopg2 accepts it | **4/4 pass**; **1 fails without the change** |
| existing URL-parsing and `init_db` tests | 16/16 pass |
| Full suites, after this pass | **Node** 228 tests: 213 pass, 2 fail, 13 skip. **Python inference + GPU Health:** 521 pass, 1 skip. **Notifications:** 271 pass, 3 fail, 17 skip. **RAG:** 27 pass. **TypeScript:** pass. **Frontend:** 543/543 pass. **Build:** pass. |
| Failures | All pre-existing; none involve CORS or SSL. Node: the teammate test file missing its guard import, plus the intermittent `sqliteConcurrentOpen` (Jyotirmayee's held customer-database change; failed 2 of 5 isolated reruns today). Notifications: the 3 outdated `test_broadcast_batch` tests. The fixes for both teammate test issues are in P4. |

**Cognito, cookies and API requests:**
- **Unchanged by design:** no auth code was touched; cookies are `SameSite=Lax`; the frontend uses same-origin `/api`.
- **Covered by the full Node suite:** customer and admin auth, cookies and session tests.
- **Covered by the frontend suite.**
- **Not tested here:** a signed-in browser session against a deployed build, which needs a deploy.

### Remaining deployment steps

1. **Before deploying,** confirm Render's `FRONTEND_URL`/`CORS_ALLOWED_ORIGINS` hold the production frontend origin. `render.yaml` sets both to `https://inferxe-main-project-ouf1.vercel.app`. Add any other site that calls the Render URL **directly**, as exact origins; previews don't need adding.
2. **If a teammate runs a local frontend against the Render URL directly** (not through Vite's proxy), add `http://localhost:5173` to `CORS_ALLOWED_ORIGINS`, or point them at the proxy.
3. **After deploying,** in the browser console on the production site: sign in, load the dashboard, and confirm no CORS errors. From another origin, a request to the Render URL should get no `Access-Control-Allow-Origin`.
4. **Remove the now-unused `ALLOW_VERCEL_PREVIEW_ORIGINS` key** from `render.yaml`, together with the pending render patch (P7). It is left in place for now so that patch still applies.
5. **Optional, stronger:** set Render's `SUPABASE_DATABASE_URL` to `?sslmode=verify-full&sslrootcert=<Supabase CA bundle>` and ship the CA certificate in the image. `require` encrypts but doesn't verify the server certificate.
6. **Manya applies P12.**

## 1. Previously completed fixes and their verification

| # | Fix | Status | Verification this pass |
|---|---|---|---|
| F1 | Inference startup never creates or changes tables in a non-local database (`init_db` is local-only; the explicit script uses `allow_remote=True`) | **COMPLETED** | 5 tests, 3 of which fail without the fix. **Added:** a test for the exact startup call (`init_db()` with a remote default engine). |
| F2 | GPU Health history uses `SUPABASE_DATABASE_URL` when `DATABASE_URL` is unset (Render) | **COMPLETED** | Unit test of the URL choice. **Live, read-only:** with `DATABASE_URL` removed, the inference service's own engine (from `backend/.env`'s `SUPABASE_DATABASE_URL`) connected through the fallback (psycopg2, port 5432), found `gpu_health_history`, and a write was refused. Client SSL is on. |
| F3 | `ADMIN_DEV_FALLBACK` ignored on production and staging hosts (Node and Python) | **COMPLETED**, extended | Node 4/4 and Python 5/5 tests. **Gap found and closed:** two more places read the flag directly, letting a publishable (browser) key stand in for the service key (`backend/lib/supabase.js:55`, `backend/database/supabaseProfiles.js:42`). Both now respect production markers. New test, which fails without the fix. The notifications service has the same gap: section 3, P3. |

## 2. Newly implemented changes

| # | Change | Status | Test |
|---|---|---|---|
| N1 | **The superadmin notification fallback now saves.** When the notifications service is unreachable, `triggerSuperAdminGovernanceNotification` writes the notifications directly, as intended. Before, it called `.catch()` on Supabase query builders, which have none (postgrest-js 2.119). That threw a TypeError and **nothing was ever stored**. Also: it no longer overwrites existing superadmin profiles with the actor's email; it inserts a profile only when one is missing, using that admin's own email, the same rule as the Python service. The call to the service has a 3 s timeout, since it is awaited before the create/delete response. It returns `false` when nothing was stored. | **COMPLETED** | new `backend/tests/superadminNotificationFallback.test.mjs` (2 tests; the storage test fails without the fix). Jyotirmayee's 5 existing integration tests still pass. |
| N2 | Publishable-key dev fallback gated on production markers (part of F3) | **COMPLETED** | `supabaseEnvConfig.test.mjs` (+1) |
| N3 | **Migration index** `database/migrations/MIGRATIONS.md`: production status of every file (checked read-only), the duplicate-number rule, the next free number (015) and the schema drift | **COMPLETED** | read-only marker check (section 4) |
| N4 | GPU Health service patch: final version, for Sathwik | **PENDING APPROVAL** | 28/28 GPU Health tests with the patch; its new persistence test fails without it |
| N5 | Notifications production gate patch, for Manya | **PENDING APPROVAL** | 278 pass with the patch (271 plus 7 new); the 7 new tests fail without it |
| N6 | Test fixes for the 4 failures from `dffc2bf`, for Jyotirmayee | **PENDING APPROVAL** | with the patch: notifications 275 pass and 0 fail; the safety test passes |

## 3. Remaining approval-dependent changes

| # | Item | Needs | Status |
|---|---|---|---|
| P1 | Migration 014 (GPU Health table) | Anjana and Sathwik | **PENDING APPROVAL** |
| P2 | `docs/proposals/gpu-health-local-only-schema.patch` | Sathwik | **PENDING APPROVAL** |
| P3 | `docs/proposals/notifications-dev-fallback-production-gate.patch` | Manya | **PENDING APPROVAL** |
| P4 | `docs/proposals/teammate-test-fixes-dffc2bf.patch` | Jyotirmayee (and Manya for the notifications test file) | **PENDING APPROVAL** |
| P5 | Migration 013 (function EXECUTE grants) | Anjana | **PENDING APPROVAL** |
| P6 | Migrations **007** and **008**: never applied (section 4) | Anjana; Jyothi for 007, diyal05 for 008 | **PENDING APPROVAL.** Local test done in the fourth pass (60/60). 007 quarantines production's 4 documents. |
| P7 | `docs/proposals/render-production-gpu.patch` (`INFERXE_ENV=production`, no mock GPUs, no demo inference) | Anjana | **PENDING APPROVAL** |
| P8 | `docs/proposals/dockerfile-nonroot.patch` and wiring in `backend/requirements.lock` | Anjana, after a Render preview build | **PENDING APPROVAL** |
| P9 | Drop `idx_profiles_email` | Anjana | **PENDING APPROVAL** |
| P10 | CORS: `*.vercel.app` wildcard replaced by an explicit allowlist | — | **COMPLETED** in code, third pass (section 0); takes effect on the next deploy. The Python notifications part is in P12. |
| P11 | Database SSL required | — | **COMPLETED** in code, third pass (section 0): the inference engine now adds `sslmode=require`; notifications already did. No live setting change needed. |
| P12 | `docs/proposals/notifications-cors-explicit-origins.patch` (remove the vercel.app regex from the notifications app) | Manya | **PENDING APPROVAL** |

## 4. Database and migration findings

**Migration 014 final review**
- **File name:** the file is `014_gpu_health_history_cleanup.sql`. The task description called it `_alignment.sql`.

| Check | Result |
|---|---|
| Redundant indexes | Drops exactly 4: two identical copies of `(health_status)`, `(gpu_id, created_at)` duplicating `(gpu_id, created_at DESC)`, and `(gpu_id)` as a prefix. Each drop happens only while its replacement exists. Keeps `pkey`, `(gpu_id, created_at DESC)`, `(health_status)`, and `(created_at)`, which is the only one with scans (4). |
| Status CHECK | `health_status IN ('healthy','warning','critical','unknown','unavailable')`, exactly `HealthStatus` in `gpu_health/core/types.py`. `availability_status` is deliberately left unconstrained. |
| `service_role` | Narrowed to `SELECT, INSERT`. The service only inserts and reads. The Python backend connects as `postgres`, so this affects only PostgREST. |
| Production compatibility | Production pre-check today (read-only): 0 rows, 0 invalid statuses, the 8 expected indexes. |
| Safety | One transaction with `lock_timeout = 5s`, idempotent. Instant on 0 rows. |
| Rollback | Restores production's exact state (verified). |
| Local tests | Production-shaped table: **13/13**. **New this pass:** a table created by migration 010, as in a fresh environment: **5/5**. Both runs are clean, 010's inline CHECK is reused rather than duplicated, and 010's indexes are kept. |

**Duplicate number 009 and tracking**
- **No tracking anywhere:** production has no `supabase_migrations.schema_migrations` and no custom table. `schema_migrations` in `customerDatabase.js` belongs to the local SQLite database only.
- **Both 009 files are applied** (9/9 and 3/3 objects present).
- **Renaming would break references for no gain.** The fix is the index (N3), which defines their order and the next free number (015).
- **`004` is also used five times.**

**Schema drift (read-only marker check of every file)**
- **007 `document_metadata_tenant_isolation` is not applied** (0/3). The RAG metadata upsert sends `visibility` and `uploaded_by_admin_id`, so Supabase writes fail and fall back to the local SQLite cache.
- **008 `routing_decisions` is not applied** (0/3). `POST /recommend` answers but records nothing (`decision_id: null`, error logged).
- **Stale headers:** several files still say "PROPOSED, NOT APPLIED" after being applied (005, 006, 010, 011). The index is now the source of truth.
- **18 production tables have no `CREATE TABLE` in the repo,** including `profiles`, `deployments`, `orders` and `admin_users`.
- **13 tables are created by application code at startup:** notifications `init_db`, and the ORM (now local-only).
- **Recommendation:** a read-only `pg_dump --schema-only` baseline as `000_baseline_schema.sql`. Status: **PENDING APPROVAL**.

**Permissions:**
- RLS is on for all 36 public tables.
- `anon` and `authenticated` have no table grants. This includes `customer_workspace_files`, checked today.
- `service_role` holds all 7 privileges on every table (the Supabase default). Narrowing is proposed only for `gpu_health_history` (014); doing it elsewhere needs a per-table review of what the backend writes.

**Queries:**
- GPU Health `_get_db` ran `create_all` on every history request, now against Supabase on Render. Fixed in P2: local only, once per process.
- The legacy engine holds **one** pooled connection (`pool_size=1`, 5 s wait), sized for startup checks. Concurrent GPU Health history requests now queue on it. That's fine at today's traffic; raise the pool when GPU Health gets real use.

## 5. Authentication and security improvements

| Area | Finding | Status |
|---|---|---|
| Dev fallbacks | All `ADMIN_DEV_FALLBACK` reads in Node and inference now respect `INFERXE_ENV`/`APP_ENV`/`NODE_ENV` (F3, N2). Notifications pending (P3). | **PARTIALLY COMPLETED** |
| Account-status verification | Inference and notifications deny with 503 when the lookup fails, outside development. Inference is fixed; notifications ignores production markers for its dev flags until P3. | **PARTIALLY COMPLETED** |
| Admin and Super Admin authorization | Roles come from `admin_users` through the database-checked session, never from token claims. Superadmin routes check the role. No issue found. | **COMPLETED** (review) |
| Session handling | Sessions are checked against the database on every request. Logout revokes server-side and clears the cookie with matching attributes. The admin token is still also returned in the login JSON; the plan is in `docs/proposals/admin-session-cookie-migration.md`, and notifications goes first. | **PENDING** (cookie migration; Manya first) |
| Rate limiting | Admin login has a lockout (address plus email). Inference has its own limits. Customer API routes and guest chat have no rate limit, and a real limit needs the real client IP behind Vercel and Render (one diagnostic deploy). | **PENDING** |
| CORS | Explicit allowlist on Render; localhost only outside production (section 0). The notifications app still has the regex, which is overridden on Render (P12). | **COMPLETED** (gateway, inference); **PENDING APPROVAL** (notifications, P12) |
| Security headers | Vercel sends the headers, including report-only CSP. Render's direct API responses carry none; low impact for JSON. | **PENDING** (low) |
| Customer isolation, request validation | Re-checked in the routes touched this pass; queries filter on the verified `sub`. No new issue. | **COMPLETED** (review) |

## 6. Notifications

| Item | Status |
|---|---|
| Superadmin notification fallback never saved anything (N1) | **COMPLETED** |
| Notifications dev flags not gated on production (`notifications/auth.py:634-640`, Manya) | **PENDING APPROVAL** (P3) |
| Secure cookie authentication: the service accepts only `Authorization: Bearer` | **PENDING** (Manya; cookie migration step 1) |
| Backend-to-backend call (Node to notifications on port 8002) forwards the admin Bearer token; the service verifies it as an admin session | **COMPLETED** (review) |
| `_broadcast_notifications` pre-filter (`dffc2bf`): if its `SELECT` fails inside a transaction, the `except` continues in an aborted transaction | **PENDING** (low; the profiles table always exists; Manya and Jyotirmayee) |

## 7. Test results

Run on the full working tree, 2026-11-30, after this pass's changes. **No new failures:** the failing set is the same 4 tests as before this pass.

| Suite | Result | Failures | Cause |
|---|---|---|---|
| Node backend | 223 tests: **209 pass, 1 fail, 13 skip** (first pass: 206/1/13) | `every Node test file imports the isolation guard first` | Teammate test file (below) |
| Python inference + providers + GPU Health | **517 pass, 1 skip** (first pass: 516) | none | |
| Notifications | **271 pass, 3 fail, 17 skip** | `test_broadcast_batch.py` ×3 | Outdated teammate tests (below) |
| RAG | **27 pass** | none | |
| TypeScript | pass | none | |
| Frontend (verification only; no frontend code changed) | 56 files, **543 pass** | none | |
| Production build | pass (11 s) | none | |
| Migration 014 (local PostgreSQL 18) | 13/13 and 5/5 | none | |

**The 4 failures from `dffc2bf` (investigated):**

| Failure | Reproducible | Before `dffc2bf` | Cause | Caused by our fixes |
|---|---|---|---|---|
| `test_broadcast_batch.py` ×3 | yes, every run | **passed** (7/7 on its parent) | **Outdated test assumptions.** The commit added a `SELECT … FROM profiles` pre-filter. The tests assert the exact SQL sequence and use a fake cursor without `fetchall()`. The insert itself works. | no |
| `every Node test file imports the isolation guard first` | yes, every run | the test file did not exist | **Test file defect.** The new `superadminNotificationsIntegration.test.mjs` lacks the first-line guard import. | no |

Fixes for both are in P4. With them applied: notifications 275 pass and 0 fail.

**Intermittent:**
- `sqliteConcurrentOpen` (customer SQLite WAL switch, Jyotirmayee's held file): failed 3 of 8 runs on 2026-11-28; passed in this pass's runs.
- In one temporary-copy run, `test_cross_service_nodejs_minted_token_verifies_in_python` failed once and passed on both reruns.

**Not executed:**
- The full stack: the notifications worker runs `init_db` against production at startup.
- Signed-in browser tests.
- Any real GPU.

## 8. Deployment readiness

| Area | Finding | Status |
|---|---|---|
| Inference to Supabase | Verified read-only with the Render-style configuration (F2). On deploy the service connects at startup, logs the masked URL, and creates nothing. | **COMPLETED** |
| `render.yaml` | `NODE_ENV=production` is set, so the new production gates apply to all workers, which inherit it. `INFERXE_ENV` is not set (P7). `GPU_PROVIDERS=mock` and `INFERENCE_DEMO_MODE=true` are still on (P7). No `NOTEBOOK_PROXY_*`, so notebooks stay closed (correct for now). | **PENDING APPROVAL** |
| Docker | `npm ci` from the lockfile. Python dependencies are unpinned (lock ready). `psycopg2-binary` is present for the new database path. Runs as root (P8). | **PENDING APPROVAL** |
| Health check | `/healthz` returns 503 unless both workers accept connections (TCP only). | **COMPLETED** (earlier) |
| Startup and shutdown | Workers restart 2 s after a crash, but not during shutdown. `SIGTERM` stops them, with a 3 s limit. | **COMPLETED** (review) |
| Logging | Database URLs are masked. Errors log type names. No secrets found in the log paths reviewed. | **COMPLETED** (review) |
| Database SSL | Required by both Python services (section 0) | **COMPLETED** |

**Verdict: not ready for paying customers.** The blockers outside this pass's scope stand: simulated payments, simulated GPUs and demo inference (P7), workspace storage quotas, notebooks, and the chat handler creating active profiles. **This pass's changes are safe to deploy:** they fail closed. Watch the first Render logs for "Schema not changed" and the legacy database connection line.

## 9. Files modified and why

**This pass:**

| File | Reason |
|---|---|
| `backend/auth/adminAuth.js` | N1: superadmin notification fallback (code written by Jyotirmayee in your admin-auth file) |
| `backend/lib/supabase.js` | N2: publishable-key fallback respects production markers |
| `backend/database/supabaseProfiles.js` | N2 (same check) |
| new `backend/tests/superadminNotificationFallback.test.mjs` | N1 test |
| `backend/tests/supabaseEnvConfig.test.mjs` | N2 test |
| `backend/inference/tests/test_init_db_local_only.py` | Startup-call test (F1) |
| new `database/migrations/MIGRATIONS.md` | N3 |
| `docs/proposals/gpu-health-local-only-schema.patch` (updated), new `notifications-dev-fallback-production-gate.patch`, new `teammate-test-fixes-dffc2bf.patch` | Proposals P2, P3, P4 |

**First pass (still uncommitted):**
- `backend/inference/database.py`, `backend/inference/scripts/init_db.py`, `backend/inference/supabase_config.py`, `backend/inference/auth.py`, `backend/auth/adminSessionStore.js`;
- `backend/auth/tests/admin-dev-fallback.test.mjs`, `backend/inference/tests/test_profile_status_client.py`, `backend/inference/tests/test_init_db_local_only.py`;
- `database/migrations/014_gpu_health_history_cleanup.sql`.

**Backups:** `C:\Users\anjana\inferxe-backups\pre-impl-20261130\` and `…\pre-impl-20261130b\`.

## 10. Remaining risks

1. **Silent data loss from unapplied migrations:** routing decisions (008) and RAG document metadata (007).
2. **No migration tracking,** plus 18 tables with no definition in the repo. A new environment cannot be rebuilt from the repository.
3. **Startup schema changes:** the notifications `init_db` still runs at every start against production.
4. **The notifications dev flags** are still honoured on production hosts until P3.
5. **CORS:** fixed on Render in the third pass. The notifications app's own regex remains until P12; it is overridden on Render.
6. **No rate limits** on customer API routes and guest chat.
7. **Production configuration:** mock GPUs and demo inference enabled; root container; unpinned Python dependencies.
8. **One pooled connection** for GPU Health history.

## 11. Recommended next steps, in priority order

1. Review and commit this pass's and the first pass's changes (your scope), then deploy and watch the Render logs.
2. Approve the render patch (P7): `INFERXE_ENV=production`, no mock GPUs, no demo inference.
3. Manya: apply P3, then the cookie fallback (step 1 of the admin-token migration).
4. Test 007 and 008 locally, then apply them with the owners' approval (P6).
5. Approve migration 014 (Anjana and Sathwik), and Sathwik applies P2.
6. Jyotirmayee applies P4, so all suites go green.
7. Deploy the third-pass CORS and SSL changes, and remove the obsolete `ALLOW_VERCEL_PREVIEW_ORIGINS` key from `render.yaml` (section 0).
8. Take the read-only schema baseline dump, and move startup table creation into migrations.
9. Migration 013 and the `idx_profiles_email` drop.
10. A diagnostic deploy for the real client IP, then rate limits.
