-- 021: account-scoped LLM model wishlist.
-- Safe to re-run. Customer access is through the authenticated backend using the service-role client.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.saved_llm_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
  model_id text NOT NULL CHECK (length(model_id) BETWEEN 1 AND 300),
  model_name text NOT NULL CHECK (length(model_name) BETWEEN 1 AND 200),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 120),
  playground_model_id text CHECK (playground_model_id IS NULL OR length(playground_model_id) BETWEEN 1 AND 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, model_id)
);

ALTER TABLE public.saved_llm_models ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.saved_llm_models FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.saved_llm_models TO service_role;

COMMIT;
