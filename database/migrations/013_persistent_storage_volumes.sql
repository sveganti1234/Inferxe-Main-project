-- Migration 013: Persistent Storage Volumes & Workload Attachments
-- Independent, customer-owned persistent volumes that survive GPU instance termination.
-- Volumes reference only profiles, never deployments: terminating (status change) or deleting a deployment
-- never removes a volume. Attachment lifecycle:
--   * active attachments (attaching/attached/detaching) block volume deletion (trigger below, SQLSTATE 23503);
--   * finished attachments (detached/failed) do not: they are kept as history with volume_id set to NULL.

BEGIN;

CREATE TABLE IF NOT EXISTS public.storage_volumes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id TEXT NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    description TEXT,
    status VARCHAR(32) NOT NULL DEFAULT 'available',
    storage_type VARCHAR(32) NOT NULL DEFAULT 'juicefs_r2',
    region VARCHAR(64) NOT NULL DEFAULT 'in-south-1',
    capacity_gb INTEGER NOT NULL,
    used_bytes BIGINT NOT NULL DEFAULT 0,
    provider_volume_ref TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),

    CONSTRAINT storage_volumes_capacity_check CHECK (capacity_gb >= 1 AND capacity_gb <= 10240),
    CONSTRAINT storage_volumes_status_check CHECK (
        status IN ('creating', 'available', 'attached', 'in-use', 'detaching', 'error', 'deleting')
    ),
    CONSTRAINT storage_volumes_unique_user_name UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS public.storage_attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL only for history rows whose volume was deleted (the guard trigger rejects it for active rows)
    volume_id UUID REFERENCES public.storage_volumes(id) ON DELETE SET NULL,
    deployment_id UUID NOT NULL REFERENCES public.deployments(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
    mount_path VARCHAR(255) NOT NULL DEFAULT '/mnt/storage',
    access_mode VARCHAR(32) NOT NULL DEFAULT 'ReadWriteOnce',
    status VARCHAR(32) NOT NULL DEFAULT 'attaching',
    attached_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    detached_at TIMESTAMPTZ,
    error_message TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,

    CONSTRAINT storage_attachments_access_mode_check CHECK (
        access_mode IN ('ReadWriteOnce', 'ReadOnlyMany', 'ReadWriteMany')
    ),
    CONSTRAINT storage_attachments_status_check CHECK (
        status IN ('attaching', 'attached', 'detaching', 'detached', 'failed')
    )
);

-- Unique index to prevent duplicate active attachments of the same volume in ReadWriteOnce mode
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_rwo_attachment
    ON public.storage_attachments (volume_id)
    WHERE status IN ('attaching', 'attached', 'detaching') AND access_mode = 'ReadWriteOnce';

-- Refuse to delete a volume that is still mounted. Raised as foreign_key_violation so PostgREST answers 409.
-- Skipped when the owning profile is already gone (account deletion cascades): the cascade removes the
-- attachment rows too, and blocking it would make the account undeletable.
CREATE OR REPLACE FUNCTION public.storage_volumes_guard_active_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.storage_attachments
        WHERE volume_id = OLD.id AND status IN ('attaching', 'attached', 'detaching')
    ) AND EXISTS (SELECT 1 FROM public.profiles WHERE user_id = OLD.user_id) THEN
        RAISE EXCEPTION 'storage volume % has active attachments', OLD.id
            USING ERRCODE = 'foreign_key_violation',
                  HINT = 'Detach the volume from all GPU workloads before deleting it.';
    END IF;
    RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.storage_volumes_guard_active_delete() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS storage_volumes_guard_active_delete ON public.storage_volumes;
CREATE TRIGGER storage_volumes_guard_active_delete
    BEFORE DELETE ON public.storage_volumes
    FOR EACH ROW EXECUTE FUNCTION public.storage_volumes_guard_active_delete();

-- Indexes for frequent query patterns
CREATE INDEX IF NOT EXISTS idx_storage_volumes_user_created
    ON public.storage_volumes (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_storage_volumes_user_status
    ON public.storage_volumes (user_id, status);

CREATE INDEX IF NOT EXISTS idx_storage_attachments_volume
    ON public.storage_attachments (volume_id, status);

CREATE INDEX IF NOT EXISTS idx_storage_attachments_deployment
    ON public.storage_attachments (deployment_id, status);

CREATE INDEX IF NOT EXISTS idx_storage_attachments_user
    ON public.storage_attachments (user_id, status);

-- Keep updated_at current (same shared trigger function as the other Supabase tables)
DROP TRIGGER IF EXISTS set_updated_at ON public.storage_volumes;
CREATE TRIGGER set_updated_at
    BEFORE UPDATE ON public.storage_volumes
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- Row Level Security
ALTER TABLE public.storage_volumes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.storage_attachments ENABLE ROW LEVEL SECURITY;

-- Revoke all permissions from untrusted public roles
REVOKE ALL ON TABLE public.storage_volumes FROM anon, authenticated;
REVOKE ALL ON TABLE public.storage_attachments FROM anon, authenticated;

-- Service role full access policies
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'storage_volumes'
          AND policyname = 'service_role_storage_volumes_all'
    ) THEN
        CREATE POLICY service_role_storage_volumes_all
            ON public.storage_volumes
            FOR ALL
            TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public'
          AND tablename = 'storage_attachments'
          AND policyname = 'service_role_storage_attachments_all'
    ) THEN
        CREATE POLICY service_role_storage_attachments_all
            ON public.storage_attachments
            FOR ALL
            TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;

COMMIT;
