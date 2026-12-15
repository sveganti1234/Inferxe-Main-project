-- Read-only health check for the reservation-expiry job scheduled by migration 035.
-- Run in a read-only session: psql ... -c 'SET default_transaction_read_only = on' -f reservation_expiry_health.sql
-- Every query should return no rows except query 1 (exactly one active job) and query 4 (recent runs, for reading).

-- 1. The job: exactly one row, active, schedule '* * * * *'.
SELECT jobid, jobname, schedule, command, active
FROM cron.job WHERE jobname = 'inferxe-wallet-expire-reservations';

-- 2. Problem: no successful run in the last 5 minutes (the job runs every minute).
SELECT 'no successful run in 5 minutes' AS problem
WHERE NOT EXISTS (
  SELECT 1 FROM cron.job_run_details d JOIN cron.job j USING (jobid)
  WHERE j.jobname = 'inferxe-wallet-expire-reservations'
    AND d.status = 'succeeded' AND d.start_time > now() - interval '5 minutes');

-- 3. Problem: failed runs in the last 24 hours.
SELECT d.runid, d.start_time, d.status, left(d.return_message, 200) AS return_message
FROM cron.job_run_details d JOIN cron.job j USING (jobid)
WHERE j.jobname = 'inferxe-wallet-expire-reservations'
  AND d.status <> 'succeeded' AND d.start_time > now() - interval '24 hours'
  AND d.status NOT IN ('running', 'starting')
ORDER BY d.start_time DESC;

-- 4. Last 5 runs (for reading).
SELECT d.runid, d.start_time, d.end_time, d.status, left(d.return_message, 80) AS return_message
FROM cron.job_run_details d JOIN cron.job j USING (jobid)
WHERE j.jobname = 'inferxe-wallet-expire-reservations'
ORDER BY d.start_time DESC LIMIT 5;

-- 5. Problem: holds still 'held' more than 5 minutes past expiry (the job is not keeping up or not running).
SELECT count(*) AS stale_holds, min(expires_at) AS oldest_expiry
FROM public.wallet_reservations
WHERE status = 'held' AND expires_at < now() - interval '5 minutes'
HAVING count(*) > 0;
