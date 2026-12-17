-- 039: Datacenter Provider Onboarding extension on public.gpu_providers.
--
-- Extends existing public.gpu_providers with onboarding metadata, workflow status,
-- review/audit columns, constraints, indexes, and strict RLS/service-role-only grants.
--
-- Design guarantees:
--   - Reuses public.gpu_providers and preserves all existing columns (id, name, slug,
--     region, status, integration_metadata, created_at, updated_at) and FKs
--     (gpu_listings.provider_id -> gpu_providers.id).
--   - Keeps operational `status` ('active', 'inactive', 'pending', 'maintenance')
--     strictly orthogonal to `onboarding_status` ('draft', 'submitted', 'under_review',
--     'approved', 'rejected').
--   - Existing providers are NEVER treated as newly submitted applications: when first
--     applied, pre-existing `active` providers get onboarding_status = 'approved' and
--     non-active providers get 'draft' (with submitted_at = NULL).
--   - Approving onboarding NEVER automatically sets operational `status` to 'active'.
--   - RLS is enabled and all privileges are revoked from PUBLIC, anon, and authenticated.
--     All privileged operations execute via the authenticated Node.js backend using
--     service_role after verifying a Super Admin session against admin_users/admin_sessions.
--
-- Safe to re-run (idempotent). One transaction; lock_timeout 5s.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE
  onboarding_col_existed boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'gpu_providers'
      AND column_name = 'onboarding_status'
  ) INTO onboarding_col_existed;

  -- 1. Additive onboarding columns (preserving all existing columns and data)
  ALTER TABLE public.gpu_providers
    ADD COLUMN IF NOT EXISTS company_name TEXT,
    ADD COLUMN IF NOT EXISTS contact_name TEXT,
    ADD COLUMN IF NOT EXISTS business_email TEXT,
    ADD COLUMN IF NOT EXISTS operating_regions JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS integration_mechanism TEXT,
    ADD COLUMN IF NOT EXISTS onboarding_status TEXT NOT NULL DEFAULT 'draft',
    ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS reviewed_by UUID,
    ADD COLUMN IF NOT EXISTS rejection_reason TEXT;

  -- 2. One-time safe backfill for pre-existing provider rows (never marks them as 'submitted')
  IF NOT onboarding_col_existed THEN
    UPDATE public.gpu_providers
    SET
      company_name = COALESCE(NULLIF(btrim(company_name), ''), name),
      operating_regions = CASE
        WHEN operating_regions = '[]'::jsonb AND region IS NOT NULL AND btrim(region) <> ''
          THEN jsonb_build_array(btrim(region))
        ELSE operating_regions
      END,
      onboarding_status = CASE
        WHEN status = 'active' THEN 'approved'
        ELSE 'draft'
      END;
  END IF;

  -- 3. Constraints (idempotent)
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.gpu_providers'::regclass
      AND conname = 'gpu_providers_onboarding_status_check'
  ) THEN
    ALTER TABLE public.gpu_providers
      ADD CONSTRAINT gpu_providers_onboarding_status_check
      CHECK (onboarding_status IN ('draft', 'submitted', 'under_review', 'approved', 'rejected'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.gpu_providers'::regclass
      AND conname = 'gpu_providers_operating_regions_is_array'
  ) THEN
    ALTER TABLE public.gpu_providers
      ADD CONSTRAINT gpu_providers_operating_regions_is_array
      CHECK (jsonb_typeof(operating_regions) = 'array');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.gpu_providers'::regclass
      AND conname = 'gpu_providers_reviewed_by_fkey'
  ) THEN
    ALTER TABLE public.gpu_providers
      ADD CONSTRAINT gpu_providers_reviewed_by_fkey
      FOREIGN KEY (reviewed_by) REFERENCES public.admin_users(id) ON DELETE SET NULL;
  END IF;
END
$migration$;

-- 4. Indexes for onboarding queries and foreign key lookups
CREATE INDEX IF NOT EXISTS idx_gpu_providers_onboarding_status
  ON public.gpu_providers (onboarding_status);

CREATE INDEX IF NOT EXISTS idx_gpu_providers_submitted_at
  ON public.gpu_providers (submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_gpu_providers_business_email
  ON public.gpu_providers (lower(business_email))
  WHERE business_email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_gpu_providers_reviewed_by_fk
  ON public.gpu_providers (reviewed_by);

-- 5. Row Level Security & Least-Privilege Grants
--    Customers use Cognito and have no Supabase auth.uid(); browser roles (PUBLIC/anon/authenticated)
--    are strictly denied. Only backend service_role (after Super Admin session verification) may access.
ALTER TABLE public.gpu_providers ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.gpu_providers FROM PUBLIC;

DO $rls$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE public.gpu_providers FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE public.gpu_providers FROM authenticated;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT ALL ON TABLE public.gpu_providers TO service_role;

    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'gpu_providers'
        AND policyname = 'Service role access on gpu_providers'
    ) THEN
      CREATE POLICY "Service role access on gpu_providers"
        ON public.gpu_providers
        FOR ALL
        TO service_role
        USING (true)
        WITH CHECK (true);
    END IF;
  END IF;
END
$rls$;

COMMIT;
