-- 021: store deployments.hourly_rate to 4 decimal places, backend/inference/gpu_deployment_service.py (row["hourly_rate"])
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database).
-- When a provider has no INR price (RunPod with INFERXE_USD_TO_INR_RATE unset), the deployment stores the raw USD price.
-- numeric(12,2) rounds sub-cent USD prices: 0.165 is stored as 0.17 (+3%), 0.004 as 0.00 (a free deployment).
-- Scale 4 matches the USD rounding in backend/providers/normalization.py (round(inr / rate, 4)) and usage_records.amount.
-- Every existing value fits unchanged: scale 2 -> 4, and both types allow 10 digits before the decimal point.
-- No view, function or index reads hourly_rate; deployments_hourly_rate_check (>= 0) is kept and re-checked.
--
-- Rewrites the table and rebuilds its 6 indexes under an ACCESS EXCLUSIVE lock (reads and writes wait); run it
-- when traffic is low. Safe to re-run.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT numeric_precision, numeric_scale FROM information_schema.columns
--  WHERE table_schema = 'public' AND table_name = 'deployments' AND column_name = 'hourly_rate';   -- 12, 2 before 021
-- SELECT count(*), max(hourly_rate) FROM public.deployments;   -- size of the rewrite; max must be < 10^10
-- SELECT pg_size_pretty(pg_total_relation_size('public.deployments'));

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.deployments ALTER COLUMN hourly_rate TYPE numeric(14, 4);
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT numeric_precision, numeric_scale, column_default, is_nullable FROM information_schema.columns
--  WHERE table_schema = 'public' AND table_name = 'deployments' AND column_name = 'hourly_rate';   -- 14, 4, 0, NO
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint
--  WHERE conrelid = 'public.deployments'::regclass AND conname = 'deployments_hourly_rate_check';   -- still >= 0
-- SELECT count(*), max(hourly_rate) FROM public.deployments;   -- same as section A

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (Rounds every rate recorded since 021 back to 2 decimals: 0.165 becomes 0.17 and anything under 0.005 becomes 0.
--  Restore backend/api/supabaseApi.js MAX_HOURLY_RATE to 9999999999.99 first. Rewrites the table again.
--  A rate above 9999999999.99 (possible after 021, e.g. 9999999999.9999) rounds to 10^10 and makes the rollback fail
--  with "numeric field overflow"; nothing changes. Find such rows first and fix them by hand:)
-- SELECT id, hourly_rate FROM public.deployments WHERE hourly_rate > 9999999999.99;   -- must return no rows
-- SELECT count(*) FROM public.deployments WHERE hourly_rate <> round(hourly_rate, 2);  -- rows the rollback rounds
-- ALTER TABLE public.deployments ALTER COLUMN hourly_rate TYPE numeric(12, 2);
