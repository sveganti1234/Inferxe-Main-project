-- 023: inference telemetry detail, wallet idempotency and wallet ownership.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database).
-- Needs 019_inference_request_cost_precision (cost numeric(18,8)) and 022 (naming: new checks end in _valid, not
-- _not_nan, and new indexes do not match idx_*_fk, so 022's applied-marker keeps counting 19 and 23).
-- Additive only: new nullable columns, a partial unique index and a foreign key. No existing column, row, default or
-- constraint is changed or removed. Rows written before 023 keep NULL in the new columns.
--
-- A. inference_requests (written by backend/inference/supabase_telemetry.py; the code also works without these
--    columns and retries without them, so deploying the code first is safe):
--      requested_model   what the customer asked for ("auto", a canonical model or a pinned "<provider>/<model>");
--                        model_name stays the endpoint that actually answered.
--      request_group_id  one id for every provider attempt of one API call (failover attempts are linked).
--      attempt_no        1, 2, ... within the group; "succeeded after fallback" = status 'success' and attempt_no > 1.
--      route             the routing mode used ("cheapest" / "fastest").
--      input_cost, output_cost  the customer price split by token type; input_cost + output_cost = cost.
--      currency          currency of cost / input_cost / output_cost.
--      usd_inr_rate      the exchange rate used to convert provider USD prices (NULL when no conversion happened).
--    Each new numeric column is non-negative (rates positive) and refuses NaN, as 022 does for older columns.
-- B. wallet_transactions.idempotency_key: unique when present. Each wallet operation writes one transaction with the
--    key it also records in notification_outbox (already unique), so existing behaviour cannot conflict; this makes
--    the guarantee hold at the table that holds the money. Fails (and changes nothing) if duplicates already exist.
-- C. wallets.user_id -> profiles(user_id), ON DELETE RESTRICT like wallet_transactions. NOT VALID then VALIDATE:
--    fails (and changes nothing) if a wallet belongs to no profile.
-- D. Rollback (only if needed): DROP CONSTRAINT wallets_user_id_fkey; DROP INDEX
--    wallet_transactions_idempotency_key_unique, inference_requests_request_group_idx; DROP the 8 columns of A.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.inference_requests
  ADD COLUMN IF NOT EXISTS requested_model text,
  ADD COLUMN IF NOT EXISTS request_group_id uuid,
  ADD COLUMN IF NOT EXISTS attempt_no smallint,
  ADD COLUMN IF NOT EXISTS route text,
  ADD COLUMN IF NOT EXISTS input_cost numeric(18, 8),
  ADD COLUMN IF NOT EXISTS output_cost numeric(18, 8),
  ADD COLUMN IF NOT EXISTS currency character(3),
  ADD COLUMN IF NOT EXISTS usd_inr_rate numeric(12, 6);

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('inference_requests_requested_model_valid', 'requested_model IS NULL OR length(requested_model) BETWEEN 1 AND 200'),
    ('inference_requests_attempt_no_valid', 'attempt_no IS NULL OR attempt_no >= 1'),
    ('inference_requests_route_valid', 'route IS NULL OR length(route) BETWEEN 1 AND 32'),
    ('inference_requests_input_cost_valid', 'input_cost IS NULL OR (input_cost >= 0 AND input_cost <> ''NaN''::numeric)'),
    ('inference_requests_output_cost_valid', 'output_cost IS NULL OR (output_cost >= 0 AND output_cost <> ''NaN''::numeric)'),
    ('inference_requests_currency_valid', 'currency IS NULL OR currency ~ ''^[A-Z]{3}$'''),
    ('inference_requests_usd_inr_rate_valid', 'usd_inr_rate IS NULL OR (usd_inr_rate > 0 AND usd_inr_rate <> ''NaN''::numeric)')
  ) AS v(name, expr) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass AND conname = r.name) THEN
      EXECUTE format('ALTER TABLE public.inference_requests ADD CONSTRAINT %I CHECK (%s)', r.name, r.expr);
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallets'::regclass AND conname = 'wallets_user_id_fkey') THEN
    ALTER TABLE public.wallets ADD CONSTRAINT wallets_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES public.profiles (user_id) ON DELETE RESTRICT NOT VALID;
    ALTER TABLE public.wallets VALIDATE CONSTRAINT wallets_user_id_fkey;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS inference_requests_request_group_idx
  ON public.inference_requests (request_group_id) WHERE request_group_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS wallet_transactions_idempotency_key_unique
  ON public.wallet_transactions (idempotency_key) WHERE idempotency_key IS NOT NULL;

COMMIT;
