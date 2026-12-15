-- 022: covering indexes for foreign keys, and NaN guards on numeric columns.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database).
-- Needs 008_routing_decisions (routing_decisions), 018_payment_orders (payment_orders), 020_llm_model_endpoints.
-- No business rule is added: only NaN is refused; the existing >= 0 / > 0 checks are unchanged.
-- Rehearsed on a restored copy of inferxe_Development: 27/27 (re-run, NaN refusal, rollback).
--
-- Additive only: no column, row, default or existing constraint is changed or removed.
-- A. One btree index per foreign key that had none (23), so joins and ON DELETE checks on the
--    parent table do not scan the child table. IF NOT EXISTS makes a re-run a no-op.
-- B. PostgreSQL numeric accepts 'NaN', and NaN passes CHECK (x >= 0). One CHECK (x <> 'NaN') per
--    numeric column (19). NULL still passes. Added NOT VALID, then VALIDATE (fails, rolling back,
--    if any existing row holds NaN; dev has none). Skipped if the constraint already exists.
-- C. Run as one transaction; lock_timeout 5s so it waits briefly instead of queueing behind traffic.
-- D. Rollback (only if needed): DROP INDEX the idx_*_fk names and DROP CONSTRAINT the *_not_nan names.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS idx_api_keys_organization_id_fk ON public.api_keys (organization_id);
CREATE INDEX IF NOT EXISTS idx_audit_logs_organization_id_fk ON public.audit_logs (organization_id);
CREATE INDEX IF NOT EXISTS idx_deployments_listing_id_fk ON public.deployments (listing_id);
CREATE INDEX IF NOT EXISTS idx_deployments_organization_id_fk ON public.deployments (organization_id);
CREATE INDEX IF NOT EXISTS idx_gpu_listings_provider_id_fk ON public.gpu_listings (provider_id);
CREATE INDEX IF NOT EXISTS idx_inference_requests_deployment_id_fk ON public.inference_requests (deployment_id);
CREATE INDEX IF NOT EXISTS idx_inference_requests_api_key_id_fk ON public.inference_requests (api_key_id);
CREATE INDEX IF NOT EXISTS idx_inference_requests_organization_id_fk ON public.inference_requests (organization_id);
CREATE INDEX IF NOT EXISTS idx_notebook_sessions_deployment_id_fk ON public.notebook_sessions (deployment_id);
CREATE INDEX IF NOT EXISTS idx_order_reviews_user_id_fk ON public.order_reviews (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_deployment_id_fk ON public.orders (deployment_id);
CREATE INDEX IF NOT EXISTS idx_orders_organization_id_fk ON public.orders (organization_id);
CREATE INDEX IF NOT EXISTS idx_routing_decisions_organization_id_fk ON public.routing_decisions (organization_id);
CREATE INDEX IF NOT EXISTS idx_routing_decisions_api_key_id_fk ON public.routing_decisions (api_key_id);
CREATE INDEX IF NOT EXISTS idx_saved_gpu_listings_listing_id_fk ON public.saved_gpu_listings (listing_id);
CREATE INDEX IF NOT EXISTS idx_usage_records_deployment_id_fk ON public.usage_records (deployment_id);
CREATE INDEX IF NOT EXISTS idx_usage_records_order_id_fk ON public.usage_records (order_id);
CREATE INDEX IF NOT EXISTS idx_usage_records_organization_id_fk ON public.usage_records (organization_id);
CREATE INDEX IF NOT EXISTS idx_user_access_policies_organization_id_fk ON public.user_access_policies (organization_id);
CREATE INDEX IF NOT EXISTS idx_wallet_accounts_organization_id_fk ON public.wallet_accounts (organization_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_order_id_fk ON public.wallet_transactions (order_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_wallet_id_fk ON public.wallet_transactions (wallet_id);
CREATE INDEX IF NOT EXISTS idx_wallet_transactions_parent_transaction_id_fk ON public.wallet_transactions (parent_transaction_id);

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('deployments', 'hourly_rate'),
    ('gpu_deployments', 'hourly_rate'),
    ('gpu_inventory', 'price'),
    ('gpu_listings', 'hourly_price'),
    ('inference_requests', 'cost'),
    ('llm_model_endpoints', 'commission_pct'),
    ('llm_model_endpoints', 'input_usd_per_1m'),
    ('llm_model_endpoints', 'output_usd_per_1m'),
    ('orders', 'total_cost'),
    ('payment_orders', 'amount'),
    ('usage_records', 'amount'),
    ('usage_records', 'duration_seconds'),
    ('user_access_policies', 'monthly_spend_limit'),
    ('wallet_accounts', 'balance'),
    ('wallet_transactions', 'amount'),
    ('wallet_transactions', 'balance_after'),
    ('wallet_transactions', 'refunded_amount'),
    ('wallets', 'balance'),
    ('workspace_settings', 'monthly_budget')
  ) AS v(tbl, col) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = format('public.%I', r.tbl)::regclass
                   AND conname = r.tbl || '_' || r.col || '_not_nan') THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%I <> ''NaN''::numeric) NOT VALID',
                     r.tbl, r.tbl || '_' || r.col || '_not_nan', r.col);
      EXECUTE format('ALTER TABLE public.%I VALIDATE CONSTRAINT %I', r.tbl, r.tbl || '_' || r.col || '_not_nan');
    END IF;
  END LOOP;
END $$;

COMMIT;
