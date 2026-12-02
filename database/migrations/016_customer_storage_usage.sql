-- 016: trusted storage usage per customer, and a per-object size cap on the customer buckets
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database) and Jyotirmayee (workspace storage owner).
--
-- Why: the workspace quota summed customer_workspace_files.size_bytes, which the register-file endpoint took from the
-- client, and objects uploaded through a signed upload URL but never registered were not counted at all. The backend
-- (backend/api/supabaseApi.js) now measures usage from storage.objects metadata (written by Supabase Storage, not the
-- client) through this function, and refuses signed uploads and registrations when it cannot (fail closed).
--
-- What it changes:
--   1. public.customer_storage_used_bytes(p_user_id text) -> bigint: the summed size of every object under
--      '<p_user_id>/' in the five customer buckets. SECURITY DEFINER (reads the storage schema) with an empty
--      search_path; EXECUTE for service_role only.
--   2. storage.buckets.file_size_limit = 500 MB on the five customer buckets where it is unset or larger. Signed upload
--      URLs cannot carry a size limit; the bucket limit is what Storage enforces on the upload itself. Skipped where
--      the storage schema does not exist (plain PostgreSQL test databases).
--
-- Safe to re-run. No table data is changed.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT id, file_size_limit FROM storage.buckets
--  WHERE id IN ('workspace-files','profile-avatars','notebook-files','inference-outputs','model-artifacts');
-- SELECT to_regprocedure('public.customer_storage_used_bytes(text)');                       -- NULL before 016

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.customer_storage_used_bytes(p_user_id text)
RETURNS bigint
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_user_id IS NULL OR p_user_id = '' OR position('/' IN p_user_id) > 0 THEN
    RAISE EXCEPTION 'invalid user id' USING ERRCODE = '22023';
  END IF;
  RETURN (
    SELECT COALESCE(SUM(GREATEST(COALESCE((o.metadata ->> 'size')::bigint, 0), 0)), 0)::bigint
      FROM storage.objects o
     WHERE o.bucket_id IN ('workspace-files', 'profile-avatars', 'notebook-files', 'inference-outputs', 'model-artifacts')
       AND starts_with(o.name, p_user_id || '/')
  );
END;
$$;

REVOKE ALL ON FUNCTION public.customer_storage_used_bytes(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_storage_used_bytes(text) TO service_role;

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    UPDATE storage.buckets
       SET file_size_limit = 524288000
     WHERE id IN ('workspace-files', 'profile-avatars', 'notebook-files', 'inference-outputs', 'model-artifacts')
       AND (file_size_limit IS NULL OR file_size_limit > 524288000);
  END IF;
END $$;
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT has_function_privilege('service_role', 'public.customer_storage_used_bytes(text)', 'EXECUTE'),   -- true
--        has_function_privilege('anon', 'public.customer_storage_used_bytes(text)', 'EXECUTE'),           -- false
--        has_function_privilege('authenticated', 'public.customer_storage_used_bytes(text)', 'EXECUTE');  -- false
-- SELECT id, file_size_limit FROM storage.buckets
--  WHERE id IN ('workspace-files','profile-avatars','notebook-files','inference-outputs','model-artifacts');  -- <= 524288000

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (Afterwards the backend refuses signed uploads and registrations with 503; /api/customer/storage/upload keeps working. Bucket limits stay as set: restore them from the pre-check.)
-- DROP FUNCTION IF EXISTS public.customer_storage_used_bytes(text);
