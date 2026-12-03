-- 014: public.gpu_health_history: remove duplicate indexes, keep/add the created_at index, add the status CHECK,
--      narrow service_role to SELECT/INSERT
--
-- STATUS: PROPOSED, NOT APPLIED. Needs approval from the database owner and the GPU Health owner.
-- Safe to re-run (idempotent). No data is changed; the table had 0 rows on 2026-11-30.
--
-- Why: production's table was created by SQLAlchemy create_all (backend/gpu_health/service.py _get_db), not by 010,
-- so 010's CREATE TABLE was skipped while its two indexes and policy were added next to the ORM's own. Result: 8
-- indexes where 4 are needed, no CHECK on health_status, and service_role holding all 7 table privileges.
-- Column types stay as the ORM made them (varchar/json): the ORM model matches them and every query works.
--
-- Index decisions (production, 2026-11-30, read-only):
--   keep gpu_health_history_pkey                  (id)
--   keep idx_gpu_health_history_gpu_created       (gpu_id, created_at DESC)  history for one GPU, newest first
--   keep idx_gpu_health_history_status            (health_status)            status filter
--   keep ix_gpu_health_history_created_at         (created_at)               fleet history, newest first (4 scans);
--                                                                              created here when missing (a database
--                                                                              built from 010 lacks it)
--   drop idx_gpu_health_created                   (gpu_id, created_at)       same columns as idx_gpu_health_history_gpu_created
--   drop ix_gpu_health_history_gpu_id             (gpu_id)                   prefix of idx_gpu_health_history_gpu_created
--   drop idx_gpu_health_status                    (health_status)            identical to idx_gpu_health_history_status
--   drop ix_gpu_health_history_health_status      (health_status)            identical to idx_gpu_health_history_status
-- The ORM model still declares the dropped indexes; create_all only creates indexes together with a new table, so
-- they do not come back on an existing table. (Model cleanup is proposed to the GPU Health owner separately.)
--
-- Privileges: the service only inserts and reads history (GpuHealthService.persist_health_report / get_health_history). Grant
-- DELETE again when a retention job is added.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT count(*) FROM public.gpu_health_history;                                        -- expect 0 (or few rows)
-- SELECT count(*) FROM public.gpu_health_history
--  WHERE health_status NOT IN ('healthy','warning','critical','unknown','unavailable');   -- must be 0
-- SELECT indexrelname, idx_scan FROM pg_stat_user_indexes WHERE relname = 'gpu_health_history';

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Only drop a duplicate while the index that replaces it exists.
DO $migration$
BEGIN
    IF to_regclass('public.idx_gpu_health_history_gpu_created') IS NOT NULL THEN
        DROP INDEX IF EXISTS public.idx_gpu_health_created;
        DROP INDEX IF EXISTS public.ix_gpu_health_history_gpu_id;
    END IF;
    IF to_regclass('public.idx_gpu_health_history_status') IS NOT NULL THEN
        DROP INDEX IF EXISTS public.idx_gpu_health_status;
        DROP INDEX IF EXISTS public.ix_gpu_health_history_health_status;
    END IF;
    -- Fleet history (GpuHealthService.get_health_history without gpu_id) orders by created_at.
    CREATE INDEX IF NOT EXISTS ix_gpu_health_history_created_at ON public.gpu_health_history (created_at);
    IF NOT EXISTS (SELECT 1 FROM pg_constraint
                   WHERE conrelid = 'public.gpu_health_history'::regclass
                     AND conname = 'gpu_health_history_health_status_check') THEN
        ALTER TABLE public.gpu_health_history
            ADD CONSTRAINT gpu_health_history_health_status_check
            CHECK (health_status IN ('healthy', 'warning', 'critical', 'unknown', 'unavailable'));
    END IF;
END
$migration$;

REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.gpu_health_history FROM service_role;
GRANT SELECT, INSERT ON TABLE public.gpu_health_history TO service_role;
REVOKE ALL ON TABLE public.gpu_health_history FROM PUBLIC, anon, authenticated;
ALTER TABLE public.gpu_health_history ENABLE ROW LEVEL SECURITY;

COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT indexrelname FROM pg_stat_user_indexes WHERE relname = 'gpu_health_history' ORDER BY 1;   -- expect the 4 kept
-- SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
--  WHERE table_schema = 'public' AND table_name = 'gpu_health_history' GROUP BY grantee;       -- service_role INSERT,SELECT
-- SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conname = 'gpu_health_history_health_status_check';

-- ── D. Rollback (restores the 2026-11-30 production state exactly; keeps ix_gpu_health_history_created_at) ──
-- BEGIN;
-- ALTER TABLE public.gpu_health_history DROP CONSTRAINT IF EXISTS gpu_health_history_health_status_check;
-- GRANT UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON TABLE public.gpu_health_history TO service_role;
-- CREATE INDEX IF NOT EXISTS idx_gpu_health_created ON public.gpu_health_history (gpu_id, created_at);
-- CREATE INDEX IF NOT EXISTS ix_gpu_health_history_gpu_id ON public.gpu_health_history (gpu_id);
-- CREATE INDEX IF NOT EXISTS idx_gpu_health_status ON public.gpu_health_history (health_status);
-- CREATE INDEX IF NOT EXISTS ix_gpu_health_history_health_status ON public.gpu_health_history (health_status);
-- COMMIT;
