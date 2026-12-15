-- 025: wallet reservations (hold -> settle actual cost -> release the rest), atomic and idempotent.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database), approved 2026-12-12.
-- Needs 024 (balance floor, append-only ledger). Naming: checks end in _valid, indexes do not match idx_*_fk, so 022's
-- marker is unaffected. Additive: two new tables and five functions; nothing existing changes.
-- Nothing calls these functions yet: no customer is charged until the application (LLM inference: Sahith; wallet
-- service: Maanya) is changed to use them and real charging is approved.
--
-- A. wallet_reservations: one row per hold. (user_id, reference) is unique, so retrying a reservation with the same
--    reference returns the first one instead of holding twice. status: held -> settled | released | expired, and a
--    finished row is frozen (trigger). Amounts are INR in whole paise, like wallets.balance.
-- B. wallet_reservation_events: append-only audit trail, one row per reserved / settled / released / expired step,
--    with the amount and the available balance after it. Settlement also writes the ledger row (wallet_transactions,
--    usage_charge / debit, idempotency_key 'reservation:<id>:settle'), which the event references.
-- C. Functions (only service_role and the database owner may execute them; SECURITY DEFINER with an empty search_path):
--      wallet_available_balance(user)                balance minus active holds.
--      wallet_reserve(user, reference, amount, kind, ttl_seconds, metadata)
--          refuses with SQLSTATE IXW01 when balance - holds < amount; IXW05 when the reference was already used with
--          different terms. Holds expire after ttl_seconds (30..86400, default 900).
--      wallet_settle(user, reservation, actual_amount, description)
--          debits the actual amount (0 = charge nothing and release the hold), releases the unused part. An actual
--          amount above the hold is debited only if the wallet covers it (balance minus other holds), else IXW01 and
--          the hold stays. Repeating a settle with the same amount returns the first result; a different amount IXW03.
--          IXW02 = unknown reservation (or another user's), IXW04 = the hold expired before settlement.
--      wallet_release(user, reservation, reason)  releases a hold (inference failed before it started). Idempotent.
--      wallet_expire_reservations(limit)            marks holds past expires_at as expired; returns how many.
--    Every function locks the wallet row first (FOR UPDATE), then the reservation, so concurrent calls on one wallet
--    are serialised and cannot deadlock; the 024 check keeps the balance >= 0 whatever happens.
--    Note: process_wallet_debit (backend/notifications/service.py) does not know about holds; until it checks
--    wallet_available_balance, a direct debit can spend held money and the later settle is refused with IXW01.
-- D. Rollback (only if needed, and only while no reservation was settled, because the ledger keeps those debits):
--    DROP FUNCTION the five functions; DROP TABLE public.wallet_reservation_events, public.wallet_reservations;
--    DROP FUNCTION public.wallet_reservations_guard(), public.wallet_reservation_events_guard().
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.wallet_reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id character varying(128) NOT NULL REFERENCES public.wallets (user_id) ON DELETE RESTRICT,
  reference text NOT NULL,
  kind text NOT NULL,
  amount numeric(14, 2) NOT NULL,
  currency character(3) NOT NULL DEFAULT 'INR',
  status text NOT NULL DEFAULT 'held',
  settled_amount numeric(14, 2),
  released_amount numeric(14, 2),
  settlement_transaction_id uuid REFERENCES public.wallet_transactions (id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  released_at timestamptz,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT wallet_reservations_user_reference_key UNIQUE (user_id, reference),
  CONSTRAINT wallet_reservations_reference_valid CHECK (length(reference) BETWEEN 1 AND 200),
  CONSTRAINT wallet_reservations_kind_valid CHECK (kind IN ('llm_inference', 'gpu_runtime', 'other')),
  CONSTRAINT wallet_reservations_amount_valid CHECK (amount > 0 AND amount <> 'NaN'::numeric),
  CONSTRAINT wallet_reservations_currency_valid CHECK (currency = 'INR'),
  CONSTRAINT wallet_reservations_amounts_valid CHECK (
    (settled_amount IS NULL OR (settled_amount > 0 AND settled_amount <> 'NaN'::numeric))
    AND (released_amount IS NULL OR (released_amount >= 0 AND released_amount <= amount AND released_amount <> 'NaN'::numeric))),
  CONSTRAINT wallet_reservations_state_valid CHECK (
    (status = 'held' AND settled_amount IS NULL AND released_amount IS NULL AND settled_at IS NULL
       AND released_at IS NULL AND settlement_transaction_id IS NULL)
    OR (status = 'settled' AND settled_amount IS NOT NULL AND released_amount = greatest(amount - settled_amount, 0)
       AND settled_at IS NOT NULL AND settlement_transaction_id IS NOT NULL)
    OR (status IN ('released', 'expired') AND settled_amount IS NULL AND released_amount = amount
       AND released_at IS NOT NULL AND settlement_transaction_id IS NULL)),
  CONSTRAINT wallet_reservations_expiry_valid CHECK (expires_at > created_at)
);
CREATE INDEX IF NOT EXISTS wallet_reservations_held_idx ON public.wallet_reservations (user_id) WHERE status = 'held';
CREATE INDEX IF NOT EXISTS wallet_reservations_expiry_idx ON public.wallet_reservations (expires_at) WHERE status = 'held';
CREATE UNIQUE INDEX IF NOT EXISTS wallet_reservations_settlement_tx_key
  ON public.wallet_reservations (settlement_transaction_id) WHERE settlement_transaction_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.wallet_reservation_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  reservation_id uuid NOT NULL REFERENCES public.wallet_reservations (id) ON DELETE RESTRICT,
  user_id character varying(128) NOT NULL,
  event text NOT NULL,
  amount numeric(14, 2) NOT NULL,
  available_after numeric(14, 2),
  wallet_transaction_id uuid REFERENCES public.wallet_transactions (id) ON DELETE RESTRICT,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wallet_reservation_events_event_valid CHECK (event IN ('reserved', 'settled', 'released', 'expired')),
  CONSTRAINT wallet_reservation_events_amount_valid CHECK (amount >= 0 AND amount <> 'NaN'::numeric),
  CONSTRAINT wallet_reservation_events_available_valid CHECK (available_after IS NULL OR available_after <> 'NaN'::numeric),
  CONSTRAINT wallet_reservation_events_reason_valid CHECK (reason IS NULL OR length(reason) <= 500)
);
CREATE INDEX IF NOT EXISTS wallet_reservation_events_reservation_idx ON public.wallet_reservation_events (reservation_id);
CREATE INDEX IF NOT EXISTS wallet_reservation_events_user_time_idx ON public.wallet_reservation_events (user_id, created_at);
CREATE INDEX IF NOT EXISTS wallet_reservation_events_wallet_tx_idx
  ON public.wallet_reservation_events (wallet_transaction_id) WHERE wallet_transaction_id IS NOT NULL;

ALTER TABLE public.wallet_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallet_reservation_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.wallet_reservations, public.wallet_reservation_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.wallet_reservations, public.wallet_reservation_events TO service_role;

-- A finished reservation is frozen; a held one may only move to a finished state. Identity and amount never change.
CREATE OR REPLACE FUNCTION public.wallet_reservations_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['status', 'settled_amount', 'released_amount', 'settlement_transaction_id', 'settled_at', 'released_at'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'held' THEN
      RAISE EXCEPTION 'reservation % is % and cannot change', OLD.id, OLD.status USING ERRCODE = 'IXW03';
    END IF;
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
      RAISE EXCEPTION 'only the outcome of a reservation may change' USING ERRCODE = 'IXL01';
    END IF;
    RETURN NEW;
  END IF;
  IF coalesce(current_setting('inferxe.ledger_maintenance', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'reservations cannot be deleted' USING ERRCODE = 'IXL04';
END
$$;

CREATE OR REPLACE FUNCTION public.wallet_reservation_events_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  IF TG_OP <> 'UPDATE' AND coalesce(current_setting('inferxe.ledger_maintenance', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'reservation events are append-only' USING ERRCODE = 'IXL01';
END
$$;

CREATE OR REPLACE TRIGGER wallet_reservations_guard
  BEFORE UPDATE OR DELETE ON public.wallet_reservations FOR EACH ROW EXECUTE FUNCTION public.wallet_reservations_guard();
CREATE OR REPLACE TRIGGER wallet_reservations_no_truncate
  BEFORE TRUNCATE ON public.wallet_reservations FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_reservations_guard();
CREATE OR REPLACE TRIGGER wallet_reservation_events_append_only
  BEFORE UPDATE OR DELETE ON public.wallet_reservation_events FOR EACH ROW EXECUTE FUNCTION public.wallet_reservation_events_guard();
CREATE OR REPLACE TRIGGER wallet_reservation_events_no_truncate
  BEFORE TRUNCATE ON public.wallet_reservation_events FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_reservation_events_guard();

CREATE OR REPLACE FUNCTION public.wallet_available_balance(p_user_id text)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce((SELECT w.balance FROM public.wallets w WHERE w.user_id = p_user_id), 0)
       - coalesce((SELECT sum(r.amount) FROM public.wallet_reservations r WHERE r.user_id = p_user_id AND r.status = 'held'), 0)
$$;

-- The wallets.updated_at column is text in the app's ISO format (backend/notifications/service.py now_iso()).
CREATE OR REPLACE FUNCTION public.wallet_reserve(
  p_user_id text, p_reference text, p_amount numeric, p_kind text DEFAULT 'llm_inference',
  p_ttl_seconds integer DEFAULT 900, p_metadata jsonb DEFAULT '{}'::jsonb)
RETURNS TABLE (reservation_id uuid, status text, amount numeric, expires_at timestamptz, available_after numeric, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_balance numeric;
  v_held numeric;
  v_existing public.wallet_reservations%ROWTYPE;
  v_id uuid;
  v_expires timestamptz;
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'a user id is required' USING ERRCODE = '22023';
  END IF;
  IF p_reference IS NULL OR length(p_reference) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a reference of 1..200 characters is required' USING ERRCODE = '22023';
  END IF;
  IF p_amount IS NULL OR p_amount = 'NaN'::numeric OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN
    RAISE EXCEPTION 'the amount must be positive and in whole paise' USING ERRCODE = '22023';
  END IF;
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 30 AND 86400 THEN
    RAISE EXCEPTION 'ttl_seconds must be 30..86400' USING ERRCODE = '22023';
  END IF;
  p_amount := round(p_amount, 2);  -- same value, paise scale in what is stored and returned

  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;

  SELECT * INTO v_existing FROM public.wallet_reservations r WHERE r.user_id = p_user_id AND r.reference = p_reference;
  IF FOUND THEN
    IF v_existing.amount <> p_amount OR v_existing.kind <> coalesce(p_kind, 'llm_inference') THEN
      RAISE EXCEPTION 'reference % was already reserved with different terms', p_reference USING ERRCODE = 'IXW05';
    END IF;
    RETURN QUERY SELECT v_existing.id, v_existing.status, v_existing.amount, v_existing.expires_at,
                        public.wallet_available_balance(p_user_id), false;
    RETURN;
  END IF;

  SELECT coalesce(sum(r.amount), 0) INTO v_held FROM public.wallet_reservations r WHERE r.user_id = p_user_id AND r.status = 'held';
  IF v_balance IS NULL OR v_balance - v_held < p_amount THEN
    RAISE EXCEPTION 'insufficient wallet balance' USING ERRCODE = 'IXW01',
      DETAIL = format('available %s, requested %s', coalesce(v_balance - v_held, 0), p_amount);
  END IF;

  v_expires := now() + make_interval(secs => p_ttl_seconds);
  INSERT INTO public.wallet_reservations (user_id, reference, kind, amount, expires_at, metadata)
  VALUES (p_user_id, p_reference, coalesce(p_kind, 'llm_inference'), p_amount, v_expires, coalesce(p_metadata, '{}'::jsonb))
  RETURNING id INTO v_id;
  INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after)
  VALUES (v_id, p_user_id, 'reserved', p_amount, v_balance - v_held - p_amount);
  RETURN QUERY SELECT v_id, 'held'::text, p_amount, v_expires, v_balance - v_held - p_amount, true;
END
$$;

CREATE OR REPLACE FUNCTION public.wallet_settle(
  p_user_id text, p_reservation_id uuid, p_actual_amount numeric, p_description text DEFAULT NULL)
RETURNS TABLE (reservation_id uuid, status text, settled_amount numeric, released_amount numeric, transaction_id uuid, balance_after numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_balance numeric;
  v_res public.wallet_reservations%ROWTYPE;
  v_other numeric;
  v_new numeric;
  v_released numeric;
  v_tx uuid;
  v_now text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"');
BEGIN
  IF p_actual_amount IS NULL OR p_actual_amount = 'NaN'::numeric OR p_actual_amount < 0
     OR p_actual_amount <> round(p_actual_amount, 2) THEN
    RAISE EXCEPTION 'the actual amount must be zero or positive and in whole paise' USING ERRCODE = '22023';
  END IF;
  IF p_description IS NOT NULL AND length(p_description) > 500 THEN
    RAISE EXCEPTION 'description too long' USING ERRCODE = '22023';
  END IF;
  p_actual_amount := round(p_actual_amount, 2);  -- same value, paise scale in what is stored and returned

  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;
  SELECT * INTO v_res FROM public.wallet_reservations r WHERE r.id = p_reservation_id AND r.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation not found' USING ERRCODE = 'IXW02';
  END IF;

  IF v_res.status = 'settled' THEN
    IF v_res.settled_amount = p_actual_amount THEN
      RETURN QUERY SELECT v_res.id, v_res.status, v_res.settled_amount, v_res.released_amount, v_res.settlement_transaction_id, v_balance;
      RETURN;
    END IF;
    RAISE EXCEPTION 'reservation was already settled for %', v_res.settled_amount USING ERRCODE = 'IXW03';
  END IF;
  IF v_res.status = 'released' AND p_actual_amount = 0 THEN
    RETURN QUERY SELECT v_res.id, v_res.status, NULL::numeric, v_res.released_amount, NULL::uuid, v_balance;
    RETURN;
  END IF;
  IF v_res.status = 'expired' THEN
    RAISE EXCEPTION 'reservation expired before settlement' USING ERRCODE = 'IXW04';
  END IF;
  IF v_res.status <> 'held' THEN
    RAISE EXCEPTION 'reservation is %', v_res.status USING ERRCODE = 'IXW03';
  END IF;

  IF p_actual_amount = 0 THEN
    UPDATE public.wallet_reservations r SET status = 'released', released_amount = r.amount, released_at = now() WHERE r.id = v_res.id;
    INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, reason)
    VALUES (v_res.id, p_user_id, 'released', v_res.amount, public.wallet_available_balance(p_user_id), 'settled with nothing to charge');
    RETURN QUERY SELECT v_res.id, 'released'::text, NULL::numeric, v_res.amount, NULL::uuid, v_balance;
    RETURN;
  END IF;

  SELECT coalesce(sum(r.amount), 0) INTO v_other FROM public.wallet_reservations r
   WHERE r.user_id = p_user_id AND r.status = 'held' AND r.id <> v_res.id;
  IF v_balance < p_actual_amount OR (p_actual_amount > v_res.amount AND v_balance - v_other < p_actual_amount) THEN
    RAISE EXCEPTION 'insufficient wallet balance for the actual cost' USING ERRCODE = 'IXW01',
      DETAIL = format('balance %s, other holds %s, actual %s', v_balance, v_other, p_actual_amount);
  END IF;

  v_new := v_balance - p_actual_amount;
  UPDATE public.wallets w SET balance = v_new, updated_at = v_now WHERE w.user_id = p_user_id;
  INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, currency, status, description,
                                          balance_after, idempotency_key, source, updated_at)
  VALUES (p_user_id, 'usage_charge', 'debit', p_actual_amount, 'INR', 'completed',
          coalesce(p_description, format('Usage charge (%s reservation %s)', v_res.kind, v_res.reference)),
          v_new, 'reservation:' || v_res.id::text || ':settle', 'reservation', v_now)
  RETURNING id INTO v_tx;
  v_released := greatest(v_res.amount - p_actual_amount, 0.00);
  UPDATE public.wallet_reservations r
     SET status = 'settled', settled_amount = p_actual_amount, released_amount = v_released,
         settled_at = now(), settlement_transaction_id = v_tx
   WHERE r.id = v_res.id;
  INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, wallet_transaction_id)
  VALUES (v_res.id, p_user_id, 'settled', p_actual_amount, v_new - v_other, v_tx);
  IF v_released > 0 THEN
    INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, reason)
    VALUES (v_res.id, p_user_id, 'released', v_released, v_new - v_other, 'unused part of the reservation');
  END IF;
  RETURN QUERY SELECT v_res.id, 'settled'::text, p_actual_amount, v_released, v_tx, v_new;
END
$$;

CREATE OR REPLACE FUNCTION public.wallet_release(p_user_id text, p_reservation_id uuid, p_reason text DEFAULT NULL)
RETURNS TABLE (reservation_id uuid, status text, released_amount numeric, available_after numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_res public.wallet_reservations%ROWTYPE;
BEGIN
  IF p_reason IS NOT NULL AND length(p_reason) > 500 THEN
    RAISE EXCEPTION 'reason too long' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;
  SELECT * INTO v_res FROM public.wallet_reservations r WHERE r.id = p_reservation_id AND r.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation not found' USING ERRCODE = 'IXW02';
  END IF;
  IF v_res.status IN ('released', 'expired') THEN
    RETURN QUERY SELECT v_res.id, v_res.status, v_res.released_amount, public.wallet_available_balance(p_user_id);
    RETURN;
  END IF;
  IF v_res.status <> 'held' THEN
    RAISE EXCEPTION 'reservation was already settled' USING ERRCODE = 'IXW03';
  END IF;
  UPDATE public.wallet_reservations r SET status = 'released', released_amount = r.amount, released_at = now() WHERE r.id = v_res.id;
  INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, reason)
  VALUES (v_res.id, p_user_id, 'released', v_res.amount, public.wallet_available_balance(p_user_id), p_reason);
  RETURN QUERY SELECT v_res.id, 'released'::text, v_res.amount, public.wallet_available_balance(p_user_id);
END
$$;

CREATE OR REPLACE FUNCTION public.wallet_expire_reservations(p_limit integer DEFAULT 500)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row record;
  v_amount numeric;
  v_count integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'limit must be 1..10000' USING ERRCODE = '22023';
  END IF;
  FOR v_row IN SELECT r.id, r.user_id FROM public.wallet_reservations r
                WHERE r.status = 'held' AND r.expires_at < now() ORDER BY r.expires_at LIMIT p_limit LOOP
    PERFORM 1 FROM public.wallets w WHERE w.user_id = v_row.user_id FOR UPDATE;
    UPDATE public.wallet_reservations r SET status = 'expired', released_amount = r.amount, released_at = now()
     WHERE r.id = v_row.id AND r.status = 'held' AND r.expires_at < now()
    RETURNING r.amount INTO v_amount;
    IF FOUND THEN
      INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, reason)
      VALUES (v_row.id, v_row.user_id, 'expired', v_amount, public.wallet_available_balance(v_row.user_id), 'hold expired');
      v_count := v_count + 1;
    END IF;
  END LOOP;
  RETURN v_count;
END
$$;

REVOKE ALL ON FUNCTION public.wallet_reservations_guard(), public.wallet_reservation_events_guard(),
  public.wallet_available_balance(text),
  public.wallet_reserve(text, text, numeric, text, integer, jsonb),
  public.wallet_settle(text, uuid, numeric, text),
  public.wallet_release(text, uuid, text),
  public.wallet_expire_reservations(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wallet_available_balance(text),
  public.wallet_reserve(text, text, numeric, text, integer, jsonb),
  public.wallet_settle(text, uuid, numeric, text),
  public.wallet_release(text, uuid, text),
  public.wallet_expire_reservations(integer) TO service_role;

COMMIT;
