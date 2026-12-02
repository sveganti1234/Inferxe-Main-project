-- Migration 016: Scoped customer API keys
-- Scopes: 'inference', 'volumes:read', 'volumes:write'.
-- Existing keys get ARRAY['inference'], so inference keeps working unchanged.
-- Keys carrying any volumes:* scope must have an expiry (revocation uses the existing status/revoked_at).
-- Backend compatibility: the verifier reads api_keys with select=*, so it works before and after this
-- migration (no `scopes` column => legacy inference-only key; volume access is never granted without it).

BEGIN;

ALTER TABLE public.api_keys
    ADD COLUMN IF NOT EXISTS scopes TEXT[] NOT NULL DEFAULT ARRAY['inference']::TEXT[];

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.api_keys'::regclass AND conname = 'api_keys_scopes_valid'
    ) THEN
        ALTER TABLE public.api_keys ADD CONSTRAINT api_keys_scopes_valid CHECK (
            cardinality(scopes) >= 1
            AND scopes <@ ARRAY['inference', 'volumes:read', 'volumes:write']::TEXT[]
        );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.api_keys'::regclass AND conname = 'api_keys_volume_scopes_expire'
    ) THEN
        ALTER TABLE public.api_keys ADD CONSTRAINT api_keys_volume_scopes_expire CHECK (
            NOT (scopes && ARRAY['volumes:read', 'volumes:write']::TEXT[]) OR expires_at IS NOT NULL
        );
    END IF;
END $$;

COMMIT;
