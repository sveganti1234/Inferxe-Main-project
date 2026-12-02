-- Migration 017: Persistent Volume Sync P2 limits, egress accounting and maintenance records
-- Requires 015_persistent_volume_files.sql (and therefore the persistent-volumes migration, 013 today / 014 after
-- the pending renumbering) and 016_api_key_scopes.sql. Does not modify 013-016; it replaces one 015 function.
--
--   * storage_volume_reserve_upload: same behaviour as 015 (F1, D1-D5 kept), plus
--       - reservation rate limits per customer (p_max_per_minute / p_max_per_hour)   -> IXR01 / IXR02
--       - per-customer storage cap: sum(charged_bytes) of the customer + new charge   -> IXQ04
--     The new parameters default to NULL (= not enforced) so 015-style callers keep working; the backend
--     always passes them. created_at is set from now() explicitly (the column default is session-time-zone
--     dependent), because the rate windows are based on it.
--   * storage_volume_reservation_retry_after: seconds until a rate-limited customer may reserve again.
--   * Max 3 volumes per customer ('deleting' volumes excluded): BEFORE INSERT trigger              -> IXV03
--   * Monthly egress: storage_volume_egress_monthly + storage_volume_charge_download (atomic)  -> IXD01 / IXD02
--   * storage_volume_maintenance + storage_volume_record_maintenance (cleanup run records)
--   * storage_volume_usage_by_customer / storage_volume_usage_totals views (service role only)

BEGIN;

-- ── Reservation: rate limits + per-customer cap ─────────────────────────────────────────────────────────────

DROP FUNCTION IF EXISTS public.storage_volume_reserve_upload(
    TEXT, UUID, TEXT, BIGINT, TEXT, TEXT, INTEGER, INTEGER, BIGINT, BIGINT, INTEGER);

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
    p_max_pending INTEGER,
    p_max_per_minute INTEGER DEFAULT NULL,
    p_max_per_hour INTEGER DEFAULT NULL,
    p_customer_max_bytes BIGINT DEFAULT NULL
)
RETURNS public.storage_volume_files
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_volume public.storage_volumes%ROWTYPE;
    v_count INTEGER;
    v_pending INTEGER;
    v_replaced BIGINT;
    v_volume_bytes BIGINT;
    v_customer_charged BIGINT;
    v_total_charged BIGINT;
    v_id UUID := gen_random_uuid();
    v_now TIMESTAMPTZ := now();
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
    IF (p_max_per_minute IS NOT NULL AND p_max_per_minute < 1) OR (p_max_per_hour IS NOT NULL AND p_max_per_hour < 1)
       OR (p_customer_max_bytes IS NOT NULL AND p_customer_max_bytes < 0) THEN
        RAISE EXCEPTION 'invalid limit' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    -- Serialise every reservation so the aggregate, per-customer and rate checks cannot race.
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

    -- Rate limits count every reservation made (aborted and committed ones too). Rows live >= 2 h 10 min,
    -- longer than the hour window, so nothing can be deleted early to evade the count.
    IF p_max_per_minute IS NOT NULL THEN
        SELECT count(*) INTO v_count FROM public.storage_volume_files
        WHERE user_id = p_user_id AND created_at > v_now - interval '1 minute';
        IF v_count >= p_max_per_minute THEN
            RAISE EXCEPTION 'reservation rate limit (per minute) reached' USING ERRCODE = 'IXR01';
        END IF;
    END IF;
    IF p_max_per_hour IS NOT NULL THEN
        SELECT count(*) INTO v_count FROM public.storage_volume_files
        WHERE user_id = p_user_id AND created_at > v_now - interval '1 hour';
        IF v_count >= p_max_per_hour THEN
            RAISE EXCEPTION 'reservation rate limit (per hour) reached' USING ERRCODE = 'IXR02';
        END IF;
    END IF;

    -- F1 (from 015): every never-committed upload whose URL can still write counts.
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

    -- The customer's share of the aggregate (same charging rules: no replacement discount, D4).
    IF p_customer_max_bytes IS NOT NULL THEN
        SELECT COALESCE(sum(charged_bytes), 0) INTO v_customer_charged FROM public.storage_volume_files
        WHERE user_id = p_user_id;
        IF v_customer_charged + p_max_object_bytes > p_customer_max_bytes THEN
            RAISE EXCEPTION 'customer storage limit exceeded' USING ERRCODE = 'IXQ04';
        END IF;
    END IF;

    SELECT COALESCE(sum(charged_bytes), 0) INTO v_total_charged FROM public.storage_volume_files;
    IF v_total_charged + p_max_object_bytes > p_budget_bytes THEN
        RAISE EXCEPTION 'aggregate storage budget exceeded' USING ERRCODE = 'IXQ02';
    END IF;

    INSERT INTO public.storage_volume_files (
        id, volume_id, user_id, path, object_key, size_bytes, charged_bytes, sha256, content_type, status,
        expires_at, url_expires_at, created_at, updated_at
    ) VALUES (
        v_id, p_volume_id, p_user_id, p_path, p_user_id || '/' || p_volume_id::text || '/' || v_id::text,
        p_size_bytes, p_max_object_bytes, p_sha256, COALESCE(NULLIF(p_content_type, ''), 'application/octet-stream'),
        'pending', v_now + make_interval(secs => p_ttl_seconds),
        v_now + make_interval(secs => p_ttl_seconds + p_url_grace_seconds), v_now, v_now
    )
    RETURNING * INTO v_row;
    RETURN v_row;
END;
$$;

-- Seconds until the customer may reserve again under the given limits (0 = now).
CREATE OR REPLACE FUNCTION public.storage_volume_reservation_retry_after(
    p_user_id TEXT,
    p_max_per_minute INTEGER,
    p_max_per_hour INTEGER
)
RETURNS INTEGER
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    v_wait NUMERIC := 0;
    v_oldest TIMESTAMPTZ;
BEGIN
    IF p_max_per_minute IS NOT NULL AND p_max_per_minute >= 1 THEN
        -- the reservation that must leave the window before another fits
        SELECT created_at INTO v_oldest FROM public.storage_volume_files
        WHERE user_id = p_user_id AND created_at > now() - interval '1 minute'
        ORDER BY created_at DESC OFFSET p_max_per_minute - 1 LIMIT 1;
        IF FOUND THEN
            v_wait := GREATEST(v_wait, EXTRACT(EPOCH FROM v_oldest + interval '1 minute' - now()));
        END IF;
    END IF;
    IF p_max_per_hour IS NOT NULL AND p_max_per_hour >= 1 THEN
        SELECT created_at INTO v_oldest FROM public.storage_volume_files
        WHERE user_id = p_user_id AND created_at > now() - interval '1 hour'
        ORDER BY created_at DESC OFFSET p_max_per_hour - 1 LIMIT 1;
        IF FOUND THEN
            v_wait := GREATEST(v_wait, EXTRACT(EPOCH FROM v_oldest + interval '1 hour' - now()));
        END IF;
    END IF;
    RETURN CEIL(GREATEST(v_wait, 0))::INTEGER;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_storage_volume_files_user_created
    ON public.storage_volume_files (user_id, created_at DESC);

-- ── Max 3 volumes per customer ───────────────────────────────────────────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.storage_volumes_enforce_customer_limit()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count INTEGER;
BEGIN
    -- Per-customer lock: concurrent creates for one customer cannot both pass the count.
    PERFORM pg_advisory_xact_lock(hashtext('inferxe.storage_volume_count:' || NEW.user_id));
    SELECT count(*) INTO v_count FROM public.storage_volumes
    WHERE user_id = NEW.user_id AND status <> 'deleting';
    IF v_count >= 3 THEN  -- changing the limit = CREATE OR REPLACE this function
        RAISE EXCEPTION 'storage volume limit reached' USING ERRCODE = 'IXV03';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.storage_volumes_enforce_customer_limit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS storage_volumes_enforce_customer_limit ON public.storage_volumes;
CREATE TRIGGER storage_volumes_enforce_customer_limit
    BEFORE INSERT ON public.storage_volumes
    FOR EACH ROW EXECUTE FUNCTION public.storage_volumes_enforce_customer_limit();

-- ── Monthly egress ───────────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.storage_volume_egress_monthly (
    user_id TEXT NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
    month DATE NOT NULL,
    bytes BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, month),
    CONSTRAINT storage_volume_egress_bytes_check CHECK (bytes >= 0),
    CONSTRAINT storage_volume_egress_month_check CHECK (month = date_trunc('month', month)::date)
);

CREATE INDEX IF NOT EXISTS idx_storage_volume_egress_month ON public.storage_volume_egress_monthly (month);

ALTER TABLE public.storage_volume_egress_monthly ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.storage_volume_egress_monthly FROM PUBLIC, anon, authenticated;

-- Charges the sizes of the requested committed files (deduplicated) to this month's per-customer and platform
-- egress, atomically, before any download URL is issued. Charges nothing when a limit would be exceeded.
-- Returns {"month", "files": [{id, path, object_key, size_bytes, sha256}], "missing": [paths], "charged_bytes",
--          "customer_bytes", "total_bytes"}.
CREATE OR REPLACE FUNCTION public.storage_volume_charge_download(
    p_user_id TEXT,
    p_volume_id UUID,
    p_paths TEXT[],
    p_customer_limit_bytes BIGINT,
    p_total_limit_bytes BIGINT
)
RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_volume public.storage_volumes%ROWTYPE;
    v_month DATE := (date_trunc('month', now() AT TIME ZONE 'UTC'))::date;
    v_files JSONB;
    v_missing JSONB;
    v_charge BIGINT;
    v_customer BIGINT;
    v_total BIGINT;
BEGIN
    IF p_customer_limit_bytes IS NULL OR p_customer_limit_bytes < 0
       OR p_total_limit_bytes IS NULL OR p_total_limit_bytes < 0 THEN
        RAISE EXCEPTION 'egress limits are required' USING ERRCODE = 'invalid_parameter_value';
    END IF;
    IF p_paths IS NULL OR cardinality(p_paths) < 1 OR cardinality(p_paths) > 100 THEN
        RAISE EXCEPTION 'between 1 and 100 paths are required' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('inferxe.storage_volume_egress'));

    SELECT * INTO v_volume FROM public.storage_volumes WHERE id = p_volume_id AND user_id = p_user_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'storage volume not found' USING ERRCODE = 'IXV01';
    END IF;
    IF v_volume.status <> 'available' THEN
        RAISE EXCEPTION 'storage volume is not available' USING ERRCODE = 'IXV02';
    END IF;

    SELECT COALESCE(jsonb_agg(jsonb_build_object('id', f.id, 'path', f.path, 'object_key', f.object_key,
                                                 'size_bytes', f.size_bytes, 'sha256', f.sha256) ORDER BY f.path), '[]'),
           COALESCE(sum(f.size_bytes), 0)
    INTO v_files, v_charge
    FROM public.storage_volume_files f
    WHERE f.volume_id = p_volume_id AND f.status = 'committed' AND f.path = ANY (SELECT DISTINCT unnest(p_paths));

    SELECT COALESCE(jsonb_agg(p ORDER BY p), '[]') INTO v_missing
    FROM (SELECT DISTINCT unnest(p_paths) AS p) req
    WHERE NOT EXISTS (SELECT 1 FROM public.storage_volume_files f
                      WHERE f.volume_id = p_volume_id AND f.status = 'committed' AND f.path = req.p);

    SELECT COALESCE(bytes, 0) INTO v_customer FROM public.storage_volume_egress_monthly
    WHERE user_id = p_user_id AND month = v_month;
    v_customer := COALESCE(v_customer, 0);
    SELECT COALESCE(sum(bytes), 0) INTO v_total FROM public.storage_volume_egress_monthly WHERE month = v_month;

    IF v_customer + v_charge > p_customer_limit_bytes THEN
        RAISE EXCEPTION 'customer monthly download budget exceeded' USING ERRCODE = 'IXD01';
    END IF;
    IF v_total + v_charge > p_total_limit_bytes THEN
        RAISE EXCEPTION 'platform monthly download budget exceeded' USING ERRCODE = 'IXD02';
    END IF;

    IF v_charge > 0 THEN
        INSERT INTO public.storage_volume_egress_monthly (user_id, month, bytes, updated_at)
        VALUES (p_user_id, v_month, v_charge, now())
        ON CONFLICT (user_id, month)
        DO UPDATE SET bytes = public.storage_volume_egress_monthly.bytes + EXCLUDED.bytes, updated_at = now();
    END IF;

    RETURN jsonb_build_object('month', v_month, 'files', v_files, 'missing', v_missing,
                              'charged_bytes', v_charge, 'customer_bytes', v_customer + v_charge,
                              'total_bytes', v_total + v_charge);
END;
$$;

-- ── Maintenance records ──────────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.storage_volume_maintenance (
    name TEXT PRIMARY KEY,
    last_run_at TIMESTAMPTZ NOT NULL,
    last_result JSONB NOT NULL DEFAULT '{}'::jsonb,
    run_count BIGINT NOT NULL DEFAULT 0,
    CONSTRAINT storage_volume_maintenance_name_check CHECK (name ~ '^[a-z][a-z0-9_]{0,63}$')
);

ALTER TABLE public.storage_volume_maintenance ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.storage_volume_maintenance FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.storage_volume_record_maintenance(p_name TEXT, p_result JSONB)
RETURNS public.storage_volume_maintenance
LANGUAGE sql
SET search_path = public, pg_temp
AS $$
    INSERT INTO public.storage_volume_maintenance (name, last_run_at, last_result, run_count)
    VALUES (p_name, now(), COALESCE(p_result, '{}'::jsonb), 1)
    ON CONFLICT (name) DO UPDATE
        SET last_run_at = now(), last_result = COALESCE(EXCLUDED.last_result, '{}'::jsonb),
            run_count = public.storage_volume_maintenance.run_count + 1
    RETURNING *;
$$;

-- ── Usage reporting (service role only; security_invoker so underlying RLS/grants apply) ─────────────────────

CREATE OR REPLACE VIEW public.storage_volume_usage_by_customer
WITH (security_invoker = true) AS
WITH vols AS (
    SELECT user_id,
           count(*) FILTER (WHERE status <> 'deleting') AS volumes,
           count(*) FILTER (WHERE status = 'deleting') AS deleting_volumes
    FROM public.storage_volumes GROUP BY user_id
), files AS (
    SELECT user_id,
           COALESCE(sum(size_bytes) FILTER (WHERE status = 'committed'), 0) AS committed_bytes,
           COALESCE(sum(charged_bytes) FILTER (WHERE committed_at IS NULL), 0) AS unverified_charged_bytes,
           COALESCE(sum(charged_bytes) FILTER (WHERE status = 'garbage' AND committed_at IS NOT NULL), 0)
               AS replaced_bytes,
           COALESCE(sum(charged_bytes), 0) AS charged_bytes,
           count(*) FILTER (WHERE committed_at IS NULL AND url_expires_at >= now()) AS uncommitted_uploads,
           count(*) FILTER (WHERE created_at > now() - interval '1 hour') AS reservations_last_hour
    FROM public.storage_volume_files GROUP BY user_id
), egress AS (
    SELECT user_id, bytes AS egress_bytes_this_month
    FROM public.storage_volume_egress_monthly
    WHERE month = (date_trunc('month', now() AT TIME ZONE 'UTC'))::date
)
SELECT u.user_id,
       COALESCE(v.volumes, 0) AS volumes,
       COALESCE(v.deleting_volumes, 0) AS deleting_volumes,
       COALESCE(f.committed_bytes, 0) AS committed_bytes,
       COALESCE(f.unverified_charged_bytes, 0) AS unverified_charged_bytes,
       COALESCE(f.replaced_bytes, 0) AS replaced_bytes,
       COALESCE(f.charged_bytes, 0) AS charged_bytes,
       COALESCE(f.uncommitted_uploads, 0) AS uncommitted_uploads,
       COALESCE(f.reservations_last_hour, 0) AS reservations_last_hour,
       COALESCE(e.egress_bytes_this_month, 0) AS egress_bytes_this_month
FROM (SELECT user_id FROM vols UNION SELECT user_id FROM files UNION SELECT user_id FROM egress) u
LEFT JOIN vols v USING (user_id)
LEFT JOIN files f USING (user_id)
LEFT JOIN egress e USING (user_id);

CREATE OR REPLACE VIEW public.storage_volume_usage_totals
WITH (security_invoker = true) AS
SELECT count(*) AS customers,
       COALESCE(sum(volumes), 0) AS volumes,
       COALESCE(sum(deleting_volumes), 0) AS deleting_volumes,
       COALESCE(sum(committed_bytes), 0) AS committed_bytes,
       COALESCE(sum(charged_bytes), 0) AS charged_bytes,
       COALESCE(sum(uncommitted_uploads), 0) AS uncommitted_uploads,
       COALESCE(sum(egress_bytes_this_month), 0) AS egress_bytes_this_month,
       (SELECT min(updated_at) FROM public.storage_volumes WHERE status = 'deleting') AS oldest_deleting_since
FROM public.storage_volume_usage_by_customer;

REVOKE ALL ON TABLE public.storage_volume_usage_by_customer FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.storage_volume_usage_totals FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.storage_volume_usage_by_customer, public.storage_volume_usage_totals TO service_role;

-- ── Grants ───────────────────────────────────────────────────────────────────────────────────────────────────

REVOKE ALL ON FUNCTION public.storage_volume_reserve_upload(
    TEXT, UUID, TEXT, BIGINT, TEXT, TEXT, INTEGER, INTEGER, BIGINT, BIGINT, INTEGER, INTEGER, INTEGER, BIGINT)
    FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_reservation_retry_after(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_charge_download(TEXT, UUID, TEXT[], BIGINT, BIGINT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.storage_volume_record_maintenance(TEXT, JSONB) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.storage_volume_reserve_upload(
    TEXT, UUID, TEXT, BIGINT, TEXT, TEXT, INTEGER, INTEGER, BIGINT, BIGINT, INTEGER, INTEGER, INTEGER, BIGINT)
    TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_reservation_retry_after(TEXT, INTEGER, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_charge_download(TEXT, UUID, TEXT[], BIGINT, BIGINT) TO service_role;
GRANT EXECUTE ON FUNCTION public.storage_volume_record_maintenance(TEXT, JSONB) TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.storage_volume_egress_monthly, public.storage_volume_maintenance
    TO service_role;

COMMIT;
