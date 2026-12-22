-- 048: GPU capacity overrides - an admin status per live GPU offer, with an append-only history.
--
-- STATUS: NOT APPLIED. Number 048 approved for GPU capacity allocation (2026-12-21); 047 stays reserved for settlement.
-- Needs 000 only (gen_random_uuid is built into PostgreSQL 13+). Independent of 039-047.
--
-- What it adds:
--   * public.gpu_capacity_overrides: one row per live offer key (provider_id, gpu_id, region) with status
--     available | paused | maintenance. The key uses the live provider-adapter ids exactly as
--     ProviderRegistry.list_offerings / select_offering see them (offer.provider_id, offer.gpu_id, offer.region).
--     gpu_id is the BASE GPU id: a spot offer ('h100-spot') is matched by removing its '-spot' suffix
--     (backend/providers/capacity_overrides.py), so one row covers the on-demand and the spot offer of a GPU; ids ending
--     in '-spot' are refused. provider_id is the lowercase adapter slug; gpu_id and region are stored exactly as emitted.
--     No foreign key: offers are not table rows. The JSON catalogue (backend/inference/catalog.py, other ids) and
--     gpu_health_history (physical device ids) are unrelated and untouched.
--   * Overrides are never deleted or truncated (IXG02): an admin restores status 'available'. The offer key never
--     changes (IXG01). Optimistic concurrency: every update sets version = old version + 1 (a version sent by the
--     client is ignored); the admin route updates "WHERE id = :id AND version = :expected" and answers 409 on 0 rows.
--     created_at is kept; updated_at is set on every write. updated_by must be set by every write (the admin id).
--   * public.gpu_capacity_override_history: one row per insert or update of an override, written by an AFTER trigger in
--     the same transaction. Its function is SECURITY DEFINER, so the service role needs no INSERT on the history and
--     cannot write or forge it. Append-only for every role: UPDATE, DELETE and TRUNCATE are refused (IXG03).
--     Columns previous_status / new_status, reason, changed_by, changed_at; index (provider_id, gpu_id, region,
--     changed_at DESC) for one offer's history, newest first.
--   * Security: RLS enabled on both tables with no policies (Supabase's service_role bypasses RLS); PUBLIC, anon and
--     authenticated get nothing; service_role gets SELECT, INSERT, UPDATE on overrides and SELECT on the history.
--     EXECUTE on the three trigger functions is revoked from PUBLIC, anon, authenticated and service_role.
--
-- No existing table or row is read or changed. Safe to re-run.
--
-- Pre-check (read-only). Expected: overrides NULL, history NULL, roles {anon,authenticated,service_role}, pg13 true.
--   SELECT to_regclass('public.gpu_capacity_overrides') AS overrides,
--          to_regclass('public.gpu_capacity_override_history') AS history,
--          (SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles
--            WHERE rolname IN ('anon', 'authenticated', 'service_role')) AS roles,
--          current_setting('server_version_num')::int >= 130000 AS pg13;
-- Rollback (DROPS THE AUDIT HISTORY: export both tables first; only before the overrides are in real use):
--   DROP TABLE IF EXISTS public.gpu_capacity_override_history;
--   DROP TABLE IF EXISTS public.gpu_capacity_overrides;
--   DROP FUNCTION IF EXISTS public.gpu_capacity_overrides_guard(), public.gpu_capacity_overrides_audit(), public.gpu_capacity_override_history_guard();

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.gpu_capacity_overrides (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id text NOT NULL,
  gpu_id      text NOT NULL,
  region      text NOT NULL,
  status      text NOT NULL DEFAULT 'available',
  reason      text,
  updated_by  text NOT NULL,
  version     integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gpu_capacity_overrides_offer_key UNIQUE (provider_id, gpu_id, region),
  CONSTRAINT gpu_capacity_overrides_status_valid CHECK (status IN ('available', 'paused', 'maintenance')),
  CONSTRAINT gpu_capacity_overrides_provider_id_valid
    CHECK (provider_id = lower(btrim(provider_id)) AND length(provider_id) BETWEEN 1 AND 64),
  CONSTRAINT gpu_capacity_overrides_gpu_id_valid
    CHECK (gpu_id = btrim(gpu_id) AND length(gpu_id) BETWEEN 1 AND 128 AND gpu_id NOT LIKE '%-spot'),
  CONSTRAINT gpu_capacity_overrides_region_valid CHECK (region = btrim(region) AND length(region) BETWEEN 1 AND 128),
  CONSTRAINT gpu_capacity_overrides_updated_by_valid CHECK (length(btrim(updated_by)) BETWEEN 1 AND 128),
  CONSTRAINT gpu_capacity_overrides_reason_valid CHECK (reason IS NULL OR length(reason) <= 1000),
  CONSTRAINT gpu_capacity_overrides_version_positive CHECK (version >= 1)
);

CREATE TABLE IF NOT EXISTS public.gpu_capacity_override_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  override_id uuid NOT NULL REFERENCES public.gpu_capacity_overrides (id) ON DELETE RESTRICT,
  provider_id text NOT NULL,
  gpu_id      text NOT NULL,
  region      text NOT NULL,
  action      text NOT NULL,
  previous_status text,
  new_status  text NOT NULL,
  old_version integer,
  new_version integer NOT NULL,
  reason      text,
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT gpu_capacity_override_history_action_valid CHECK (action IN ('created', 'updated')),
  CONSTRAINT gpu_capacity_override_history_previous_status_valid
    CHECK (previous_status IS NULL OR previous_status IN ('available', 'paused', 'maintenance')),
  CONSTRAINT gpu_capacity_override_history_new_status_valid CHECK (new_status IN ('available', 'paused', 'maintenance')),
  CONSTRAINT gpu_capacity_override_history_versions_valid CHECK (
       (action = 'created' AND previous_status IS NULL AND old_version IS NULL AND new_version = 1)
    OR (action = 'updated' AND previous_status IS NOT NULL AND new_version = old_version + 1)),
  /* Also the index for the foreign key and for reading one override's history in order. */
  CONSTRAINT gpu_capacity_override_history_version_unique UNIQUE (override_id, new_version)
);

CREATE INDEX IF NOT EXISTS gpu_capacity_override_history_offer_changed_at_idx
  ON public.gpu_capacity_override_history (provider_id, gpu_id, region, changed_at DESC);

CREATE OR REPLACE FUNCTION public.gpu_capacity_overrides_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.version := 1;
    NEW.created_at := now();
    NEW.updated_at := now();
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF (NEW.id, NEW.provider_id, NEW.gpu_id, NEW.region) IS DISTINCT FROM (OLD.id, OLD.provider_id, OLD.gpu_id, OLD.region) THEN
      RAISE EXCEPTION 'a GPU capacity override keeps its offer key' USING ERRCODE = 'IXG01';
    END IF;
    NEW.version := OLD.version + 1;
    NEW.created_at := OLD.created_at;
    NEW.updated_at := now();
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'GPU capacity overrides cannot be deleted; set status to ''available'' instead' USING ERRCODE = 'IXG02';
END
$fn$;

CREATE OR REPLACE FUNCTION public.gpu_capacity_overrides_audit() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  INSERT INTO public.gpu_capacity_override_history
    (override_id, provider_id, gpu_id, region, action, previous_status, new_status, old_version, new_version, reason, changed_by)
  VALUES (NEW.id, NEW.provider_id, NEW.gpu_id, NEW.region,
          CASE WHEN TG_OP = 'INSERT' THEN 'created' ELSE 'updated' END,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.version END, NEW.version,
          NEW.reason, NEW.updated_by);
  RETURN NULL;
END
$fn$;

CREATE OR REPLACE FUNCTION public.gpu_capacity_override_history_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  RAISE EXCEPTION 'GPU capacity override history is append-only' USING ERRCODE = 'IXG03';
END
$fn$;

CREATE OR REPLACE TRIGGER gpu_capacity_overrides_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.gpu_capacity_overrides
  FOR EACH ROW EXECUTE FUNCTION public.gpu_capacity_overrides_guard();
CREATE OR REPLACE TRIGGER gpu_capacity_overrides_no_truncate
  BEFORE TRUNCATE ON public.gpu_capacity_overrides
  FOR EACH STATEMENT EXECUTE FUNCTION public.gpu_capacity_overrides_guard();
CREATE OR REPLACE TRIGGER gpu_capacity_overrides_audit
  AFTER INSERT OR UPDATE ON public.gpu_capacity_overrides
  FOR EACH ROW EXECUTE FUNCTION public.gpu_capacity_overrides_audit();
CREATE OR REPLACE TRIGGER gpu_capacity_override_history_append_only
  BEFORE UPDATE OR DELETE ON public.gpu_capacity_override_history
  FOR EACH ROW EXECUTE FUNCTION public.gpu_capacity_override_history_guard();
CREATE OR REPLACE TRIGGER gpu_capacity_override_history_no_truncate
  BEFORE TRUNCATE ON public.gpu_capacity_override_history
  FOR EACH STATEMENT EXECUTE FUNCTION public.gpu_capacity_override_history_guard();

ALTER TABLE public.gpu_capacity_overrides ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.gpu_capacity_override_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.gpu_capacity_overrides, public.gpu_capacity_override_history FROM PUBLIC;
REVOKE ALL ON FUNCTION public.gpu_capacity_overrides_guard(), public.gpu_capacity_overrides_audit(),
  public.gpu_capacity_override_history_guard() FROM PUBLIC;
DO $grants$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.gpu_capacity_overrides, public.gpu_capacity_override_history FROM %I', r);
      EXECUTE format('REVOKE ALL ON FUNCTION public.gpu_capacity_overrides_guard(), public.gpu_capacity_overrides_audit(), '
                     'public.gpu_capacity_override_history_guard() FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE ON TABLE public.gpu_capacity_overrides TO service_role;
    GRANT SELECT ON TABLE public.gpu_capacity_override_history TO service_role;
  END IF;
END
$grants$;

COMMIT;
