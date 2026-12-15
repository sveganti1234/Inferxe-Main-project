-- 030: LLM request billing links (request -> wallet reservation, request -> ledger debit), per-user client request
-- ids, and the statuses 'interrupted' and 'not_started'.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database). Authorized 2026-12-12 for writing, local tests and a
-- rehearsal on a restored copy only; applying it to any live database needs a separate approval.
-- Needs 023 (attempt_no, request_group_id) and 025 (wallet_reservations, which needs 024). Naming: checks end in
-- _valid, indexes are not idx_*_fk, so 022's marker is unaffected. Additive: three nullable columns, existing rows keep
-- NULL; the status list only gains values. Nothing here charges anyone and no charging policy is decided: whether an
-- interrupted request is charged, and how much, stays with the application and the business owner.
--
-- A. inference_requests.client_request_id: an id the caller sends with a request (text, 1-128 characters, no control
--    characters). Unique per user and attempt: (user_id, client_request_id, coalesce(attempt_no, 1)) WHERE
--    client_request_id IS NOT NULL, so a client retry of the same request cannot be recorded (and billed) twice,
--    while the failover attempts of one call (attempt_no 1, 2, ...) still each get their row. Rows without the id
--    (all current code) are unaffected.
-- B. inference_requests.reservation_id -> wallet_reservations(id) ON DELETE RESTRICT (reservations are never deleted;
--    025). Not unique: the failover attempts of one call share one hold.
-- C. inference_requests.wallet_transaction_id -> wallet_transactions(id) ON DELETE RESTRICT; unique when set: one
--    ledger debit is the charge of one request row.
-- D. Status: 'pending', 'success', 'failed' (unchanged) plus 'interrupted' (started, ended early, e.g. a dropped
--    stream; tokens so far may be recorded) and 'not_started' (failed before the provider received it). A
--    not_started request has no ledger debit (check). The constraint keeps its name, inference_requests_status_check.
-- E. Trigger inference_requests_billing_links (BEFORE INSERT or UPDATE OF reservation_id, wallet_transaction_id):
--    the hold and the debit must belong to the request's user (IXR01, IXR02); the debit must be a usage_charge debit
--    (IXR02); if the hold is settled, its settlement debit is the request's debit (IXR03); a link, once set, cannot be
--    changed to a different hold or debit, only stay (IXR04).
-- F. Rollback (only if needed, and only while no row uses 'interrupted' or 'not_started', or the old status check
--    fails): DROP TRIGGER inference_requests_billing_links ON public.inference_requests; DROP FUNCTION
--    public.inference_requests_billing_links(); DROP INDEX public.inference_requests_client_request_key,
--    public.inference_requests_reservation_idx, public.inference_requests_wallet_transaction_key; ALTER TABLE
--    public.inference_requests DROP CONSTRAINT inference_requests_not_started_unbilled_valid, DROP CONSTRAINT
--    inference_requests_client_request_id_valid, DROP CONSTRAINT inference_requests_reservation_id_fkey, DROP
--    CONSTRAINT inference_requests_wallet_transaction_id_fkey, DROP CONSTRAINT inference_requests_status_check, ADD
--    CONSTRAINT inference_requests_status_check CHECK (status = ANY (ARRAY['pending', 'success', 'failed'])), DROP
--    COLUMN client_request_id, DROP COLUMN reservation_id, DROP COLUMN wallet_transaction_id.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.inference_requests
  ADD COLUMN IF NOT EXISTS client_request_id text,
  ADD COLUMN IF NOT EXISTS reservation_id uuid,
  ADD COLUMN IF NOT EXISTS wallet_transaction_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass
                 AND conname = 'inference_requests_client_request_id_valid') THEN
    ALTER TABLE public.inference_requests ADD CONSTRAINT inference_requests_client_request_id_valid CHECK (
      client_request_id IS NULL OR (length(client_request_id) BETWEEN 1 AND 128 AND client_request_id !~ '[[:cntrl:]]')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass
                 AND conname = 'inference_requests_reservation_id_fkey') THEN
    ALTER TABLE public.inference_requests ADD CONSTRAINT inference_requests_reservation_id_fkey
      FOREIGN KEY (reservation_id) REFERENCES public.wallet_reservations (id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass
                 AND conname = 'inference_requests_wallet_transaction_id_fkey') THEN
    ALTER TABLE public.inference_requests ADD CONSTRAINT inference_requests_wallet_transaction_id_fkey
      FOREIGN KEY (wallet_transaction_id) REFERENCES public.wallet_transactions (id) ON DELETE RESTRICT NOT VALID;
  END IF;
  -- The status list only grows, so every existing row still passes; replaced in place under the same name.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass
                 AND conname = 'inference_requests_status_check' AND pg_get_constraintdef(oid) LIKE '%not_started%') THEN
    ALTER TABLE public.inference_requests DROP CONSTRAINT IF EXISTS inference_requests_status_check;
    ALTER TABLE public.inference_requests ADD CONSTRAINT inference_requests_status_check
      CHECK (status = ANY (ARRAY['pending', 'success', 'failed', 'interrupted', 'not_started'])) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass
                 AND conname = 'inference_requests_not_started_unbilled_valid') THEN
    ALTER TABLE public.inference_requests ADD CONSTRAINT inference_requests_not_started_unbilled_valid
      CHECK (status <> 'not_started' OR wallet_transaction_id IS NULL) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.inference_requests VALIDATE CONSTRAINT inference_requests_client_request_id_valid;
ALTER TABLE public.inference_requests VALIDATE CONSTRAINT inference_requests_reservation_id_fkey;
ALTER TABLE public.inference_requests VALIDATE CONSTRAINT inference_requests_wallet_transaction_id_fkey;
ALTER TABLE public.inference_requests VALIDATE CONSTRAINT inference_requests_status_check;
ALTER TABLE public.inference_requests VALIDATE CONSTRAINT inference_requests_not_started_unbilled_valid;

CREATE UNIQUE INDEX IF NOT EXISTS inference_requests_client_request_key
  ON public.inference_requests (user_id, client_request_id, (coalesce(attempt_no, 1))) WHERE client_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS inference_requests_reservation_idx
  ON public.inference_requests (reservation_id) WHERE reservation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS inference_requests_wallet_transaction_key
  ON public.inference_requests (wallet_transaction_id) WHERE wallet_transaction_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.inference_requests_billing_links()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  r record;
  t record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reservation_id IS NOT NULL AND NEW.reservation_id IS DISTINCT FROM OLD.reservation_id THEN
      RAISE EXCEPTION 'inference request % is already linked to reservation %', OLD.id, OLD.reservation_id USING ERRCODE = 'IXR04';
    END IF;
    IF OLD.wallet_transaction_id IS NOT NULL AND NEW.wallet_transaction_id IS DISTINCT FROM OLD.wallet_transaction_id THEN
      RAISE EXCEPTION 'inference request % is already linked to ledger row %', OLD.id, OLD.wallet_transaction_id USING ERRCODE = 'IXR04';
    END IF;
  END IF;
  IF NEW.reservation_id IS NOT NULL THEN
    SELECT w.user_id, w.settlement_transaction_id INTO r FROM public.wallet_reservations w WHERE w.id = NEW.reservation_id;
    IF FOUND AND r.user_id IS DISTINCT FROM NEW.user_id THEN
      RAISE EXCEPTION 'reservation % belongs to another user', NEW.reservation_id USING ERRCODE = 'IXR01';
    END IF;
    IF FOUND AND r.settlement_transaction_id IS NOT NULL AND NEW.wallet_transaction_id IS NOT NULL
       AND r.settlement_transaction_id <> NEW.wallet_transaction_id THEN
      RAISE EXCEPTION 'reservation % was settled by ledger row %, not %', NEW.reservation_id, r.settlement_transaction_id,
        NEW.wallet_transaction_id USING ERRCODE = 'IXR03';
    END IF;
  END IF;
  IF NEW.wallet_transaction_id IS NOT NULL THEN
    SELECT x.user_id, x.direction, x.transaction_type INTO t FROM public.wallet_transactions x WHERE x.id = NEW.wallet_transaction_id;
    IF FOUND AND (t.user_id IS DISTINCT FROM NEW.user_id OR t.direction <> 'debit' OR t.transaction_type <> 'usage_charge') THEN
      RAISE EXCEPTION 'ledger row % is not a usage_charge debit of this user', NEW.wallet_transaction_id USING ERRCODE = 'IXR02';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.inference_requests_billing_links() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER inference_requests_billing_links
  BEFORE INSERT OR UPDATE OF reservation_id, wallet_transaction_id ON public.inference_requests
  FOR EACH ROW EXECUTE FUNCTION public.inference_requests_billing_links();

COMMIT;
