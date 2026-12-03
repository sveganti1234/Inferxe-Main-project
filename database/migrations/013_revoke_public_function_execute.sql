-- 013_revoke_public_function_execute.sql
-- STATUS: PROPOSED — NOT APPLIED. Needs explicit approval before running on the shared Supabase project.
--
-- Why (read-only production check, 2026-11-27):
--   * public.admin_set_customer_plan(...)  ACL: anon=X, authenticated=X (005 revoked these, but production still has them)
--   * public.bump_admin_session_version()  ACL: anon=X, authenticated=X (trigger function)
--   * public.set_updated_at()              ACL: PUBLIC=X, anon=X, authenticated=X (trigger function)
--   * Default privileges FOR ROLE postgres IN SCHEMA public grant EXECUTE on every NEW function, and USAGE/SELECT/UPDATE
--     on every NEW sequence, to anon and authenticated.
-- Exploitability today is low: the three functions are SECURITY INVOKER and anon/authenticated hold no table grants,
-- so a PostgREST /rpc call runs without table access. This removes the exposure in depth and stops new functions
-- from inheriting it. service_role (the backend) and postgres keep EXECUTE, so nothing in the application changes.
-- Trigger functions keep firing: EXECUTE is checked when a trigger is created, not each time it fires.
--
-- Safe to re-run. Runs in one transaction.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- A. Read-only pre-check (expected before: anon/authenticated true for the first three)
-- SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_x
-- FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' ORDER BY 1;

-- B. Existing functions
REVOKE EXECUTE ON FUNCTION public.admin_set_customer_plan(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.bump_admin_session_version() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.set_updated_at() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_set_customer_plan(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.bump_admin_session_version() TO service_role;
GRANT EXECUTE ON FUNCTION public.set_updated_at() TO service_role;

-- C. Future objects created by postgres in public (per-schema default privileges)
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE USAGE, SELECT, UPDATE ON SEQUENCES FROM anon, authenticated;
-- Global (no IN SCHEMA): stops PostgreSQL's built-in "PUBLIC may execute new functions" for functions postgres creates.
-- A function meant for an API role must then be granted explicitly, which is the rule since 011.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;

COMMIT;

-- D. Verify (expected after: anon_x = false, auth_x = false, service_x = true for every row)
-- SELECT p.proname, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x,
--        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x,
--        has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_x
-- FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prokind = 'f' ORDER BY 1;
-- SELECT defaclobjtype, defaclacl FROM pg_default_acl WHERE defaclrole = 'postgres'::regrole AND defaclnamespace = 'public'::regnamespace;
--
-- SELECT coalesce(defaclnamespace::regnamespace::text, '(global)'), defaclobjtype, defaclacl FROM pg_default_acl
--   WHERE defaclrole = 'postgres'::regrole;   -- expect a (global) 'f' row without "=X" (PUBLIC)
-- Not changed on purpose: the storage schema defaults (Supabase Storage relies on them) and functions created by
-- other roles (supabase_admin, extensions). Keep the rule: every CREATE FUNCTION is followed by
-- REVOKE EXECUTE ... FROM PUBLIC, anon, authenticated, then GRANT to the role that needs it.
--
-- E. Rollback (restores the exact grants found in production on 2026-11-27)
-- BEGIN;
-- GRANT EXECUTE ON FUNCTION public.admin_set_customer_plan(TEXT, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, TEXT, TEXT) TO anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.bump_admin_session_version() TO anon, authenticated;
-- GRANT EXECUTE ON FUNCTION public.set_updated_at() TO PUBLIC, anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO anon, authenticated;
-- ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;
-- COMMIT;
