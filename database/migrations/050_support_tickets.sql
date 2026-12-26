-- 050: public.support_tickets and public.support_ticket_messages - customer support tickets (LLM portal Support page).
--
-- STATUS: NOT APPLIED. Needs 000 only: public.profiles (primary key user_id text) and public.set_updated_at().
-- gen_random_uuid is built into PostgreSQL 13+. 047 stays reserved for settlement.
--
-- What it adds:
--   * public.support_tickets: one row per ticket, owned by one customer (user_id -> profiles, ON DELETE CASCADE, as
--     saved_llm_models in 038). portal is 'llm' only for now; widen its check when another portal uses tickets.
--     updated_at is maintained by trigger trg_support_tickets_updated_at (public.set_updated_at()).
--   * public.support_ticket_messages: the ticket's thread, first message included. author_type says who wrote it;
--     author_id is the customer's user_id or the admin's id (no foreign key: admins are not in profiles).
--     Deleting a ticket deletes its messages.
--   * Indexes: tickets (user_id, created_at DESC) for a customer's list; tickets (status, updated_at DESC) for the
--     admin queue and the open-ticket count; messages (ticket_id, created_at) for one thread, oldest first (also
--     serves the ON DELETE CASCADE lookup).
--   * Security: RLS enabled with no policies (Supabase's service_role bypasses RLS); PUBLIC, anon and authenticated
--     get nothing. service_role gets SELECT, INSERT, UPDATE, DELETE on tickets (DELETE only to remove a ticket whose
--     first message failed to save) and SELECT, INSERT on messages (messages are never edited); its default
--     TRUNCATE/REFERENCES/TRIGGER/MAINTAIN are revoked.
--
-- No existing table or row is read or changed. Safe to re-run; fails (and changes nothing) if a table of either name
-- already exists with a different column list.
--
-- Pre-check (read-only). Expected: t1 NULL, t2 NULL, profiles_pk true, trigger_fn true,
-- roles {anon,authenticated,service_role}, pg13 true.
--   SELECT to_regclass('public.support_tickets') AS t1,
--          to_regclass('public.support_ticket_messages') AS t2,
--          EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass
--                    AND conname = 'profiles_pkey') AS profiles_pk,
--          to_regprocedure('public.set_updated_at()') IS NOT NULL AS trigger_fn,
--          (SELECT array_agg(rolname::text ORDER BY rolname) FROM pg_roles
--            WHERE rolname IN ('anon', 'authenticated', 'service_role')) AS roles,
--          current_setting('server_version_num')::int >= 130000 AS pg13;
-- Rollback (DROPS EVERY TICKET AND MESSAGE: export them first; only before customers use the Support page):
--   DROP TABLE IF EXISTS public.support_ticket_messages;
--   DROP TABLE IF EXISTS public.support_tickets;

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.support_tickets (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id     text NOT NULL REFERENCES public.profiles(user_id) ON DELETE CASCADE,
    portal      text NOT NULL DEFAULT 'llm',
    subject     text NOT NULL,
    category    text NOT NULL,
    status      text NOT NULL DEFAULT 'open',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT support_tickets_portal_check
        CHECK (portal IN ('llm')),
    CONSTRAINT support_tickets_subject_check
        CHECK (length(subject) BETWEEN 3 AND 200),
    CONSTRAINT support_tickets_category_check
        CHECK (category IN ('billing', 'api_keys', 'models', 'playground', 'account', 'other')),
    CONSTRAINT support_tickets_status_check
        CHECK (status IN ('open', 'in_progress', 'resolved', 'closed'))
);

CREATE TABLE IF NOT EXISTS public.support_ticket_messages (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    ticket_id    uuid NOT NULL REFERENCES public.support_tickets(id) ON DELETE CASCADE,
    author_type  text NOT NULL,
    author_id    text NOT NULL,
    body         text NOT NULL,
    created_at   timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT support_ticket_messages_author_type_check
        CHECK (author_type IN ('customer', 'admin')),
    CONSTRAINT support_ticket_messages_author_id_check
        CHECK (length(author_id) BETWEEN 1 AND 128),
    CONSTRAINT support_ticket_messages_body_check
        CHECK (length(body) BETWEEN 1 AND 5000)
);

DO $migration$
BEGIN
  -- IF NOT EXISTS must not hide a different table of the same name: refuse anything but these exact column lists.
  IF (SELECT string_agg(column_name || ' ' || data_type
                        || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END, ', ' ORDER BY ordinal_position)
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'support_tickets')
     IS DISTINCT FROM
     'id uuid not null, user_id text not null, portal text not null, subject text not null, category text not null, '
     'status text not null, created_at timestamp with time zone not null, updated_at timestamp with time zone not null' THEN
    RAISE EXCEPTION 'public.support_tickets exists with a different column list; not changed';
  END IF;
  IF (SELECT string_agg(column_name || ' ' || data_type
                        || CASE WHEN is_nullable = 'NO' THEN ' not null' ELSE '' END, ', ' ORDER BY ordinal_position)
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'support_ticket_messages')
     IS DISTINCT FROM
     'id uuid not null, ticket_id uuid not null, author_type text not null, author_id text not null, '
     'body text not null, created_at timestamp with time zone not null' THEN
    RAISE EXCEPTION 'public.support_ticket_messages exists with a different column list; not changed';
  END IF;
END
$migration$;

CREATE INDEX IF NOT EXISTS idx_support_tickets_user_created
    ON public.support_tickets (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_tickets_status_updated
    ON public.support_tickets (status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_support_ticket_messages_ticket_created
    ON public.support_ticket_messages (ticket_id, created_at);

DROP TRIGGER IF EXISTS trg_support_tickets_updated_at ON public.support_tickets;
CREATE TRIGGER trg_support_tickets_updated_at BEFORE UPDATE ON public.support_tickets
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.support_ticket_messages ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.support_tickets, public.support_ticket_messages FROM PUBLIC;
DO $migration$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.support_tickets, public.support_ticket_messages FROM %I', r);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.support_tickets TO service_role;
    GRANT SELECT, INSERT ON TABLE public.support_ticket_messages TO service_role;
  END IF;
END
$migration$;

COMMIT;
