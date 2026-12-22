-- 041_serverless_endpoints_and_jobs.sql
-- Persist customer-owned Serverless GPU endpoints, execution jobs, and lifecycle events
-- separately from Dedicated GPU `public.deployments`.
--
-- Security & tenant isolation:
-- - Every query is filtered by authenticated `user_id` via service_role backend APIs.
-- - Raw secret environment variable values are never persisted (only `env_var_keys`).
-- - Idempotency keys prevent duplicate endpoint creation or job submission on retries.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.serverless_endpoints (
    id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                   TEXT NOT NULL,
    name                      TEXT NOT NULL,
    provider_id               TEXT NOT NULL,
    provider_name             TEXT NOT NULL,
    provider_endpoint_id      TEXT,
    region                    TEXT NOT NULL,
    gpu_profile_id            TEXT NOT NULL,
    gpu_model                 TEXT NOT NULL,
    endpoint_url              TEXT,
    status                    TEXT NOT NULL CHECK (status = ANY (ARRAY[
                                  'queued', 'deploying', 'active', 'paused',
                                  'scaling', 'degraded', 'failed', 'deleted'
                              ])),
    active_workers            INTEGER NOT NULL DEFAULT 0 CHECK (active_workers >= 0),
    min_workers               INTEGER NOT NULL DEFAULT 0 CHECK (min_workers >= 0),
    max_workers               INTEGER NOT NULL DEFAULT 1 CHECK (max_workers >= 0),
    saved_min_workers         INTEGER,
    saved_max_workers         INTEGER,
    request_count             INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    container_image           TEXT NOT NULL,
    workload_config           TEXT,
    env_var_keys              JSONB NOT NULL DEFAULT '[]'::jsonb,
    autoscaling               JSONB NOT NULL DEFAULT '{}'::jsonb,
    execution_timeout_seconds INTEGER NOT NULL DEFAULT 300 CHECK (execution_timeout_seconds >= 10),
    error_message             TEXT,
    idempotency_key           TEXT,
    last_status_sync_at       TIMESTAMPTZ,
    created_at                TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
    updated_at                TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_serverless_endpoints_user_idem
    ON public.serverless_endpoints (user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_serverless_endpoints_provider_id
    ON public.serverless_endpoints (provider_id, provider_endpoint_id)
    WHERE provider_endpoint_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_serverless_endpoints_user_created
    ON public.serverless_endpoints (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.serverless_jobs (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              TEXT NOT NULL,
    endpoint_id          UUID NOT NULL REFERENCES public.serverless_endpoints(id) ON DELETE CASCADE,
    provider_id          TEXT NOT NULL,
    provider_endpoint_id TEXT,
    provider_job_id      TEXT,
    endpoint_name        TEXT NOT NULL,
    status               TEXT NOT NULL CHECK (status = ANY (ARRAY[
                             'Queued', 'Starting', 'Running', 'Completed',
                             'Failed', 'Timed Out', 'Cancelled'
                         ])),
    submitted_at         TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
    duration_seconds    DOUBLE PRECISION,
    result               JSONB,
    error                TEXT,
    idempotency_key      TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now()),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_serverless_jobs_user_idem
    ON public.serverless_jobs (user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_serverless_jobs_user_submitted
    ON public.serverless_jobs (user_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_serverless_jobs_endpoint_submitted
    ON public.serverless_jobs (endpoint_id, submitted_at DESC);

CREATE TABLE IF NOT EXISTS public.serverless_endpoint_events (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    endpoint_id UUID NOT NULL REFERENCES public.serverless_endpoints(id) ON DELETE CASCADE,
    user_id     TEXT NOT NULL,
    event_type  TEXT NOT NULL,
    message     TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE INDEX IF NOT EXISTS idx_serverless_endpoint_events_ep_created
    ON public.serverless_endpoint_events (endpoint_id, created_at DESC);

ALTER TABLE public.serverless_endpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.serverless_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.serverless_endpoint_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.serverless_endpoints FROM PUBLIC;
REVOKE ALL ON TABLE public.serverless_jobs FROM PUBLIC;
REVOKE ALL ON TABLE public.serverless_endpoint_events FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        REVOKE ALL ON TABLE public.serverless_endpoints FROM anon;
        REVOKE ALL ON TABLE public.serverless_jobs FROM anon;
        REVOKE ALL ON TABLE public.serverless_endpoint_events FROM anon;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        REVOKE ALL ON TABLE public.serverless_endpoints FROM authenticated;
        REVOKE ALL ON TABLE public.serverless_jobs FROM authenticated;
        REVOKE ALL ON TABLE public.serverless_endpoint_events FROM authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        GRANT ALL ON TABLE public.serverless_endpoints TO service_role;
        GRANT ALL ON TABLE public.serverless_jobs TO service_role;
        GRANT ALL ON TABLE public.serverless_endpoint_events TO service_role;
    END IF;
END $$;

COMMIT;
