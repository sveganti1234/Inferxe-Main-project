-- 020: LLM catalogue table, read by backend/providers/llm_router.py (model_prices, canonical_model) once a minute
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database) and divyateja2219.
-- Until this table exists the gateway uses its built-in price table, so applying it changes nothing by itself.
-- One row per offer: a model as served by one provider. Precedence: built-in table < these rows < LLM_MODEL_PRICES_JSON.
--   id                "<provider>/<provider's model id>", e.g. groq/openai/gpt-oss-20b (provider: groq, openrouter, gemini, cerebras)
--   model             the model whichever provider serves it, e.g. openai/gpt-oss-20b; same-model routing and fallback
--                     group rows by it (NULL: the part of id after the provider)
--   *_usd_per_1m      the provider's list price, USD per 1M tokens
--   commission_pct    Inferxe's commission for this offer (NULL: LLM_INFERXE_COMMISSION_PCT)
--   enabled           false hides the offer, including a built-in one, without a deploy
-- Prices are not versioned here: each request stores the price it was billed at (inference_requests.cost).
--
-- Safe to re-run. New objects only.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT to_regclass('public.llm_model_endpoints');   -- NULL before 020

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.llm_model_endpoints (
  id text PRIMARY KEY CHECK (id ~ '^(groq|openrouter|gemini|cerebras)/.+'),
  model text CHECK (model IS NULL OR length(model) BETWEEN 1 AND 160),
  input_usd_per_1m numeric(12, 6) NOT NULL CHECK (input_usd_per_1m >= 0),
  output_usd_per_1m numeric(12, 6) NOT NULL CHECK (output_usd_per_1m >= 0),
  commission_pct numeric(5, 2) CHECK (commission_pct IS NULL OR commission_pct BETWEEN 0 AND 100),
  enabled boolean NOT NULL DEFAULT true,
  source_url text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS trg_llm_model_endpoints_updated_at ON public.llm_model_endpoints;
CREATE TRIGGER trg_llm_model_endpoints_updated_at BEFORE UPDATE ON public.llm_model_endpoints
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
ALTER TABLE public.llm_model_endpoints ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.llm_model_endpoints FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.llm_model_endpoints TO service_role;

-- The built-in table (llm_router.DEFAULT_MODEL_PRICES_USD, checked 2026-12-10), so the table starts complete.
INSERT INTO public.llm_model_endpoints (id, model, input_usd_per_1m, output_usd_per_1m) VALUES
  ('groq/openai/gpt-oss-20b', 'openai/gpt-oss-20b', 0.17, 0.36),
  ('groq/openai/gpt-oss-120b', 'openai/gpt-oss-120b', 0.33, 0.71),
  ('openrouter/openai/gpt-oss-20b', 'openai/gpt-oss-20b', 0.03, 0.13),
  ('openrouter/nvidia/nemotron-3.5-lightning:free', NULL, 0, 0),
  ('gemini/gemini-3.5-flash', NULL, 1.50, 9.00),
  ('gemini/gemini-3.5-flash-lite', NULL, 0.30, 2.50),
  ('cerebras/llama3.1-8b', 'meta-llama/llama-3.1-8b-instruct', 0.10, 0.10),
  ('cerebras/gpt-oss-120b', 'openai/gpt-oss-120b', 0.35, 0.75),
  ('openrouter/meta-llama/llama-3.1-8b-instruct', NULL, 0.05, 0.08),
  ('openrouter/meta-llama/llama-3.1-70b-instruct', NULL, 0.72, 0.72),
  ('openrouter/mistralai/mistral-small-24b-instruct-2501', NULL, 0.05, 0.08)
ON CONFLICT (id) DO NOTHING;
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT count(*) FROM public.llm_model_endpoints;                                         -- 11
-- SELECT has_table_privilege('authenticated', 'public.llm_model_endpoints', 'SELECT');    -- false

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (The gateway falls back to its built-in table; price changes made in the table are lost, so export it first.)
-- DROP TABLE IF EXISTS public.llm_model_endpoints;
