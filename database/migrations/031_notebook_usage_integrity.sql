-- 031: notebook usage integrity: one usage row per notebook run, and a finished notebook session cannot stop before it
-- started. Notebook GPU charging stays disabled (usage_charge still refuses notebook usage with IXU04; unchanged).
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database). Authorized 2026-12-12 for writing, local tests and a
-- rehearsal on a restored copy only; applying it to any live database needs a separate approval.
-- Needs 027 (usage_records.started_at, notebook_session_id). Naming: the check ends in _valid and the index is not
-- idx_*_fk, so 022's marker is unaffected. Additive: one check and one index; no column, row or function changes.
--
-- A. usage_records_notebook_run_key: unique (notebook_session_id, started_at) WHERE both are set. The same notebook
--    run cannot be recorded twice, whether or not the row also carries a deployment_id (027's usage_records_gpu_run_key
--    covers only rows with a deployment). Fails, and changes nothing, if duplicates already exist.
-- B. notebook_sessions_run_window_valid: a session whose status is 'stopped' or 'terminated' and has both times must
--    have stopped_at >= started_at. Only finished sessions are checked, on purpose: the customer notebook route in
--    backend/api/supabaseApi.js sets started_at on a restart without clearing the previous stopped_at, so a running
--    session may legitimately carry an older stopped_at until it stops again. Fails, and changes nothing, if a
--    finished session already violates it.
-- C. Rollback (only if needed): DROP INDEX public.usage_records_notebook_run_key; ALTER TABLE public.notebook_sessions
--    DROP CONSTRAINT notebook_sessions_run_window_valid.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM (SELECT 1 FROM public.usage_records WHERE notebook_session_id IS NOT NULL AND started_at IS NOT NULL
                               GROUP BY notebook_session_id, started_at HAVING count(*) > 1) d;
  IF n > 0 THEN
    RAISE EXCEPTION '031: % notebook run(s) already recorded more than once in usage_records; resolve them first', n;
  END IF;
  SELECT count(*) INTO n FROM public.notebook_sessions
   WHERE status IN ('stopped', 'terminated') AND started_at IS NOT NULL AND stopped_at IS NOT NULL AND stopped_at < started_at;
  IF n > 0 THEN
    RAISE EXCEPTION '031: % finished notebook session(s) stopped before they started; resolve them first', n;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_sessions'::regclass
                 AND conname = 'notebook_sessions_run_window_valid') THEN
    ALTER TABLE public.notebook_sessions ADD CONSTRAINT notebook_sessions_run_window_valid CHECK (
      status NOT IN ('stopped', 'terminated') OR started_at IS NULL OR stopped_at IS NULL OR stopped_at >= started_at) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.notebook_sessions VALIDATE CONSTRAINT notebook_sessions_run_window_valid;

CREATE UNIQUE INDEX IF NOT EXISTS usage_records_notebook_run_key
  ON public.usage_records (notebook_session_id, started_at) WHERE notebook_session_id IS NOT NULL AND started_at IS NOT NULL;

COMMIT;
