-- 021: public.llm_health_check_history — stores historical LLM provider health evaluations, scores, and check results
--
-- STATUS: PROPOSED, NOT APPLIED. Safe to re-run (idempotent). Additive only.
--
-- Written by backend/llm_health/service.py (LlmHealthService) via SQLAlchemy.
-- Stores health reports, individual check outputs, scores, latency, and sanitized errors.

BEGIN;

CREATE TABLE IF NOT EXISTS public.llm_health_check_history (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider_id   VARCHAR(64) NOT NULL,
    display_name  VARCHAR(128) NOT NULL,
    status        VARCHAR(32) NOT NULL CHECK (status IN ('healthy', 'degraded', 'unhealthy', 'unknown')),
    score         DOUBLE PRECISION,
    latency_ms    DOUBLE PRECISION,
    configured    BOOLEAN NOT NULL DEFAULT false,
    enabled       BOOLEAN NOT NULL DEFAULT true,
    check_results JSONB NOT NULL DEFAULT '[]'::jsonb,
    errors        JSONB NOT NULL DEFAULT '[]'::jsonb,
    checked_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_llm_health_check_history_provider_checked
    ON public.llm_health_check_history (provider_id, checked_at DESC);

CREATE INDEX IF NOT EXISTS idx_llm_health_check_history_status
    ON public.llm_health_check_history (status);

-- Backend-only table (written/queried by LlmHealthService); browsers never query it directly.
REVOKE ALL ON TABLE public.llm_health_check_history FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.llm_health_check_history TO service_role;
ALTER TABLE public.llm_health_check_history ENABLE ROW LEVEL SECURITY;

DO $migration$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'llm_health_check_history'
          AND policyname = 'Service role full access on llm_health_check_history'
    ) THEN
        CREATE POLICY "Service role full access on llm_health_check_history"
            ON public.llm_health_check_history FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END
$migration$;

COMMIT;
