-- 042: Provider operational status (P1) and provider ownership.
--
-- Depends on 039 (onboarding columns) and 040 (archival columns). NOT APPLIED ANYWHERE: it needs approval and,
-- before release, Diya's route change (see docs/handoff/DIYA_PROVIDER_STATUS_CHANGE_REQUEST.md).
--
-- What it does:
--   1. gpu_providers.operational_status (active, inactive, pending, maintenance, suspended), default 'pending'.
--      It is the authoritative operational state. Approval stays onboarding_status = 'approved' (039).
--   2. The legacy gpu_providers.status column is kept as a one-way mirror of operational_status:
--        - its CHECK gains 'suspended' and its default becomes 'pending';
--        - a BEFORE trigger copies operational_status into status;
--        - a write that sets status alone, or sets both to different values, fails with SQLSTATE IXP01;
--        - an INSERT that leaves status at its default ('pending') takes operational_status.
--      CHECK gpu_providers_status_mirrors_operational backs this up when triggers are disabled.
--   3. gpu_providers.owner_user_id (text, Cognito subject, the profiles.user_id key) with an ON DELETE RESTRICT FK.
--      Customers authenticate with Cognito, so the owner is profiles.user_id, not auth.users.
--   4. Backfill: operational_status := status for every existing row, once, without touching updated_at.
--
-- Idempotency: every column, constraint and default change is guarded by a catalog check; the backfill runs only
-- while the mirror CHECK is missing; functions and triggers use CREATE OR REPLACE; indexes use IF NOT EXISTS.
-- Re-running the file on an applied database changes nothing. One transaction; lock_timeout 5s; a failure rolls the
-- whole file back.
--
-- Locks: ALTER TABLE takes ACCESS EXCLUSIVE on gpu_providers for the duration (a small table); the FK validation
-- scans gpu_providers and profiles.
--
-- Compatibility: writers that set status alone break (IXP01). Known writer: Diya's adminProvidersApi.js archive
-- route (status 'inactive'). Its create route (status 'pending') still works. Ship her change with this file.
--
-- Rollback (only while no row is 'suspended' and no owner links must be kept; export owner_user_id first):
--   DROP TRIGGER IF EXISTS gpu_providers_sync_legacy_status ON public.gpu_providers;
--   DROP FUNCTION IF EXISTS public.gpu_providers_sync_legacy_status();
--   DROP INDEX IF EXISTS public.gpu_providers_owner_user_id_idx;
--   DROP INDEX IF EXISTS public.idx_gpu_providers_operational_status;
--   ALTER TABLE public.gpu_providers DROP CONSTRAINT IF EXISTS gpu_providers_owner_user_id_fkey;
--   ALTER TABLE public.gpu_providers DROP CONSTRAINT IF EXISTS gpu_providers_status_mirrors_operational;
--   ALTER TABLE public.gpu_providers DROP CONSTRAINT IF EXISTS gpu_providers_operational_status_check;
--   ALTER TABLE public.gpu_providers DROP COLUMN IF EXISTS owner_user_id;
--   ALTER TABLE public.gpu_providers DROP COLUMN IF EXISTS operational_status;
--   ALTER TABLE public.gpu_providers ALTER COLUMN status SET DEFAULT 'active';
--   ALTER TABLE public.gpu_providers DROP CONSTRAINT IF EXISTS gpu_providers_status_check;
--   ALTER TABLE public.gpu_providers ADD CONSTRAINT gpu_providers_status_check CHECK (status IN ('active', 'inactive', 'pending', 'maintenance'));

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $p1$
BEGIN
  IF to_regclass('public.gpu_providers') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                    AND table_name = 'gpu_providers' AND column_name = 'onboarding_status')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                    AND table_name = 'gpu_providers' AND column_name = 'archived_at') THEN
    RAISE EXCEPTION '042 needs 039_provider_onboarding.sql and 040_provider_archival.sql first';
  END IF;

  -- 1. Legacy CHECK gains 'suspended' (replaced only while it lacks it).
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_providers'::regclass
                 AND conname = 'gpu_providers_status_check' AND pg_get_constraintdef(oid) LIKE '%suspended%') THEN
    ALTER TABLE public.gpu_providers DROP CONSTRAINT IF EXISTS gpu_providers_status_check;
    ALTER TABLE public.gpu_providers ADD CONSTRAINT gpu_providers_status_check
      CHECK (status IN ('active', 'inactive', 'pending', 'maintenance', 'suspended'));
  END IF;

  -- 2. Legacy default becomes 'pending' (only when different).
  IF (SELECT pg_get_expr(d.adbin, d.adrelid) FROM pg_attrdef d
        JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
       WHERE d.adrelid = 'public.gpu_providers'::regclass AND a.attname = 'status') IS DISTINCT FROM '''pending''::text' THEN
    ALTER TABLE public.gpu_providers ALTER COLUMN status SET DEFAULT 'pending';
  END IF;

  -- 3. operational_status, its CHECK, and the backfill + mirror CHECK as one guarded unit.
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'gpu_providers' AND column_name = 'operational_status') THEN
    ALTER TABLE public.gpu_providers ADD COLUMN operational_status text NOT NULL DEFAULT 'pending';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_providers'::regclass
                 AND conname = 'gpu_providers_operational_status_check') THEN
    ALTER TABLE public.gpu_providers ADD CONSTRAINT gpu_providers_operational_status_check
      CHECK (operational_status IN ('active', 'inactive', 'pending', 'maintenance', 'suspended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_providers'::regclass
                 AND conname = 'gpu_providers_status_mirrors_operational') THEN
    -- The backfill must not look like an edit: keep updated_at as it is.
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.gpu_providers'::regclass AND tgname = 'set_updated_at') THEN
      ALTER TABLE public.gpu_providers DISABLE TRIGGER set_updated_at;
    END IF;
    UPDATE public.gpu_providers SET operational_status = status WHERE operational_status IS DISTINCT FROM status;
    IF EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.gpu_providers'::regclass AND tgname = 'set_updated_at') THEN
      ALTER TABLE public.gpu_providers ENABLE TRIGGER set_updated_at;
    END IF;
    ALTER TABLE public.gpu_providers ADD CONSTRAINT gpu_providers_status_mirrors_operational
      CHECK (status = operational_status);
  END IF;

  -- 4. Ownership (Cognito subject; RESTRICT so a profile with a provider cannot be deleted silently).
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'gpu_providers' AND column_name = 'owner_user_id') THEN
    ALTER TABLE public.gpu_providers ADD COLUMN owner_user_id text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_providers'::regclass
                 AND conname = 'gpu_providers_owner_user_id_fkey') THEN
    ALTER TABLE public.gpu_providers ADD CONSTRAINT gpu_providers_owner_user_id_fkey
      FOREIGN KEY (owner_user_id) REFERENCES public.profiles (user_id) ON DELETE RESTRICT;
  END IF;
END
$p1$;

CREATE INDEX IF NOT EXISTS gpu_providers_owner_user_id_idx ON public.gpu_providers (owner_user_id);
CREATE INDEX IF NOT EXISTS idx_gpu_providers_operational_status ON public.gpu_providers (operational_status);

-- ── 5. One-way sync: operational_status -> status. Legacy-only or conflicting writes fail with IXP01.
CREATE OR REPLACE FUNCTION public.gpu_providers_sync_legacy_status() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM NEW.operational_status THEN
      IF NEW.status = 'pending' THEN          -- legacy column omitted (its default) or left 'pending'
        NEW.status := NEW.operational_status;
      ELSE
        RAISE EXCEPTION USING ERRCODE = 'IXP01', MESSAGE = format(
          'gpu_providers.status is derived from operational_status; set operational_status instead (status=%s, operational_status=%s)',
          NEW.status, NEW.operational_status);
      END IF;
    END IF;
  ELSIF NEW.operational_status IS DISTINCT FROM OLD.operational_status THEN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IS DISTINCT FROM NEW.operational_status THEN
      RAISE EXCEPTION USING ERRCODE = 'IXP01', MESSAGE = format(
        'conflicting status (%s) and operational_status (%s) in one update', NEW.status, NEW.operational_status);
    END IF;
    NEW.status := NEW.operational_status;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION USING ERRCODE = 'IXP01',
      MESSAGE = 'gpu_providers.status is read-only; update operational_status instead';
  END IF;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION public.gpu_providers_sync_legacy_status() FROM PUBLIC;
DO $grants$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION public.gpu_providers_sync_legacy_status() FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION public.gpu_providers_sync_legacy_status() FROM authenticated;
  END IF;
END
$grants$;

CREATE OR REPLACE TRIGGER gpu_providers_sync_legacy_status
  BEFORE INSERT OR UPDATE OF status, operational_status ON public.gpu_providers
  FOR EACH ROW EXECUTE FUNCTION public.gpu_providers_sync_legacy_status();

COMMIT;
