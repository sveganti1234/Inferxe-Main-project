-- 021_deployment_events.sql
-- Persist immutable lifecycle history events for public.deployments so the customer UI
-- can display reliable, ordered deployment history with backend UTC timestamps.
--
-- Events are recorded only after a confirmed deployment state creation or transition:
--   initiated, provisioning, running, stopped, resumed, failed, terminated
--
-- Safe to re-run. Apply against PostgreSQL / Supabase SQL editor.

BEGIN;

CREATE TABLE IF NOT EXISTS public.deployment_events (
    id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    deployment_id        UUID NOT NULL REFERENCES public.deployments(id) ON DELETE CASCADE,
    user_id              TEXT NOT NULL,
    event_type           TEXT NOT NULL CHECK (event_type = ANY (ARRAY[
                             'initiated', 'provisioning', 'running', 'stopped',
                             'resumed', 'failed', 'terminated'
                         ])),
    previous_status      TEXT,
    new_status           TEXT NOT NULL,
    provider_id          TEXT,
    provider_instance_id TEXT,
    message              TEXT,
    metadata             JSONB NOT NULL DEFAULT '{}'::jsonb,
    idempotency_key      TEXT,
    created_at           TIMESTAMPTZ NOT NULL DEFAULT timezone('utc', now())
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_deployment_events_idempotency
    ON public.deployment_events (deployment_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_deployment_events_deployment_created
    ON public.deployment_events (deployment_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_deployment_events_user_created
    ON public.deployment_events (user_id, created_at DESC);

ALTER TABLE public.deployment_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.deployment_events FROM anon, authenticated;

-- History is append-only for the application: the code only inserts and reads (approved by Anjana 2026-12-16).
-- Deleting a deployment still removes its events through ON DELETE CASCADE (done by the database, not by service_role).
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
        REVOKE ALL ON TABLE public.deployment_events FROM service_role;
        GRANT SELECT, INSERT ON TABLE public.deployment_events TO service_role;
    END IF;
END $$;

COMMIT;

-- Rollback (only while nothing depends on the history):
-- BEGIN;
-- DROP TABLE IF EXISTS public.deployment_events;
-- COMMIT;
