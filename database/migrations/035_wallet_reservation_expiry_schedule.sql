-- 035: reservation expiry automation: pg_cron runs public.wallet_expire_reservations(500) every minute.
--
-- Approver: Anjana (database), 2026-12-12, under the final completion task. Needs 025 (wallet_expire_reservations).
-- Why: a hold past its expires_at keeps status 'held' until something expires it. 032 already ignores expired holds
--   when protecting a balance, but wallet_available_balance() and wallet_reserve() count every 'held' row, so without
--   this job an abandoned hold would keep reducing the customer's available balance.
-- A. If pg_cron is not available on the server (vanilla PostgreSQL), this migration only raises a NOTICE: there is
--    nothing to schedule. On Supabase it creates the extension (schema pg_catalog, jobs in schema cron) if missing.
-- B. One job named 'inferxe-wallet-expire-reservations', schedule '* * * * *' (holds live 900 s by default, so a hold
--    is expired at most a minute late). cron.schedule() with an existing name replaces that job, so re-running never
--    creates a duplicate. The job runs as the migration's role (the database owner), which may execute the function.
-- C. Failures are recorded by pg_cron in cron.job_run_details (status 'failed', return_message);
--    database/scripts/reservation_expiry_health.sql reports failed and missing runs.
-- D. Rollback (only if needed): SELECT cron.unschedule('inferxe-wallet-expire-reservations'); and, only if no other
--    job uses it, DROP EXTENSION pg_cron; (expired holds then stay 'held' until expired by other means).
--
-- One transaction. Safe to re-run.
BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
    RAISE NOTICE '035: pg_cron is not available on this server; reservation expiry is not scheduled';
    RETURN;
  END IF;
  IF to_regprocedure('public.wallet_expire_reservations(integer)') IS NULL THEN
    RAISE EXCEPTION '035 needs 025 (public.wallet_expire_reservations)' USING ERRCODE = '42883';
  END IF;
  CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
  PERFORM cron.schedule('inferxe-wallet-expire-reservations', '* * * * *',
                        'SELECT public.wallet_expire_reservations(500)');
END
$$;

COMMIT;
