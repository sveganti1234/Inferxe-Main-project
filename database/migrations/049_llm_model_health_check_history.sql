-- 049: public.llm_model_health_check_history - one row per health check of one LLM model of one provider.
--
-- STATUS: NOT APPLIED. Needs 000 only (gen_random_uuid is built into PostgreSQL 13+). 047 stays reserved for settlement.
--
-- What it adds:
--   * public.llm_model_health_check_history: an insert-only history; every check execution adds a row, so many rows per
--     (provider_id, model_id) are expected (no unique key on them). provider_id and model_id are stored as the health
--     checker reports them: no foreign key, as for the provider-level public.llm_health_check_history (021), which this
--     file does not touch.
--   * Indexes: (provider_id, model_id, checked_at DESC) for one model's history, newest first; (status).
--   * Security: RLS enabled with no policies (Supabase's service_role bypasses RLS); PUBLIC, anon and authenticated get
--     nothing; service_role gets SELECT and INSERT only (its default TRUNCATE/REFERENCES/TRIGGER/MAINTAIN are revoked).
--
-- No existing table or row is read or changed. Safe to re-run; fails (and changes nothing) if a table of this name
-- already exists with a different column list.
--
-- Pre-check (read-only). Expected: tbl NULL, roles {anon,authenticated,service_role}, pg13 true.
--   SELECT to_regclass('public.llm_model_health_check_history') AS tbl,
--          (SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles
--            WHERE rolname IN ('anon', 'authenticated', 'service_role')) AS roles,
--          current_setting('server_version_num')::int >= 130000 AS pg13;
-- Rollback (DROPS THE HISTORY: export it first; only before the backend writes real checks):
--   DROP TABLE IF EXISTS public.llm_model_health_check_history;

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.llm_model_health_check_history (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_id   VARCHAR(64) NOT NULL,
    model_id      VARCHAR(160) NOT NULL,
    display_name  VARCHAR(160) NOT NULL,
    status        VARCHAR(32) NOT NULL,
    score         DOUBLE PRECISION,
    latency_ms    DOUBLE PRECISION,
    configured    BOOLEAN NOT NULL,
    enabled       BOOLEAN NOT NULL,
    check_results JSONB NOT NULL DEFAULT '[]'::jsonb,
    errors        JSONB NOT NULL DEFAULT '[]'::jsonb,
    checked_at    TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT llm_model_health_check_status_check
        CHECK (status IN ('healthy', 'degraded', 'unhealthy', 'unknown')),
    CONSTRAINT llm_model_health_check_score_check
        CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
    CONSTRAINT llm_model_health_check_latency_check
        CHECK (latency_ms IS NULL OR latency_ms >= 0)
);

DO $migration$
BEGIN
  -- IF NOT EXISTS must not hide a different table of the same name: refuse anything but this exact column list.
  IF (SELECT string_agg(column_name || ' ' || data_type || coalesce('(' || character_maximum_length || ')', '')
                        || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END, ', ' ORDER BY ordinal_position)
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'llm_model_health_check_history')
     IS DISTINCT FROM
     'id uuid not null, provider_id character varying(64) not null, model_id character varying(160) not null, '
     'display_name character varying(160) not null, status character varying(32) not null, score double precision, '
     'latency_ms double precision, configured boolean not null, enabled boolean not null, check_results jsonb not null, '
     'errors jsonb not null, checked_at timestamp with time zone not null' THEN
    RAISE EXCEPTION 'public.llm_model_health_check_history exists with a different column list; not changed';
  END IF;
END
$migration$;

CREATE INDEX IF NOT EXISTS idx_llm_model_health_provider_model_time
    ON public.llm_model_health_check_history (provider_id, model_id, checked_at DESC);

CREATE INDEX IF NOT EXISTS idx_llm_model_health_status
    ON public.llm_model_health_check_history (status);

ALTER TABLE public.llm_model_health_check_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.llm_model_health_check_history FROM PUBLIC;
DO $migration$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.llm_model_health_check_history FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT ON TABLE public.llm_model_health_check_history TO service_role;
  END IF;
END
$migration$;

COMMIT;
