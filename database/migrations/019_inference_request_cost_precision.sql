-- 019: store inference_requests.cost to 8 decimal places (INR), backend/providers/llm_router.py price_usage
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database) and divyateja2219.
-- The gateway prices each request to 8 decimals (e.g. INR 0.00152 for 77 + 97 tokens), but cost was numeric(14,4):
-- PostgreSQL rounded that to 0.0015, and any request under INR 0.00005 to 0, so usage and billing totals were low.
-- Every existing value fits unchanged: scale 4 → 8, and both types allow 10 digits before the decimal point.
--
-- Rewrites the table under an ACCESS EXCLUSIVE lock (inserts wait); run it when traffic is low.
-- Safe to re-run.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT numeric_precision, numeric_scale FROM information_schema.columns
--  WHERE table_schema = 'public' AND table_name = 'inference_requests' AND column_name = 'cost';   -- 14, 4 before 019
-- SELECT count(*) FROM public.inference_requests;   -- size of the rewrite

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.inference_requests ALTER COLUMN cost TYPE numeric(18, 8);
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT numeric_precision, numeric_scale FROM information_schema.columns
--  WHERE table_schema = 'public' AND table_name = 'inference_requests' AND column_name = 'cost';   -- 18, 8

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (Rounds every cost recorded since 019 back to 4 decimals: sub-paisa amounts are lost.)
-- ALTER TABLE public.inference_requests ALTER COLUMN cost TYPE numeric(14, 4);
