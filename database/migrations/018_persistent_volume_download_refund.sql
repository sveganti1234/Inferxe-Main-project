-- Migration 018: Persistent Volume Sync P2d - refund a download charge when no URL could be issued
-- Requires 017_persistent_volume_limits.sql (storage_volume_egress_monthly). Does not modify 013-017.
--
-- Downloads are charged atomically BEFORE any signed URL is created (017, storage_volume_charge_download).
-- If signing then fails, the backend issues no URL at all (all-or-nothing) and calls this function to give the
-- charge back to the same customer and month, so a storage outage plus client retries cannot drain a customer's
-- monthly download budget. Bytes never go below zero. Uses the same lock as charging.
-- The backend degrades safely without 018: the refund fails, is logged, and the charge stays (over-count).

BEGIN;

CREATE OR REPLACE FUNCTION public.storage_volume_refund_download(
    p_user_id TEXT,
    p_month DATE,
    p_bytes BIGINT
)
RETURNS BIGINT
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_left BIGINT;
BEGIN
    IF p_user_id IS NULL OR p_month IS NULL OR p_month <> date_trunc('month', p_month)::date
       OR p_bytes IS NULL OR p_bytes < 0 THEN
        RAISE EXCEPTION 'invalid refund' USING ERRCODE = 'invalid_parameter_value';
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('inferxe.storage_volume_egress'));

    UPDATE public.storage_volume_egress_monthly
    SET bytes = GREATEST(bytes - p_bytes, 0), updated_at = now()
    WHERE user_id = p_user_id AND month = p_month
    RETURNING bytes INTO v_left;

    RETURN COALESCE(v_left, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.storage_volume_refund_download(TEXT, DATE, BIGINT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.storage_volume_refund_download(TEXT, DATE, BIGINT) TO service_role;

COMMIT;
