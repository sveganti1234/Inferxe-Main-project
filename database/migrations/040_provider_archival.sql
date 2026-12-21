-- 040: Safe archival support on public.gpu_providers.
--
-- Adds nullable `archived_at` and `archived_by` columns so approved providers or
-- providers with GPU listings, deployments, rental orders, or financial/billing
-- history can be safely archived (`status = 'inactive'`, `archived_at = now()`)
-- without deleting or corrupting any linked historical records.
--
-- Safe to re-run (idempotent). One transaction; lock_timeout 5s.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.gpu_providers
  ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS archived_by UUID;

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.gpu_providers'::regclass
      AND conname = 'gpu_providers_archived_by_fkey'
  ) THEN
    ALTER TABLE public.gpu_providers
      ADD CONSTRAINT gpu_providers_archived_by_fkey
      FOREIGN KEY (archived_by) REFERENCES public.admin_users(id) ON DELETE SET NULL;
  END IF;
END
$migration$;

CREATE INDEX IF NOT EXISTS idx_gpu_providers_archived_at
  ON public.gpu_providers (archived_at)
  WHERE archived_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_gpu_providers_archived_by_fk
  ON public.gpu_providers (archived_by);

COMMIT;
