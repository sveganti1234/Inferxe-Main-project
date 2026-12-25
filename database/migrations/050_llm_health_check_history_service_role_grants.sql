-- 050: public.llm_health_check_history (021) - service_role keeps SELECT and INSERT only.
--
-- STATUS: NOT APPLIED. Proposed 2026-12-25 by Anjana's database work; needs 021_llm_health_check_history.sql.
-- 047 stays reserved for settlement.
--
-- Why: 021 grants SELECT, INSERT to service_role, but GRANT only adds privileges. Supabase's default privileges had
-- already given service_role everything on the new table, so it keeps TRUNCATE, REFERENCES, TRIGGER (and MAINTAIN on
-- PostgreSQL 17), plus UPDATE and DELETE on databases where those defaults are complete. inferxe_Development on
-- 2026-12-24/25 (read-only): service_role = SELECT, INSERT, TRUNCATE, REFERENCES, TRIGGER (acl arDxtm).
-- The only user of the table is backend/llm_health (SQLAlchemy LlmHealthCheckRecord): it inserts rows and reads them;
-- nothing updates, deletes or truncates them. The inference service connects as the postgres-family pooler role, which
-- owns the table, so this file does not change what the backend can do.
--
-- What it changes: service_role's privileges on this one table (REVOKE ALL, then GRANT SELECT, INSERT). PUBLIC, anon
-- and authenticated are revoked again (no-op where 021 already did it). RLS and 021's policy are untouched. No rows read
-- or changed. Safe to re-run. Fails, changing nothing, if 021 has not been applied.
--
-- Pre-check (read-only). Expected: tbl llm_health_check_history, svc_role true.
--   SELECT to_regclass('public.llm_health_check_history') AS tbl,
--          EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') AS svc_role,
--          (SELECT relacl FROM pg_class WHERE oid = to_regclass('public.llm_health_check_history')) AS acl_before;
-- Rollback (inferxe_Development's pre-050 privileges; add UPDATE, DELETE, MAINTAIN only if acl_before had them):
--   GRANT TRUNCATE, REFERENCES, TRIGGER ON TABLE public.llm_health_check_history TO service_role;

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $migration$
DECLARE r text;
BEGIN
  IF to_regclass('public.llm_health_check_history') IS NULL THEN
    RAISE EXCEPTION 'public.llm_health_check_history does not exist: apply 021_llm_health_check_history.sql first';
  END IF;
  REVOKE ALL ON TABLE public.llm_health_check_history FROM PUBLIC;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.llm_health_check_history FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT ON TABLE public.llm_health_check_history TO service_role;
  END IF;
END
$migration$;

COMMIT;
