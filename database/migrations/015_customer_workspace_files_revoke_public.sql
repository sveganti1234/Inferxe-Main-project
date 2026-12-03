-- 015: public.customer_workspace_files: no privileges for the browser roles (anon, authenticated)
--
-- STATUS: PROPOSED, NOT APPLIED. No-op on production (checked read-only 2026-11-30: only postgres and service_role
-- hold privileges there). Needed for new environments: 009_customer_workspace_files.sql creates the table without
-- a REVOKE, so on Supabase the default privileges grant anon and authenticated ALL on it. RLS (no policy for those
-- roles) still blocks them, but every other backend table also has no grants (011, 000), so this keeps them
-- consistent. Found by rebuilding a fresh database from the migrations and comparing it with production.
--
-- Safe to re-run. Changes privileges only; no data.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT grantee, string_agg(privilege_type, ',' ORDER BY privilege_type) FROM information_schema.role_table_grants
--  WHERE table_schema = 'public' AND table_name = 'customer_workspace_files' GROUP BY grantee;

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
REVOKE ALL ON TABLE public.customer_workspace_files FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.customer_workspace_files TO service_role;
ALTER TABLE public.customer_workspace_files ENABLE ROW LEVEL SECURITY;
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT has_table_privilege('anon', 'public.customer_workspace_files', 'SELECT'),
--        has_table_privilege('authenticated', 'public.customer_workspace_files', 'SELECT');   -- both false

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (Only to restore Supabase's default grants in a new environment; production never had them.)
-- GRANT ALL ON TABLE public.customer_workspace_files TO anon, authenticated;
