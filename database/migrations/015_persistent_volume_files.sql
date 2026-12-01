-- Migration 015: Persistent Volume Sync file metadata (P1)
-- Requires migration 013_persistent_storage_volumes.sql (public.storage_volumes).
-- Numbering: 014 is reserved for the 013 renumbering decision (see docs/PERSISTENT_VOLUME_SYNC.md).
--
-- One row per uploaded object version in the private Supabase Storage bucket (default 'persistent-volumes').
--   pending   : quota reserved, signed upload URL issued, not yet visible; expires_at = commit deadline
--   committed : the visible file at `path` (at most one per volume+path)
--   garbage   : object to delete (replaced, aborted or expired)
-- Object keys are always '<user_id>/<volume_id>/<id>' (CHECK below): customer paths never become storage keys.
--
-- Signed upload URLs stay valid after a row stops being pending (Supabase upload tokens are reusable until they
-- expire; upsert is off, so they can only write while no object exists at the key). Therefore:
--   * url_expires_at = reservation time + URL validity + grace, set once and never changed;
--   * a row (and its object) may only be reaped once url_expires_at has passed (database clock);
--   * a volume cannot finish deleting while any of its rows has a live upload URL.
--
-- Quota (enforced atomically in storage_volume_reserve_upload, under one global advisory lock):
--   aggregate  : sum(charged_bytes) over ALL rows + p_max_object_bytes <= p_budget_bytes.
--                charged_bytes is p_max_object_bytes while unverified (a signed URL can store up to the bucket
--                file-size limit, whatever size was declared) and becomes the verified size on commit. Garbage
--                stays charged until reaped, so a replaced file counts until its object is physically deleted.
--   per volume : committed + unexpired pending declared sizes <= capacity_gb * 10^9; a committed file at the
--                same path is subtracted (the customer replaces, they do not need double capacity).
--   per user   : at most p_max_pending never-committed uploads whose URL is still valid (pending, aborted or
--                expired), so one customer holds at most p_max_pending * p_max_object_bytes of unverified charge.
-- Units: bytes; 1 GB = 10^9 bytes everywhere in Persistent Volume Sync.

BEGIN;

CREATE TABLE IF NOT EXISTS public.storage_volume_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    volume_id UUID NOT NULL REFERENCES public.storage_volumes(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    object_key TEXT NOT NULL,
    size_bytes BIGINT NOT NULL,
    charged_bytes BIGINT NOT NULL,
    sha256 CHAR(64),
    content_type VARCHAR(255) NOT NULL DEFAULT 'application/octet-stream',
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    expires_at TIMESTAMPTZ,
    url_expires_at TIMESTAMPTZ NOT NULL,
    committed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT storage_volume_files_status_check CHECK (status IN ('pending', 'committed', 'garbage')),
    CONSTRAINT storage_volume_files_size_check CHECK (size_bytes >= 0),
    CONSTRAINT storage_volume_files_charge_check CHECK (charged_bytes >= size_bytes),
    CONSTRAINT storage_volume_files_sha256_check CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
    CONSTRAINT storage_volume_files_pending_expiry CHECK (status <> 'pending' OR expires_at IS NOT NULL),
    CONSTRAINT storage_volume_files_url_expiry CHECK (expires_at IS NULL OR url_expires_at >= expires_at),
    CONSTRAINT storage_volume_files_object_key_check CHECK (
        object_key = user_id || '/' || volume_id::text || '/' || id::text
    ),
    -- Defence in depth; the service applies the stricter portable-path rules first.
    CONSTRAINT storage_volume_files_path_check CHECK (
        char_length(path) BETWEEN 1 AND 1024
        AND path !~ '^/'
        AND path !~ '/$'
        AND path !~ '//'
        AND path !~ '(^|/)\.\.?(/|$)'
        AND path !~ '[\x01-\x1f\x7f\\]'
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_storage_volume_files_object_key
    ON public.storage_volume_files (object_key);
CREATE UNIQUE INDEX IF NOT EXISTS uq_storage_volume_files_committed_path
    ON public.storage_volume_files (volume_id, path) WHERE status = 'committed';
CREATE INDEX IF NOT EXISTS idx_storage_volume_files_volume_status
    ON public.storage_volume_files (volume_id, status);
CREATE INDEX IF NOT EXISTS idx_storage_volume_files_expiry
    ON public.storage_volume_files (status, expires_at);
CREATE INDEX IF NOT EXISTS idx_storage_volume_files_reap
    ON public.storage_volume_files (status, url_expires_at);
CREATE INDEX IF NOT EXISTS idx_storage_volume_files_user_status
    ON public.storage_volume_files (user_id, status);

DROP TRIGGER IF EXISTS set_updated_at ON public.storage_volume_files;
CREATE TRIGGER set_updated_at
    BEFORE UPDATE ON public.storage_volume_files
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.storage_volume_files ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.storage_volume_files FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'storage_volume_files'
          AND policyname = 'service_role_storage_volume_files_all'
    ) THEN
        CREATE POLICY service_role_storage_volume_files_all
            ON public.storage_volume_files
            FOR ALL
            TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;

-- Custom SQLSTATEs (mapped by backend/inference/supabase_storage.py):
--   IXV01 volume not found for this user   IXV02 volume not accepting uploads (status <> 'available')
--   IXQ01 volume capacity exceeded         IXQ02 aggregate storage budget exceeded
--   IXQ03 too many pending uploads for this user
--   IXF01 upload reservation not found     IXF02 reservation expired   IXF03 uploaded size mismatch

CREATE OR REPLACE FUNCTION public.storage_volume_reserve_upload(
    p_user_id TEXT,
    p_volume_id UUID,
    p_path TEXT,
    p_size_bytes BIGINT,
    p_sha256 TEXT,
    p_content_type TEXT,
    p_ttl_seconds INTEGER,
    p_url_grace_seconds INTEGER,
    p_max_object_bytes BIGINT,
    p_budget_bytes BIGINT,
    p_max_pending INTEGER
)
RETURNS public.storage_volume_files
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_volume public.storage_volumes%ROWTYPE;
    v_pending INTEGER;
    v_replaced BIGINT;
    v_volume_bytes BIGINT;
    v_total_charged BIGINT;
    v_id UUID := gen_random_uuid();
    v_now TIMESTAMPTZ := now();  -- not timezone('utc', now()): that is a local timestamp and shifts in non-UTC sessions
    v_row public.storage_volume_files%ROWTYPE;
BEGIN
    IF p_size_bytes IS NULL OR p_size_bytes < 0 THEN
        RAISE EXCEPTION 'size_bytes must be >= 0' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_max_object_bytes IS NULL OR p_max_object_bytes < p_size_bytes THEN
        RAISE EXCEPTION 'max_object_bytes must be >= size_bytes' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_ttl_seconds IS NULL OR p_ttl_seconds < 1 OR p_ttl_seconds > 86400 THEN
        RAISE EXCEPTION 'ttl_seconds must be between 1 and 86400' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_url_grace_seconds IS NULL OR p_url_grace_seconds < 0 OR p_url_grace_seconds > 86400 THEN
        RAISE EXCEPTION 'url_grace_seconds must be between 0 and 86400' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_budget_bytes IS NULL OR p_budget_bytes < 0 THEN
        RAISE EXCEPTION 'budget_bytes must be >= 0' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_max_pending IS NULL OR p_max_pending < 1 THEN
        RAISE EXCEPTION 'max_pending must be >= 1' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Serialise every reservation so the aggregate and per-user checks cannot race.
    PERFORM pg_advisory_xact_lock(hashtext('inferxe.storage_volume_budget'));

    SELECT * INTO v_volume FROM public.storage_volumes
    WHERE id = p_volume_id AND user_id = p_user_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'storage volume not found' USING ERRCODE = 'IXV01';
    END IF;
    IF v_volume.status <> 'available' THEN
        RAISE EXCEPTION 'storage volume is not accepting uploads' USING ERRCODE = 'IXV02';
    END IF;

    -- Every never-committed upload whose URL can still write counts, including aborted and expired ones:
    -- they stay charged at p_max_object_bytes, so counting only 'pending' would let reserve -> abort loops
    -- take the whole aggregate budget.
    SELECT count(*) INTO v_pending FROM public.storage_volume_files
    WHERE user_id = p_user_id AND committed_at IS NULL AND url_expires_at >= now();
    IF v_pending >= p_max_pending THEN
        RAISE EXCEPTION 'too many pending uploads' USING ERRCODE = 'IXQ03';
    END IF;

    SELECT COALESCE(sum(size_bytes), 0) INTO v_replaced FROM public.storage_volume_files
    WHERE volume_id = p_volume_id AND path = p_path AND status = 'committed';

    SELECT COALESCE(sum(size_bytes), 0) INTO v_volume_bytes FROM public.storage_volume_files
    WHERE volume_id = p_volume_id
      AND (status = 'committed' OR (status = 'pending' AND expires_at > now()));
    IF v_volume_bytes - v_replaced + p_size_bytes > v_volume.capacity_gb::BIGINT * 1000000000 THEN
        RAISE EXCEPTION 'storage volume capacity exceeded' USING ERRCODE = 'IXQ01';
    END IF;

    SELECT COALESCE(sum(charged_bytes), 0) INTO v_total_charged FROM public.storage_volume_files;
    IF v_total_charged + p_max_object_bytes > p_budget_bytes THEN
        RAISE EXCEPTION 'aggregate storage budget exceeded' USING ERRCODE = 'IXQ02';
    END IF;

    INSERT INTO public.storage_volume_files (
        id, volume_id, user_id, path, object_key, size_bytes, charged_bytes, sha256, content_type, status,
        expires_at, url_expires_at
    ) VALUES (
        v_id, p_volume_id, p_user_id, p_path, p_user_id || '/' || p_volume_id::text || '/' || v_id::text,
        p_size_bytes, p_max_object_bytes, p_sha256, COALESCE(NULLIF(p_content_type, ''), 'application/octet-stream'),
        'pending', v_now + make_interval(secs => p_ttl_seconds),
        v_now + make_interval(secs => p_ttl_seconds + p_url_grace_seconds)
    )
    RETURNING * INTO v_row;
    RETURN v_row;
END;
$$;

CREATE OR REPLACE FUNCTION public.storage_volume_commit_upload(
    p_user_id TEXT,
    p_volume_id UUID,
    p_upload_id UUID,
    p_actual_size BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_volume public.storage_volumes%ROWTYPE;
    v_row public.storage_volume_files%ROWTYPE;
    v_replaced_key TEXT;
BEGIN
    -- The volume row lock serialises commits per volume (same-path replacement cannot race).
    SELECT * INTO v_volume FROM public.storage_volumes
    WHERE id = p_volume_id AND user_id = p_user_id
    FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'storage volume not found' USING ERRCODE = 'IXV01';
    END IF;
    IF v_volume.status <> 'available' THEN
        RAISE EXCEPTION 'storage volume is not accepting uploads' USING ERRCODE = 'IXV02';
    END IF;

    SELECT * INTO v_row FROM public.storage_volume_files
    WHERE id = p_upload_id AND volume_id = p_volume_id AND user_id = p_user_id
    FOR UPDATE;
    IF NOT FOUND OR v_row.status <> 'pending' THEN
        RAISE EXCEPTION 'upload reservation not found' USING ERRCODE = 'IXF01';
    END IF;
    IF v_row.expires_at <= now() THEN
        RAISE EXCEPTION 'upload reservation expired' USING ERRCODE = 'IXF02';
    END IF;
    IF p_actual_size IS DISTINCT FROM v_row.size_bytes THEN
        RAISE EXCEPTION 'uploaded size does not match reservation' USING ERRCODE = 'IXF03';
    END IF;

    -- The old version stays charged (and its object stays in place) until it is reaped after its URL expires.
    UPDATE public.storage_volume_files SET status = 'garbage'
    WHERE volume_id = p_volume_id AND path = v_row.path AND status = 'committed'
    RETURNING object_key INTO v_replaced_key;

    UPDATE public.storage_volume_files
    SET status = 'committed', committed_at = timezone('utc'::text, now()), expires_at = NULL,
        charged_bytes = size_bytes
    WHERE id = p_upload_id
    RETURNING * INTO v_row;

    UPDATE public.storage_volumes SET used_bytes = (
        SELECT COALESCE(sum(size_bytes), 0) FROM public.storage_volume_files
        WHERE volume_id = p_volume_id AND status = 'committed'
    )
    WHERE id = p_volume_id;

    RETURN jsonb_build_object('file', to_jsonb(v_row), 'replaced_object_key', v_replaced_key);
END;
$$;

CREATE OR REPLACE FUNCTION public.storage_volume_abort_upload(
    p_user_id TEXT,
    p_volume_id UUID,
    p_upload_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE public.storage_volume_files SET status = 'garbage'
    WHERE id = p_upload_id AND volume_id = p_volume_id AND user_id = p_user_id AND status = 'pending';
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.storage_volume_expire_reservations()
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count INTEGER;
BEGIN
    -- Status change only: the row (and its charge) stays until reaped after url_expires_at.
    UPDATE public.storage_volume_files SET status = 'garbage'
    WHERE status = 'pending' AND expires_at <= now();
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

-- Garbage whose upload URL can no longer write: safe to delete its object, then the row.
CREATE OR REPLACE FUNCTION public.storage_volume_list_reapable_garbage(
    p_limit INTEGER,
    p_object_keys TEXT[] DEFAULT NULL
)
RETURNS TABLE (id UUID, object_key TEXT)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT f.id, f.object_key FROM public.storage_volume_files f
    WHERE f.status = 'garbage' AND f.url_expires_at < now()
      AND (p_object_keys IS NULL OR f.object_key = ANY (p_object_keys))
    ORDER BY f.url_expires_at
    LIMIT GREATEST(p_limit, 0);
$$;

CREATE OR REPLACE FUNCTION public.storage_volume_delete_garbage(p_ids UUID[])
RETURNS INTEGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count INTEGER;
BEGIN
    -- Re-checked with the database clock: never deletes a row whose upload URL can still write.
    DELETE FROM public.storage_volume_files
    WHERE id = ANY (p_ids) AND status = 'garbage' AND url_expires_at < now();
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count;
END;
$$;

-- Latest still-valid upload URL expiry for a volume (NULL when none): a volume cannot finish deleting before it.
CREATE OR REPLACE FUNCTION public.storage_volume_live_url_expiry(p_user_id TEXT, p_volume_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT max(url_expires_at) FROM public.storage_volume_files
    WHERE volume_id = p_volume_id AND user_id = p_user_id AND url_expires_at >= now();
$$;

REVOKE ALL ON FUNCTION public.storage_volume_reserve_upload(
    TEXT, UUID, TEXT, BIGINT, TEXT, TEXT, INTEGER, INTEGER, BIGINT, BIGINT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_commit_upload(TEXT, UUID, UUID, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_abort_upload(TEXT, UUID, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_expire_reservations() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_list_reapable_garbage(INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_delete_garbage(UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_live_url_expiry(TEXT, UUID) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.storage_volume_reserve_upload(
    TEXT, UUID, TEXT, BIGINT, TEXT, TEXT, INTEGER, INTEGER, BIGINT, BIGINT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_commit_upload(TEXT, UUID, UUID, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_abort_upload(TEXT, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_expire_reservations() TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_list_reapable_garbage(INTEGER, TEXT[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_delete_garbage(UUID[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_live_url_expiry(TEXT, UUID) TO service_role;

COMMIT;
