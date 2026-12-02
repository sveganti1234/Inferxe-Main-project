-- 017: shared rate-limit counters for the Render gateway (backend/scripts/rateLimit.mjs)
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana. Needed only before Render runs more than one gateway instance
-- (RATE_LIMIT_STORE=supabase); until then the gateway keeps its in-process counters and this table stays unused.
--
-- What it adds:
--   * public.rate_limit_counters: one row per limiter key (a rule name plus an IP address or a SHA-256 prefix of the
--     credential; never a raw token). Fixed windows: hit_count and reset_at.
--   * public.rate_limit_hit(p_keys text[], p_window_ms integer[]): counts one hit on each key atomically
--     (INSERT .. ON CONFLICT DO UPDATE: concurrent hits on one key serialize on its row) and returns the counts and
--     window ends in input order. A key whose window has ended restarts at 1. About 1 in 500 calls also deletes rows
--     whose window ended over an hour ago, so the table holds only live windows.
--   * RLS on, no policies, no grants for the browser roles; EXECUTE for service_role only.
--
-- Safe to re-run. New objects only; nothing existing is changed.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT to_regclass('public.rate_limit_counters'), to_regprocedure('public.rate_limit_hit(text[],integer[])');  -- NULL, NULL

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.rate_limit_counters (
  key text PRIMARY KEY CHECK (length(key) BETWEEN 1 AND 200),
  hit_count integer NOT NULL CHECK (hit_count >= 0),
  reset_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_reset_at ON public.rate_limit_counters (reset_at);
ALTER TABLE public.rate_limit_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.rate_limit_counters FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.rate_limit_counters TO service_role;

CREATE OR REPLACE FUNCTION public.rate_limit_hit(p_keys text[], p_window_ms integer[])
RETURNS TABLE (key text, hit_count integer, reset_at timestamptz)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  i integer;
  n integer := coalesce(array_length(p_keys, 1), 0);
BEGIN
  IF n = 0 OR n > 10 OR n <> coalesce(array_length(p_window_ms, 1), 0) THEN
    RAISE EXCEPTION 'rate_limit_hit: 1 to 10 keys, one window per key' USING ERRCODE = '22023';
  END IF;
  FOR i IN 1..n LOOP
    IF p_window_ms[i] IS NULL OR p_window_ms[i] < 1000 OR p_window_ms[i] > 86400000 THEN
      RAISE EXCEPTION 'rate_limit_hit: window must be 1 s to 24 h' USING ERRCODE = '22023';
    END IF;
    RETURN QUERY
      INSERT INTO public.rate_limit_counters AS c (key, hit_count, reset_at)
      VALUES (p_keys[i], 1, clock_timestamp() + make_interval(secs => p_window_ms[i] / 1000.0))
      ON CONFLICT ON CONSTRAINT rate_limit_counters_pkey DO UPDATE
         SET hit_count = CASE WHEN c.reset_at <= clock_timestamp() THEN 1 ELSE c.hit_count + 1 END,
             reset_at  = CASE WHEN c.reset_at <= clock_timestamp() THEN EXCLUDED.reset_at ELSE c.reset_at END
      RETURNING c.key, c.hit_count, c.reset_at;
  END LOOP;
  IF random() < 0.002 THEN
    DELETE FROM public.rate_limit_counters c WHERE c.reset_at < clock_timestamp() - interval '1 hour';
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.rate_limit_hit(text[], integer[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rate_limit_hit(text[], integer[]) TO service_role;
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT has_function_privilege('service_role', 'public.rate_limit_hit(text[],integer[])', 'EXECUTE'),  -- true
--        has_function_privilege('anon', 'public.rate_limit_hit(text[],integer[])', 'EXECUTE');          -- false
-- SELECT * FROM public.rate_limit_hit(ARRAY['migration-check'], ARRAY[60000]);                           -- 1 row, hit_count 1
-- DELETE FROM public.rate_limit_counters WHERE key = 'migration-check';

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (Set RATE_LIMIT_STORE back to memory first; the gateway also falls back to in-process limits when the function is missing.)
-- DROP FUNCTION IF EXISTS public.rate_limit_hit(text[], integer[]);
-- DROP TABLE IF EXISTS public.rate_limit_counters;
