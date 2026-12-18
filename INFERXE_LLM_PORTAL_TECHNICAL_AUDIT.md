# Inferxe LLM Portal – Complete Technical Audit

**Audit Date:** 2026-12-14  
**Repository State:** Branch `development` at `837523f` with uncommitted working-tree additions/modifications for LLM Portal Billing (`wallet_billing.py`, `BillingPage.tsx`, `billingClient.ts`, `OverviewPage.tsx`, `navigation.ts`, `paths.ts`, `LlmPortalApp.tsx`, `backend/notifications/router.py`, `backend/notifications/service.py`) and local `WALLET_SELF_RECHARGE_ENABLED=true` in `backend/.env`.  
**Mode:** Read-only audit report. No existing project files were modified and no commits/pushes were performed during this audit.

**Status Legend:**
- **BUILT & VERIFIED** — Implementation inspected and confirmed by passing automated tests/checks in this session.
- **BUILT BUT UNVERIFIED** — Implementation inspected in code, but end-to-end execution or full test suite could not complete/was not run in this environment.
- **PARTIALLY IMPLEMENTED** — Core path exists, but important functionality, edge-case handling, or persistence is incomplete.
- **NOT IMPLEMENTED** — Absent from the codebase.
- **BUG / ERROR** — Confirmed defect or behavioral mismatch found in inspected code.
- **SECURITY RISK** — Confirmed security weakness, bypass, or missing defense-in-depth control.
- **UNVERIFIED** — File, endpoint, or runtime path was not inspected or tested before the audit concluded.

---

## 1. Executive Summary

The Inferxe LLM Portal (`/llm/*`) is a multi-service full-stack application composed of a React/Vite SPA (`frontend/src/features/llm/`), an OpenAI-compatible inference and gateway service (`backend/inference/` on port `8001`), a wallet/notifications/Paytm service (`backend/notifications/` on port `8002`), and a legacy/parallel chat microservice (`backend/llm_portal/` on port `8003`).

**Key strengths observed:**
- Unified OpenAI-compatible chat gateway (`POST /api/v1/chat/completions`, `GET /api/v1/models`) supports `groq`, `openrouter`, `gemini`, `cerebras`, and `nvidia`, with cheapest/fastest routing, capability tags, SSE streaming, automatic pre-stream failover, and SHA-256 hashed API key + Cognito RS256 JWKS verification.
- Frontend LLM Portal (`OverviewPage`, `ModelsPage`, `ModelDetailPage`, `ChatPanel`, `ApiKeysPage`, `BillingPage`, `SettingsPage`) builds cleanly (`tsc --noEmit` + `vite build`) and passes all `74` Vitest files (`685` tests).
- Wallet credits, Paytm order verification, and atomic `wallet_transactions` debit/credit operations use `SELECT ... FOR UPDATE` and outbox idempotency in `backend/notifications/service.py`.

**Critical & High-Priority Findings:**
1. **No LLM Fund Reservation System & No Migrations 030–035 (`NOT IMPLEMENTED` / `BUG / ERROR`, Critical):** Pre-call checks only verify `balance <= 0` (`wallet_billing.py`). Concurrent requests can bypass balance checks and overdraw; post-call clamping (`allow_partial_clamp=True`) absorbs the shortfall on the platform side. Migrations `030–035` do not exist (`database/migrations/` ends at `020_llm_model_endpoints.sql`).
2. **Volatile In-Memory Sub-Paisa Metering (`PARTIALLY IMPLEMENTED` / `BUG / ERROR`, High):** Sub-paisa LLM costs (`< ₹0.01`) are buffered only in process memory (`_pending_subpaisa` in `backend/inference/wallet_billing.py`), causing unbilled revenue loss on restart/deploy or multi-worker drift.
3. **LLM Usage Debits Cannot Be Refunded (`BUG / ERROR`, High):** `NotificationService.process_wallet_refund` (`backend/notifications/service.py:1686`) strictly requires `transaction_type == "usage_charge"`, rejecting LLM debits recorded with `transaction_type="llm_usage"`.
4. **PostgreSQL `inference_requests` Status Constraint Mismatch (`BUG / ERROR`, High):** `000_baseline_schema.sql:209` restricts `status` to `('pending','success','failed')`, while `backend/inference/service.py:534` and `supabase_telemetry.py:59` write `'timeout'`, which fails DB check constraints.
5. **Failed Mid-Stream Disconnects Inflate `/api/v1/usage` Spend (`BUG / ERROR`, High):** `chat_gateway._relay` (`chat_gateway.py:207`) records `status="failed"` with estimated tokens; `service.py:695` writes `cost > 0` on failed rows, and `routing.summarize_usage` sums `cost` across failed rows even though `wallet_billing.py` does not debit failed calls.
6. **Ollama / Demo Mode Fails on `/api/v1/chat/completions` (`BUG / ERROR`, High):** `/api/v1/inference/models` advertises `default_model` (`nvidia/...`) as `enabled: true` in Ollama/Demo mode, but `chat_gateway._endpoints()` (`chat_gateway.py:71`) rejects it with HTTP `503` whenever `NVIDIA_API_KEY` is missing.
7. **Pending Production Migrations `019` & `020` (`PARTIALLY IMPLEMENTED`, High):** Per `database/migrations/MIGRATIONS.md`, `019_inference_request_cost_precision.sql` (8-decimal INR cost column) and `020_llm_model_endpoints.sql` (DB-backed model catalogue) remain unapplied in production.

---

## 2. Architecture Overview

### Topology & Routing
- **Frontend SPA (`frontend/`):** React 19 + TypeScript + Vite 7. Routes `/llm/*` are lazy-loaded under `<LlmGuard>` in `frontend/src/App.tsx:132-149`.
- **Development Proxies (`frontend/vite.config.ts:39-60`):**
  - `/api/v1/*` → Port `8001` (`backend/inference/main.py`)
  - `/api/llm/*` → Port `8003` (`backend/llm_portal/main.py`)
  - `/api/wallet/*`, `/api/notifications/*`, `/api/workspace/*`, `/api/chat/*` → Port `8002` (`backend/notifications/main.py`)
  - `/api/customer/*`, `/api/admin/*` → Port `5174` / Vite middleware (`backend/api/supabaseApi.js`, `backend/auth/adminAuth.js`)
- **Production Gateway (`backend/scripts/render-gateway.mjs` & `vercel.json`):**
  - Vercel rewrites `/api/*` to Render (`vercel.json:18-22`).
  - `render-gateway.mjs` spawns and proxies ONLY **Port `8001` (`inference`)** and **Port `8002` (`notifications`)**, plus in-process Node auth/workspace handlers. It does **not** run or proxy `llm_portal` (Port `8003`).
- **Backend Databases & State:**
  - `backend/inference/` persists `api_keys`, `inference_requests`, `routing_decisions`, and reads `llm_model_endpoints` via Supabase PostgREST (`SUPABASE_SERVICE_ROLE_KEY`).
  - `backend/notifications/` persists `wallets`, `wallet_transactions`, `payment_orders`, `workspace_settings`, `notifications`, `notification_outbox` directly over `psycopg2` (`DBConnection`).
  - Port `8001` communicates with Port `8002` over loopback HTTP (`127.0.0.1:8002`) authenticated by HMAC-SHA256 (`X-Internal-Timestamp`, `X-Internal-Signature`).

---

## 3. Complete Endpoint Inventory

> **Note:** Endpoints below cover all discovered LLM, API key, usage, billing, wallet, and internal routes in inspected files (`backend/inference/routes.py`, `backend/notifications/router.py`, `backend/notifications/payments.py`, `backend/llm_portal/router.py`, `backend/llm_portal/main.py`). Non-LLM GPU/storage/SSH/notebook endpoints in `routes.py` were excluded from detailed trace (`UNVERIFIED` for LLM scope).

| Method | URL | Service | Auth / RBAC | Rate Limit | DB Operations | Status |
|---|---|---|---|---|---|---|
| `GET` | `/api/v1/health` | 8001 | Public | `120/m` (Render GW only) | Probes `api_keys` (limit 1) + SQL `engine` | **BUILT BUT UNVERIFIED** |
| `GET` | `/api/v1/inference/models` | 8001 | `verify_inference_caller` (Cognito ID JWT or `inf_*` key with `inference` scope) | `120/m` (Render GW) | Reads `llm_model_endpoints` (60s cache) | **BUILT & VERIFIED** |
| `GET` | `/api/v1/models` | 8001 | `verify_inference_caller` | `120/m` (Render GW) | Reads `llm_model_endpoints` + `inference_requests` (24h stats, 60s cache) | **BUILT & VERIFIED** |
| `GET` | `/api/v1/inference/stats` | 8001 | `verify_inference_caller` | `120/m` (Render GW) | Reads `inference_requests` (last 24h, limit 1000) | **BUILT & VERIFIED** |
| `POST` | `/api/v1/inference` | 8001 | `verify_inference_caller` + active profile check | `120/m` (Render GW) + Semaphore (`INFERENCE_MAX_CONCURRENCY`) | Inserts `inference_requests`; calls 8002 internal wallet debit | **PARTIALLY IMPLEMENTED** (no reservation; `TestClient` suite unverified in sandbox) |
| `POST` | `/api/v1/chat/completions` | 8001 | `verify_inference_caller` + active profile check | `120/m` (Render GW) + Semaphore | Inserts `inference_requests`; calls 8002 balance check & debit | **PARTIALLY IMPLEMENTED** (Ollama/Demo broken; no reservation) |
| `GET` | `/api/v1/usage` | 8001 | `verify_inference_caller` (tenant-scoped by `user_id`) | `120/m` (Render GW) | Selects `inference_requests` (`eq.user_id`, limit ≤ 1000) | **PARTIALLY IMPLEMENTED** (1000-row cap; includes failed stream costs) |
| `POST` | `/api/v1/api-keys` | 8001 | `require_cognito_user` (Cognito ID JWT) | `120/m` (Render GW) | Inserts `api_keys` (SHA-256 hash) + notification | **BUILT BUT UNVERIFIED** |
| `GET` | `/api/v1/api-keys` | 8001 | `require_cognito_user` (`eq.user_id`) | `120/m` (Render GW) | Selects `api_keys` (`eq.user_id`) | **BUILT BUT UNVERIFIED** |
| `DELETE` | `/api/v1/api-keys/{key_id}` | 8001 | `require_cognito_user` (owner check; 403 cross-tenant) | `120/m` (Render GW) | Updates `api_keys` (`status='revoked'`) + notification | **BUILT BUT UNVERIFIED** |
| `POST` | `/api/v1/internal/chat-completion` | 8001 | `_require_internal_chat_token` (SHA-256 token) | Blocked (`404`) by Render GW externally | None (no customer telemetry/billing) | **BUILT BUT UNVERIFIED** |
| `GET` | `/api/wallet/balance` | 8002 | `get_current_user` (Cognito JWT) | `300/m` (Render GW) | Reads `wallets` by `user_id` | **BUILT BUT UNVERIFIED** |
| `GET` | `/api/wallet/transactions/history` | 8002 | `get_current_user` (tenant-scoped `user_id`) | `300/m` (Render GW) | Reads `wallet_transactions` (`ORDER BY created_at DESC`, limit ≤ 200) | **BUILT BUT UNVERIFIED** |
| `POST` | `/api/wallet/transactions` | 8002 | `get_current_user` (`WALLET_SELF_RECHARGE_ENABLED` for customer top-up; admin for other user) | `300/m` (Render GW) | Outbox + `wallets` + `wallet_transactions` + `notifications` + `audit_logs` | **BUILT BUT UNVERIFIED** |
| `POST` | `/api/wallet/refund` | 8002 | `get_current_user` | `300/m` (Render GW) | Refunds `usage_charge` debits only (**rejects `llm_usage`**) | **BUG / ERROR** |
| `GET` | `/api/wallet/internal/balance/{user_id}` | 8002 | `require_internal_service` (loopback + HMAC-SHA256) | None (loopback) | Reads `wallets` | **BUILT & VERIFIED** (unit mocked DB) |
| `POST` | `/api/wallet/internal/llm-debit` | 8002 | `require_internal_service` (loopback + HMAC-SHA256) | None (loopback) | Outbox (`llm_debit:<request_id>`) + `wallets` + `wallet_transactions` | **BUILT & VERIFIED** (unit mocked DB) |
| `GET` | `/api/wallet/payments/config-status` | 8002 | `UNVERIFIED` (code in `payments.py` past line 100 not fully read) | `300/m` (Render GW) | Checks `payment_orders` table + `PAYTM_*` env | **UNVERIFIED** |
| `GET/POST` | `/api/wallet/payments/...` | 8002 | `get_current_user` / Paytm checksum callback | `300/m` (Render GW) | `payment_orders` + `process_wallet_recharge` | **UNVERIFIED** (requires migration `018` & Paytm staging) |
| `GET/POST` | `/api/workspace/settings` | 8002 | `get_current_user` | `300/m` (Render GW) | `workspace_settings` + `_current_month_spend` | **BUILT BUT UNVERIFIED** |
| `GET` | `/api/llm/health` | 8003 | Public | None | None | **BUILT BUT UNVERIFIED** (not in `render-gateway.mjs`) |
| `GET` | `/api/llm/chat/models` | 8003 | `llm_portal.auth.require_user` | None | None | **BUILT BUT UNVERIFIED** (no `assert_profile_active`, unused by frontend) |
| `POST` | `/api/llm/chat` | 8003 | `llm_portal.auth.require_user` | Process-wide `MinuteBudget` (`30/m`) | None | **BUILT BUT UNVERIFIED** (legacy; no usage/billing) |
| — | Admin LLM endpoint CRUD routes | 8001 | `NOT IMPLEMENTED` | — | — | **NOT IMPLEMENTED** (`llm_model_endpoints` has no admin API in repo) |

---

## 4. Frontend Feature Audit (`frontend/src/features/llm/`)

| Feature / Page | File(s) | Data Source | Status | Observed Findings & Issues |
|---|---|---|---|---|
| **Portal Guard & Shell** | `LlmGuard.tsx`, `LlmShell.tsx`, `LlmTopbar.tsx`, `App.tsx` | `authStore` | **BUG / ERROR** | 1) **Dead Search Button:** `LlmTopbar.tsx:116` dispatches `inferxe:palette`, but `App.tsx:132-149` (`isLlmPortal`) never mounts `<CommandPalette />`. 2) **Dead Notification Bell:** `LlmTopbar.tsx:158` has no `onClick` handler or fetch. 3) **Stale Quick-Action Hint:** `LlmTopbar.tsx:31` mentions `"GPU fit estimator"` (removed from LLM catalog). 4) **Role Check:** `LlmGuard.tsx:29` only checks `session?.token`, not customer role. |
| **Overview Dashboard** | `OverviewPage.tsx` | `/api/wallet/balance`, `/api/v1/usage` | **PARTIALLY IMPLEMENTED** | Wallet balance, spend, tokens, requests, and top models are wired to live APIs and covered by Vitest (`overview.test.tsx`, `billing.test.tsx`). However, `"Spend and tokens per day"` (`OverviewPage.tsx:104-106`) and `"Recent requests"` (`OverviewPage.tsx:130-134`) remain hardcoded empty states. |
| **Playground** | `ChatPage.tsx`, `ChatPanel.tsx`, `chatClient.ts` | `/api/v1/inference/models`, `/api/v1/models`, `/api/v1/chat/completions` | **BUILT & VERIFIED** (frontend mocked) | Real SSE streaming, token/cost/latency/fallback display, speciality grouping, trimHistory limits (`4000` chars/msg, `16000` total, `1024` max tokens). **Gap:** `route` is hardcoded to `'cheapest'` (`ChatPanel.tsx:220`); users cannot switch to `'fastest'` or adjust temperature/`max_tokens` in UI. Mic button (`ChatPanel.tsx:401`) is permanently disabled. |
| **Models Catalogue & Detail** | `ModelsPage.tsx`, `ModelDetailPage.tsx`, `models.ts` | Static `MODELS` / `MODEL_SOURCES` + live `/api/v1/models` | **BUILT & VERIFIED** (frontend mocked) | Displays real live prices from `/api/v1/models` for mapped `SERVED_MODELS` (`llama-3.1-8b`, `llama-3.1-70b`, `mistral-small-24b`) and model comparison up to 3 models. **Gap:** Gateway models not in static `MODELS` (e.g., `gpt-oss-20b`, `gpt-oss-120b`, `gemini-3.5-flash`) do not appear in `/llm/models` cards (only in Playground & Billing pricing table). `MarketplacePage.tsx` is orphaned/unmounted dead code. |
| **API Keys** | `ApiKeysPage.tsx`, `apiKeyService.ts` | `/api/v1/api-keys` | **BUILT & VERIFIED** (frontend mocked) | Create (with one-time secret modal + acknowledgement), list, and revoke (`ConfirmDialog`) all wired cleanly; client rejects non-Cognito ID tokens before calling backend. |
| **Usage Analytics** | Removed from `navigation.ts`, `paths.ts`, `LlmPortalApp.tsx` | `/api/v1/usage` (surfaced in Overview & Billing) | **NOT IMPLEMENTED** | Standalone `/llm/usage` route and sidebar item were intentionally removed; per-model spend breakdown lives inside `/llm/billing` (`BillingPage.tsx`). |
| **Billing & Wallet** | `BillingPage.tsx`, `billingClient.ts` | `/api/wallet/*`, `/api/workspace/settings`, `/api/v1/usage`, `/api/v1/models` | **BUILT & VERIFIED** (frontend mocked; live 8002 unverified) | Credit balance, multi-currency switcher (`INR/USD/EUR/GBP/AED`), Add credits modal (presets + demo top-up + Paytm JS Checkout + payment orders), monthly spend limit modal, per-model LLM spend, per-token pricing table, and paginated/filtered ledger. **Discrepancy:** Uses `85 INR/USD` (`currency.ts`) while backend uses `92.55 INR/USD`. |
| **Settings** | `SettingsPage.tsx` | `updateDisplayName`, `changeUserPassword` | **BUG / ERROR** | 1) **Dead Button:** `"Inspect JWT Session Token"` (`SettingsPage.tsx:220`) has no `onClick` handler. 2) **Static/Misleading Security Claims:** `SettingsPage.tsx:421-444` hardcodes `"Two-Factor Authentication (TOTP) Enabled · Active"`, `"Zero Cross-Border Data Transfer Enforced"`, and `"Ed25519 signatures"` regardless of actual user/tenant configuration. |
| **Support** | `LlmPortalApp.tsx` (`PlannedPage`) | None | **NOT IMPLEMENTED** | Renders `"Coming soon"` empty state (`PlannedPage.tsx`). |

---

## 5. Provider Integration Audit (`backend/providers/llm_router.py`, `nvidia_provider.py`, `chat_gateway.py`)

| Provider | Adapter & Base URL | Key Env Var | Streaming | Usage Extraction | Status | Issues Found |
|---|---|---|---|---|---|---|
| **Groq** | `OpenAICompatibleChatAdapter` (`https://api.groq.com/openai/v1`) | `GROQ_API_KEY` | Yes (`stream_options={"include_usage": True}`) | `_usage_dict` | **BUILT & VERIFIED** (mocked upstream) | Adapter `_client` cached forever without lock (`llm_router.py:215-230`). Live upstream call unverified. |
| **OpenRouter** | `OpenAICompatibleChatAdapter` (`https://openrouter.ai/api/v1`) | `OPENROUTER_API_KEY` | Yes | `_usage_dict` | **BUILT & VERIFIED** (mocked upstream) | Free `:free` pool models can rate-limit (`429`); intentionally excluded from `auto`/tag routing. Live upstream call unverified. |
| **Gemini** | `OpenAICompatibleChatAdapter` (`https://generativelanguage.googleapis.com/v1beta/openai/`) | `GEMINI_API_KEY` | Yes | `_usage_dict` adjusts `max(completion_tokens, total - prompt)` for thinking tokens | **BUILT & VERIFIED** (mocked upstream) | Same `stream_options={"include_usage": True}` assumption; live Google OpenAI-compat behavior unverified. |
| **Cerebras** | `OpenAICompatibleChatAdapter` (`https://api.cerebras.ai/v1`) | `CEREBRAS_API_KEY` | Yes | `_usage_dict` | **BUILT & VERIFIED** (mocked upstream) | `llm_router.py:324-325` notes Cerebras prices in `DEFAULT_MODEL_PRICES_USD` are **unverified**; live upstream call unverified. |
| **NVIDIA** | `NVIDIAProvider` (`nvidia_provider.py`) / `_NVIDIA` in `chat_gateway.py` | `NVIDIA_API_KEY` | `/chat/completions` yes; `/inference` no | `response.usage` | **PARTIALLY IMPLEMENTED** | `NvidiaChatAdapter` (`llm_router.py:74`) lacks `chat_stream()`. In `chat_gateway.py:71`, `configured_models()` rejects with `503` if `NVIDIA_API_KEY` is unset even when Ollama/Demo mode is active. |
| **Ollama** | `OllamaChatAdapter` (`llm_router.py:110`) & `OllamaInferenceProvider` (`service.py:70`) | `OLLAMA_BASE_URL`, `INFERENCE_OLLAMA_ENABLED` | **No** (`stream: False`) | `prompt_eval_count`, `eval_count` | **PARTIALLY IMPLEMENTED** | Works via `POST /api/v1/inference` and `/internal/chat-completion`, **broken** on `POST /api/v1/chat/completions` (`503`). |
| **Demo** | `DemoProvider` (`service.py:119`) | `INFERENCE_DEMO_MODE` | **No** | `len(prompt)//4`, word count | **PARTIALLY IMPLEMENTED** | Works via `POST /api/v1/inference`, **broken** on `POST /api/v1/chat/completions` (`503`). |

**Failover & Latency:**
- `chat_gateway.complete` & `chat_gateway.stream` (`chat_gateway.py:46,107-167`) retry up to `MAX_ATTEMPTS = 3` **only before the first token is sent**; failed pre-stream attempts log `status="failed"` with `0` tokens (`latency_ms` via `time.perf_counter()`). Mid-stream errors cannot fail over and emit an SSE `error` event.
- `POST /api/v1/inference` (`service.py:407-458`) has **no failover**, **no `"auto"`**, and **no capability tag routing**.

---

## 6. Pricing & Commission Audit

**Formula (`backend/providers/llm_router.py:513-527`):**
- $\text{provider\_cost} = \frac{\text{in\_tokens} \times p_{\text{in}} + \text{out\_tokens} \times p_{\text{out}}}{1{,}000{,}000} \times \text{rate}$
- $\text{commission} = \text{provider\_cost} \times \frac{\text{commission\_pct}}{100}$
- $\text{customer\_cost} = \text{round}(\text{provider\_cost} + \text{commission}, 8)$
- Defaults: `DEFAULT_USD_INR_RATE = 92.55` (`llm_router.py:350`), `DEFAULT_COMMISSION_PCT = 15.0` (`llm_router.py:351`).
- Precedence: `DEFAULT_MODEL_PRICES_USD` < `llm_model_endpoints` (migration `020`, 60s cache) < `LLM_MODEL_PRICES_JSON`.

**Verified Sample Calculations (observed via Python read-only check):**
- `groq/openai/gpt-oss-20b` (`$0.17` in / `$0.36` out per 1M, `15%`, `92.55` INR/USD) for `1000` in + `500` out:
  `provider_cost = ₹0.0323925`, `commission = ₹0.00485887`, `customer_cost = ₹0.03725137`.
- `openrouter/openai/gpt-oss-20b` (`$0.03` / `$0.13`) for `1000` in + `500` out:
  `provider_cost = ₹0.00879225`, `commission = ₹0.00131884`, `customer_cost = ₹0.01011109`.
- `gemini/gemini-3.5-flash` (`$1.50` / `$9.00`) per 1M: `input_inr_per_1m = ₹159.64875`, `output_inr_per_1m = ₹957.8925`.
- `nvidia/nemotron-3.5-bolt-e4b`: `priced = False`, `customer_cost = ₹0.0`.

**Pricing Issues Identified:**
1. **FX Rate Inconsistency (`BUG / ERROR`, Medium):** Backend converts USD→INR at `92.55` (`llm_router.py:350`), while frontend `currency.ts:23` converts INR→USD at `85`. Switching `/llm/billing` display currency to `USD` inflates displayed token rates by ~8.9%.
2. **Failed Stream Cost Pollution (`BUG / ERROR`, High):** `chat_gateway.py:207` + `service.py:695` + `routing.py:163` record and sum `cost` on mid-stream `status="failed"` rows.
3. **Unpriced NVIDIA Models (`PARTIALLY IMPLEMENTED`, Medium):** All `nvidia/*` models cost `₹0.00` (`priced=False`) regardless of `NVIDIA_API_KEY` usage.
4. **Hardcoded / Unapplied DB Pricing (`PARTIALLY IMPLEMENTED`, Medium):** `020_llm_model_endpoints.sql` is unapplied in production (`MIGRATIONS.md:50`), and `_catalog_cache` (`llm_router.py:406`) updates without a `threading.Lock()`. No Admin CRUD routes exist to update `llm_model_endpoints`.

---

## 7. Wallet & Billing Audit (`wallet_billing.py`, `notifications/service.py`, `notifications/router.py`)

| Workflow | Implementation | Status | Findings |
|---|---|---|---|
| **Balance Check** | `wallet_billing.check_wallet_balance_for_model` → `GET /api/wallet/internal/balance/{user_id}` | **PARTIALLY IMPLEMENTED** | Only blocks when `balance <= 0` for paid models (`402`). Fails open if Port `8002` is unreachable unless `LLM_WALLET_ENFORCE_STRICT=true`. |
| **Fund Reservation** | None | **NOT IMPLEMENTED** | No pre-call hold/reservation lock exists. Concurrent requests against low balance can all pass `balance > 0` and overdraw. |
| **Unused Reservation Release / Expiry** | None (only exists for `volume_sync` file uploads) | **NOT IMPLEMENTED** | No LLM reservation table, release, or cleanup exists; **migrations 030–035 do not exist**. |
| **Actual Usage Calculation & Sub-Paisa Settlement** | `wallet_billing.accrue_and_settle_llm_cost` → `POST /api/wallet/internal/llm-debit` | **PARTIALLY IMPLEMENTED** | Accurate `Decimal` accumulation in `_pending_subpaisa`, settling `₹0.01` multiples. **Critical flaw:** `_pending_subpaisa` is in-memory only and is lost on worker restart or split across multiple processes. |
| **Wallet Debit (`process_wallet_debit`)** | `backend/notifications/service.py:1475-1605` | **BUILT & VERIFIED** (unit FakeDB) | Uses `DBConnection(autocommit=False)`, `notification_outbox` idempotency (`llm_debit:<request_id>`), `SELECT ... FOR UPDATE`, `transaction_type="llm_usage"`, `emit_debit_notification=False`, and triggers low-balance threshold alerts (`<=100`, `<=25`, `<=0`). |
| **Negative Balance Prevention (`allow_partial_clamp`)** | `service.py:1517-1519` | **PARTIALLY IMPLEMENTED** | Clamps `amount = min(curr_balance, requested_amount)` so `wallets.balance` never goes negative, but unrecovered excess spend is silently absorbed without debt tracking. |
| **Refund Handling (`process_wallet_refund`)** | `backend/notifications/service.py:1686` | **BUG / ERROR** | Rejects `transaction_type="llm_usage"` because it hardcodes `str(original_tx["transaction_type"]) != "usage_charge"`. |
| **Top-Ups & Transaction History** | `/api/wallet/transactions`, `/api/wallet/transactions/history`, `/api/wallet/payments/*` | **BUILT BUT UNVERIFIED** | Code supports demo top-up (when `WALLET_SELF_RECHARGE_ENABLED=true`) and Paytm JS Checkout (`payments.py`, requires `018_payment_orders.sql` & `PAYTM_*`). Live DB & Paytm execution `UNVERIFIED`. |

---

## 8. Database & Migration Audit

Inspected `database/migrations/000_baseline_schema.sql`, `004_notifications_wallet_indexes.sql`, `005_supabase_access_pattern_indexes.sql`, `016_api_key_scopes.sql`, `018_payment_orders.sql`, `019_inference_request_cost_precision.sql`, `020_llm_model_endpoints.sql`, and `database/migrations/MIGRATIONS.md`.

- **Migrations 030–035:** **NOT IMPLEMENTED** — highest migration file in repository is `020_llm_model_endpoints.sql`.
- **Unapplied Production Migrations (`MIGRATIONS.md` as of 2026-11-30 check):**
  - `019_inference_request_cost_precision.sql` (`numeric(14,4)` → `numeric(18,8)`) is **NOT applied** in production: sub-paisa LLM costs `< ₹0.00005` round to `0` in PostgreSQL.
  - `020_llm_model_endpoints.sql` (`llm_model_endpoints` table) is **NOT applied** in production.
  - `018_payment_orders.sql` (`payment_orders`) is **NOT applied** in production.
  - `017_rate_limit_counters.sql` (`rate_limit_counters`) is **NOT applied** in production.
  - `008_routing_decisions.sql` (`routing_decisions`) is **NOT applied** in production.
  - `016_api_key_scopes.sql` (`api_keys.scopes`) is **NOT applied** in production.
- **Schema / Constraint Bugs:**
  - `000_baseline_schema.sql:209`: `inference_requests_status_check` allows only `('pending','success','failed')`, conflicting with `service.py:534` and `supabase_telemetry.py:59` (`'timeout'`).
  - `wallets.balance` and `wallet_transactions.amount` are `numeric(14,2)` (`000_baseline_schema.sql:467,486`), incompatible with direct sub-paisa LLM charges without DB-backed sub-paisa ledger/accumulation.
  - No `llm_reservations` or `llm_unbilled_usage` table exists.
- **Query Scaling:**
  - `supabase_telemetry.py:700-725` & `routes.py:1653`: `/api/v1/usage` fetches up to `1000` raw rows (`limit=1000`) and aggregates in Python, silently under-reporting totals once a customer exceeds `1,000` requests. Same `1000`-row cap affects `chat_gateway._cached_stats()` (`chat_gateway.py:295`).

---

## 9. Security Audit

- **API Key Storage & Verification (`BUILT & VERIFIED` in code):** Keys use `secrets.token_urlsafe(32)`, stored strictly as SHA-256 hex digests (`supabase_api_keys.py`, `auth.py:226-247`), verified with `hmac.compare_digest` (`supabase_api_keys.py:841`), checked for revocation/expiry/scopes (`016`), and enforce `assert_profile_active`. Rejects direct `nvapi-` upstream keys (`auth.py:355`).
- **Cognito Auth (`auth.py` & `llm_portal/auth.py`):** Validates RS256 JWKS signature, `iss`, `aud`, `exp`, `iat`, `sub`, `token_use == "id"`, failing closed (`503`) if JWKS is unreachable. `is_test_mode_enabled()` refuses `INFERXE_TEST_MODE=1` under `uvicorn`/`gunicorn`/`hypercorn` or production envs. **Gap:** `llm_portal/auth.py` (`8003`) skips `assert_profile_active()`, allowing suspended profiles to call `/api/llm/chat` if port `8003` were exposed.
- **Internal HMAC Endpoints (`notifications/auth.py:745-775`):** Loopback IP allowlist + timestamp (±60s) + HMAC-SHA256 (`require_internal_service`) protects `/api/notifications/internal`, `/api/wallet/internal/balance/{user_id}`, and `/api/wallet/internal/llm-debit`.
- **Rate Limiting (`SECURITY RISK`, Medium):**
  - Rate limiting (`backend/scripts/rateLimit.mjs`) only runs inside `render-gateway.mjs`. Direct requests to FastAPI (`8001`/`8002`) have no per-IP or per-tenant HTTP rate limiter (only process concurrency semaphore on `8001`).
  - `backend/scripts/rateLimit.mjs` uses in-memory counters by default (`017_rate_limit_counters.sql` unapplied), and `llm_portal` (`8003`) uses a single global `MinuteBudget` across all customers (cross-tenant DoS vector if `8003` is exposed).
- **CORS (`corsPolicy.mjs` & `inference/main.py:169-193`):** Explicit origin allowlist only (`*.vercel.app` wildcard removed).
- **CSP vs Paytm (`BUG / ERROR` / `SECURITY RISK`, Low):** `vercel.json:14` `Content-Security-Policy-Report-Only` omits Paytm CheckoutJS hosts (`securegw.paytm.in`, `securegw-stage.paytm.in`) from `script-src`/`connect-src`.
- **SQL Injection / Sanitization:** `notifications/service.py` uses parameterized `%s` queries; `supabase_api_keys.py` and `supabase_telemetry.py` scrub URLs, JWTs, `inf_*`, `nvapi-*`, and `sb_secret_*` via `sanitize_diagnostic_text`.

---

## 10. Test Results (Observed in This Session)

| Suite / Command | Result | Details |
|---|---|---|
| `npm --prefix frontend run build` (`tsc --noEmit && vite build`) | **PASSED** | `3113` modules built in `13.88s` (1 Vite chunk size warning: `index-*.js` `554.84 kB`). |
| `npm --prefix frontend test` (`vitest run`) | **PASSED** | **74 test files passed, 685 tests passed** (`0` failed, `0` skipped) in `91.57s` (all frontend LLM Portal & customer tests use mocked `fetch`). |
| `.\.venv\Scripts\python.exe -m pytest` (unit subset: `test_llm_wallet_billing.py`, `test_llm_wallet_debit.py`, `test_chat_gateway.py`, `test_multi_provider_gateway.py`) | **PASSED** | **63 passed, 1 warning in 4.59s** (mocked FakeDB / FakeAdapter). |
| Pricing math verification (`python -c` importing `providers.llm_router`) | **PASSED** | Verified INR cost & 15% commission outputs for Groq, OpenRouter, Gemini, NVIDIA. |
| `npm --prefix backend test` (Node suite) | **FAILED / BLOCKED IN SANDBOX** | Admin auth unit tests passed, but loopback-socket tests (`customerWishlist.test.mjs`, `loadtest.test.mjs`, `workerProbe.test.mjs`) failed with `connect EACCES 127.0.0.1:...` due to sandbox network restriction. |
| Python `TestClient` / socketpair suites (`test_inference_api.py`, `test_routing.py`, `test_inference_concurrency.py`, `backend/llm_portal/tests/test_chat.py`, `test_wallet_correctness.py` `TestClient` cases, `task-477`) | **UNVERIFIED** | `starlette.testclient.TestClient` (`anyio` `BlockingPortal` socketpair) hung inside the Windows sandbox; `task-477` was terminated at 71+ passing dots per user instruction to stop test runs. |
| Live PostgreSQL migration runner (`database/scripts/test_migrations.py`), live provider API calls, Paytm staging checkout, browser E2E | **UNVERIFIED** | Not executed during this read-only audit. |

---

## 11. Bugs and Errors Identified

1. **[Critical] No Wallet Fund Reservation / Concurrent Overdraw Race** — `backend/inference/wallet_billing.py` (`check_wallet_balance_for_model`, `accrue_and_settle_llm_cost`). Two concurrent calls at `₹1.00` balance can both pass `balance > 0` and execute expensive generations; `allow_partial_clamp=True` (`backend/notifications/service.py:1517`) caps each debit at remaining balance and absorbs the deficit.
   - **Recommended Fix:** Introduce a DB-backed `llm_reservations` table with atomic hold on estimated max cost, settle actual usage, release remainder, and expire stale holds via cleanup job.
2. **[High] In-Memory Sub-Paisa Accrual Lost on Restart / Multi-Worker Split** — `backend/inference/wallet_billing.py:41` (`_pending_subpaisa`).
   - **Recommended Fix:** Persist sub-paisa precision ledger/remainder in PostgreSQL (`numeric(18,8)`) rather than process-local RAM.
3. **[High] `process_wallet_refund` Rejects `llm_usage` Debits** — `backend/notifications/service.py:1686`.
   - **Expected:** Eligible `llm_usage` debit transactions should be refundable (or settled via `usage_charge` / allow `("usage_charge", "llm_usage")`).
   - **Actual:** Hardcoded `!= "usage_charge"` raises `ValueError("Only usage_charge (debit) transactions are eligible for refund")`.
4. **[High] `inference_requests_status_check` Rejects `'timeout'`** — `database/migrations/000_baseline_schema.sql:209` vs `backend/inference/service.py:534` and `supabase_telemetry.py:59`.
   - **Recommended Fix:** Add a migration altering `inference_requests_status_check` to include `'timeout'`.
5. **[High] Failed Mid-Stream Disconnects Inflate `/api/v1/usage` Cost** — `backend/inference/chat_gateway.py:207`, `service.py:695`, `routing.py:163`.
   - **Recommended Fix:** Either exclude `status != 'success'` from `summarize_usage` cost totals or bill/settle partial mid-stream output consistently.
6. **[High] `/api/v1/chat/completions` Rejects `default_model` in Ollama / Demo Mode** — `backend/inference/chat_gateway.py:70-73` vs `routes.py:236-240`.
   - **Recommended Fix:** Route `default_model` in `chat_gateway.py` to `OllamaChatAdapter` / `DemoProvider` streaming fallback when `NVIDIA_API_KEY` is absent and Ollama/Demo is enabled.
7. **[Medium] Dead Search & Notification Controls in `LlmTopbar`** — `frontend/src/features/llm/shell/LlmTopbar.tsx:116,158` & `frontend/src/App.tsx:132-149`.
   - **Recommended Fix:** Mount `<CommandPalette />` inside the `isLlmPortal` branch in `App.tsx`, wire the notification bell to `/api/notifications`, and remove the stale `"GPU fit estimator"` quick-action hint.
8. **[Medium] Dead `"Inspect JWT Session Token"` Button & Hardcoded Security Claims** — `frontend/src/features/llm/pages/SettingsPage.tsx:220,421-444`.
   - **Recommended Fix:** Wire an actual decoded-claims modal (without exposing raw signature/secrets) or remove the dead button, and replace static `"TOTP Enabled"` / `"Ed25519"` claims with verified runtime state.
9. **[Medium] USD↔INR FX Rate Drift** — `backend/providers/llm_router.py:350` (`92.55`) vs `frontend/src/lib/currency.ts:23` (`85`).
   - **Recommended Fix:** Align `USD.inrPerUnit` (or serve the gateway's active `usd_inr_rate` in `/api/v1/models` / `/api/wallet/balance`).
10. **[Medium] `/api/v1/usage` & Provider Stats Truncated at 1,000 Rows** — `backend/inference/routes.py:1653`, `chat_gateway.py:295`, `supabase_telemetry.py:700-741`.
    - **Recommended Fix:** Aggregate usage and 24h provider stats in PostgreSQL (RPC/SQL) instead of fetching 1,000 raw rows into Python.
11. **[Low] Unsynchronized `_catalog_cache` & `_client` in `llm_router.py`** — `backend/providers/llm_router.py:215,405-426` lacks `threading.Lock()`.
12. **[Low] `vercel.json` CSP Report-Only Missing Paytm Domains** — `vercel.json:14`.

---

## 12. Missing & Partially Implemented Features

- **Missing (`NOT IMPLEMENTED`):**
  - Pre-call LLM wallet fund reservation, hold release, and expired-reservation cleanup (and migrations `030–035`).
  - Admin CRUD endpoints and UI for `llm_model_endpoints` (`020`).
  - Dedicated LLM Support page (`/llm/support` renders `PlannedPage`).
  - Overview `"Spend and tokens per day"` chart and `"Recent requests"` table (`OverviewPage.tsx` still shows empty placeholders).
  - `/api/v1/inference` failover, `"auto"`, and tag routing parity with `/api/v1/chat/completions`.
  - Per-user rate limiting inside `backend/inference` (`8001`) independent of `render-gateway.mjs`.
- **Partially Implemented (`PARTIALLY IMPLEMENTED`):**
  - Sub-paisa wallet metering (volatile in-memory accumulator).
  - Ollama & Demo support in Playground `/chat/completions`.
  - NVIDIA NIM pricing (`0.0` INR / unpriced).
  - `ModelsPage.tsx` catalogue coverage (only static `MODELS` entries appear as cards; gateway-only models like `gpt-oss-20b` and `gemini-3.5-flash` are only in Playground and Billing pricing table).
  - `backend/llm_portal` (`8003`) legacy chat service (started in local dev, omitted in `render-gateway.mjs`, unused by frontend).

---

## 13. Areas That Remain Unverified (`UNVERIFIED`)

- Full Python `TestClient` suites (`test_inference_api.py`, `test_routing.py`, `test_inference_concurrency.py`, `backend/llm_portal/tests/test_chat.py`, `test_security_hardening.py` `TestClient` cases) and `test_supabase_api_keys.py` / `test_supabase_telemetry.py` complete runs (blocked/stopped in sandbox).
- Node loopback tests (`customerWishlist.test.mjs`, `loadtest.test.mjs`, `workerProbe.test.mjs` failed with `EACCES` in sandbox).
- Live upstream calls to Groq, OpenRouter, Gemini, Cerebras, NVIDIA NIM, and local Ollama.
- Live PostgreSQL / Supabase execution of `018_payment_orders.sql`, `019_inference_request_cost_precision.sql`, `020_llm_model_endpoints.sql`, `database/scripts/test_migrations.py`, and Paytm staging JS Checkout (`backend/notifications/payments.py` lines `101–558`).
- Interactive live browser QA across dark/light themes on `/llm/*`.

---

## 14. Production Readiness Assessment

**Verdict: NOT PRODUCTION-READY FOR PAID EXTERNAL LLM BILLING.**  
The core OpenAI-compatible gateway, auth, and frontend LLM Portal are solidly structured and build/test cleanly on mocked paths, but real customer billing is blocked by missing reservations (concurrency overdraft risk), volatile in-memory sub-paisa accrual, unapplied database migrations (`016–020`), refund rejection on `llm_usage` debits, and unverified live provider/Paytm integrations.

---

## 15. Prioritized Fix Roadmap

- **P0 – Critical Security, Billing & Data Integrity**
  1. Implement DB-backed wallet reservations (`reserve` → `settle` → `release` + expiry cleanup) and persistent `numeric(18,8)` sub-paisa settlement ledger (replacing in-memory `_pending_subpaisa`).
  2. Allow `llm_usage` transactions in `NotificationService.process_wallet_refund` (`backend/notifications/service.py:1686`).
  3. Apply approved migrations `016`, `017`, `018`, `019`, `020`, and add a migration adding `'timeout'` to `inference_requests_status_check`.
  4. Exclude failed/disconnected stream rows from reported `/api/v1/usage` spend (or settle partial output atomically with status reconciliation).
- **P1 – Core Gateway & Provider Functionality**
  1. Wire `Ollama` and `DemoProvider` streaming/non-streaming fallback into `chat_gateway.py` so `default_model` never `503`s when `NVIDIA_API_KEY` is unset.
  2. Verify live provider adapters (Groq, OpenRouter, Gemini, Cerebras, NVIDIA) with real token/streaming responses and `stream_options` compatibility.
  3. Add Admin CRUD routes + UI for `llm_model_endpoints` (`020`) and remove or integrate legacy port `8003` (`llm_portal`).
  4. Fix `LlmTopbar` dead search/bell controls and `SettingsPage` dead JWT button / static security claims.
- **P2 – Pricing, Analytics & User Experience**
  1. Unify USD↔INR FX rate between backend (`92.55`) and frontend (`currency.ts`).
  2. Replace 1,000-row Python aggregation in `/api/v1/usage` and `_cached_stats` with SQL RPC aggregation.
  3. Populate `OverviewPage` daily spend/tokens chart and recent requests table, and expose `fastest` routing + temperature/`max_tokens` in `ChatPanel`.
- **P3 – Optimization & Advanced Features**
  1. Add `threading.Lock()` around `_catalog_cache` and `_client` in `llm_router.py`.
  2. Enable `RATE_LIMIT_STORE=supabase` (`017`) and add per-tenant rate limiting on FastAPI `8001` as defense-in-depth.
  3. Update `vercel.json` CSP with Paytm CheckoutJS origins and split large frontend bundle chunks (`index-*.js` > 500 kB).
