-- 037: LLM settlement source ('llm_inference'), transaction_reference, and persistent sub-paisa accounting
--
-- STATUS: PROPOSED, NOT APPLIED (draft only — do NOT apply to live Supabase without DB owner approval).
-- Depends on: 025_wallet_reservations.sql, 032_wallet_hold_protection.sql
--
-- What this changes:
--   1. Updates public.wallet_settle so reservations with kind='llm_inference' record:
--        transaction_type = 'usage_charge'
--        source = 'llm_inference'  (other kinds keep 'reservation')
--        transaction_reference = 'reservation:' || v_res.id::text || ':settle'
--   2. Adds persistent, Postgres-backed sub-paisa accumulation tables (replacing worker-local RAM):
--        - public.wallet_subpaisa_balances: current sub-paisa remainder [0, 0.01) per user_id
--        - public.wallet_subpaisa_entries:  append-only per-request idempotency ledger keyed by (user_id, request_key)
--   3. Adds public.wallet_settle_llm_usage(user_id, reservation_id, request_key, actual_cost_inr, description)
--      SECURITY DEFINER function that locks wallets -> reservation -> subpaisa balance atomically:
--        - guarantees per-request idempotency across retries and server restarts
--        - settles whole paise via wallet_settle() (or releases hold cleanly when whole paise = 0)
--        - rejects mismatched replay terms with IXW05
--        - prevents exceeding unheld wallet funds (IXW01) when accumulated cost > reservation amount.
--
-- Safe to re-run.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT to_regclass('public.wallet_subpaisa_balances');   -- NULL before 037
-- SELECT to_regclass('public.wallet_subpaisa_entries');    -- NULL before 037

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.wallet_subpaisa_balances (
  user_id character varying(128) NOT NULL,
  pending_inr numeric(18,8) NOT NULL DEFAULT 0,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT wallet_subpaisa_balances_pkey PRIMARY KEY (user_id),
  CONSTRAINT wallet_subpaisa_balances_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.wallets(user_id) ON DELETE RESTRICT,
  CONSTRAINT wallet_subpaisa_balances_pending_valid CHECK (((pending_inr >= (0)::numeric) AND (pending_inr < 0.01) AND (pending_inr <> 'NaN'::numeric)))
);

CREATE TABLE IF NOT EXISTS public.wallet_subpaisa_entries (
  user_id character varying(128) NOT NULL,
  request_key text NOT NULL,
  reservation_id uuid NOT NULL,
  request_cost_inr numeric(18,8) NOT NULL,
  total_pending_before numeric(18,8) NOT NULL,
  settled_paise numeric(14,2) NOT NULL,
  pending_after numeric(18,8) NOT NULL,
  wallet_transaction_id uuid,
  settlement_status text NOT NULL,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT wallet_subpaisa_entries_pkey PRIMARY KEY (user_id, request_key),
  CONSTRAINT wallet_subpaisa_entries_request_key_valid CHECK (((length(request_key) >= 1) AND (length(request_key) <= 200))),
  CONSTRAINT wallet_subpaisa_entries_cost_valid CHECK (((request_cost_inr >= (0)::numeric) AND (request_cost_inr <> 'NaN'::numeric))),
  CONSTRAINT wallet_subpaisa_entries_before_valid CHECK (((total_pending_before >= (0)::numeric) AND (total_pending_before < 0.01) AND (total_pending_before <> 'NaN'::numeric))),
  CONSTRAINT wallet_subpaisa_entries_settled_valid CHECK (((settled_paise >= (0)::numeric) AND (settled_paise = round(settled_paise, 2)) AND (settled_paise <> 'NaN'::numeric))),
  CONSTRAINT wallet_subpaisa_entries_after_valid CHECK (((pending_after >= (0)::numeric) AND (pending_after < 0.01) AND (pending_after <> 'NaN'::numeric))),
  CONSTRAINT wallet_subpaisa_entries_status_valid CHECK ((settlement_status = ANY (ARRAY['settled'::text, 'deferred'::text]))),
  CONSTRAINT wallet_subpaisa_entries_tx_consistent CHECK ((((settlement_status = 'settled'::text) AND (settled_paise > (0)::numeric) AND (wallet_transaction_id IS NOT NULL)) OR ((settlement_status = 'deferred'::text) AND (settled_paise = (0)::numeric) AND (wallet_transaction_id IS NULL)))),
  CONSTRAINT wallet_subpaisa_entries_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.wallets(user_id) ON DELETE RESTRICT,
  CONSTRAINT wallet_subpaisa_entries_reservation_id_fkey FOREIGN KEY (reservation_id) REFERENCES public.wallet_reservations(id) ON DELETE RESTRICT,
  CONSTRAINT wallet_subpaisa_entries_wallet_tx_fkey FOREIGN KEY (wallet_transaction_id) REFERENCES public.wallet_transactions(id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS wallet_subpaisa_entries_reservation_key
  ON public.wallet_subpaisa_entries USING btree (reservation_id);

CREATE INDEX IF NOT EXISTS wallet_subpaisa_entries_user_created_idx
  ON public.wallet_subpaisa_entries USING btree (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS wallet_subpaisa_entries_wallet_tx_idx
  ON public.wallet_subpaisa_entries USING btree (wallet_transaction_id);

CREATE OR REPLACE FUNCTION public.wallet_subpaisa_entries_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP <> 'UPDATE' AND coalesce(current_setting('inferxe.ledger_maintenance', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'wallet_subpaisa_entries is append-only' USING ERRCODE = 'IXL01';
END
$function$;

REVOKE ALL ON FUNCTION public.wallet_subpaisa_entries_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS wallet_subpaisa_entries_append_only ON public.wallet_subpaisa_entries;
CREATE TRIGGER wallet_subpaisa_entries_append_only
  BEFORE DELETE OR UPDATE ON public.wallet_subpaisa_entries
  FOR EACH ROW EXECUTE FUNCTION public.wallet_subpaisa_entries_guard();

DROP TRIGGER IF EXISTS wallet_subpaisa_entries_no_truncate ON public.wallet_subpaisa_entries;
CREATE TRIGGER wallet_subpaisa_entries_no_truncate
  BEFORE TRUNCATE ON public.wallet_subpaisa_entries
  FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_subpaisa_entries_guard();

ALTER TABLE public.wallet_subpaisa_balances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.wallet_subpaisa_entries ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.wallet_subpaisa_balances, public.wallet_subpaisa_entries FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.wallet_subpaisa_balances, public.wallet_subpaisa_entries TO service_role;

-- Update wallet_settle to write source='llm_inference' for llm_inference reservations
-- and set transaction_reference = 'reservation:' || v_res.id::text || ':settle'.
CREATE OR REPLACE FUNCTION public.wallet_settle(
  p_user_id text,
  p_reservation_id uuid,
  p_actual_amount numeric,
  p_description text DEFAULT NULL::text
)
 RETURNS TABLE(reservation_id uuid, status text, settled_amount numeric, released_amount numeric, transaction_id uuid, balance_after numeric)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_balance numeric;
  v_res public.wallet_reservations%ROWTYPE;
  v_other numeric;
  v_new numeric;
  v_released numeric;
  v_tx uuid;
  v_source character varying(32);
  v_tx_ref text;
  v_now text := to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"+00:00"');
BEGIN
  IF p_actual_amount IS NULL OR p_actual_amount = 'NaN'::numeric OR p_actual_amount < 0
     OR p_actual_amount <> round(p_actual_amount, 2) THEN
    RAISE EXCEPTION 'the actual amount must be zero or positive and in whole paise' USING ERRCODE = '22023';
  END IF;
  IF p_description IS NOT NULL AND length(p_description) > 500 THEN
    RAISE EXCEPTION 'description too long' USING ERRCODE = '22023';
  END IF;
  p_actual_amount := round(p_actual_amount, 2);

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
  v_source := CASE WHEN v_res.kind = 'llm_inference' THEN 'llm_inference' ELSE 'reservation' END;
  v_tx_ref := 'reservation:' || v_res.id::text || ':settle';

  UPDATE public.wallets w SET balance = v_new, updated_at = v_now WHERE w.user_id = p_user_id;
  INSERT INTO public.wallet_transactions (user_id, transaction_type, direction, amount, currency, status, description,
                                          balance_after, idempotency_key, transaction_reference, source, updated_at)
  VALUES (p_user_id, 'usage_charge', 'debit', p_actual_amount, 'INR', 'completed',
          coalesce(p_description, format('Usage charge (%s reservation %s)', v_res.kind, v_res.reference)),
          v_new, v_tx_ref, v_tx_ref, v_source, v_now)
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
$function$;

CREATE OR REPLACE FUNCTION public.wallet_settle_llm_usage(
  p_user_id text,
  p_reservation_id uuid,
  p_request_key text,
  p_actual_cost_inr numeric,
  p_description text DEFAULT NULL::text
)
 RETURNS TABLE(
   reservation_id uuid,
   status text,
   request_cost_inr numeric,
   settled_amount numeric,
   released_amount numeric,
   pending_after numeric,
   transaction_id uuid,
   balance_after numeric,
   idempotent_replay boolean
 )
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
DECLARE
  v_cost numeric(18,8);
  v_balance numeric;
  v_res public.wallet_reservations%ROWTYPE;
  v_entry public.wallet_subpaisa_entries%ROWTYPE;
  v_pending_before numeric(18,8);
  v_total numeric(18,8);
  v_settle_paise numeric(14,2);
  v_pending_after numeric(18,8);
  v_settled record;
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'a user id is required' USING ERRCODE = '22023';
  END IF;
  IF p_reservation_id IS NULL THEN
    RAISE EXCEPTION 'a reservation id is required' USING ERRCODE = '22023';
  END IF;
  IF p_request_key IS NULL OR length(p_request_key) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a request_key of 1..200 characters is required' USING ERRCODE = '22023';
  END IF;
  IF p_actual_cost_inr IS NULL OR p_actual_cost_inr = 'NaN'::numeric OR p_actual_cost_inr < 0 THEN
    RAISE EXCEPTION 'actual_cost_inr must be zero or positive' USING ERRCODE = '22023';
  END IF;
  IF p_description IS NOT NULL AND length(p_description) > 500 THEN
    RAISE EXCEPTION 'description too long' USING ERRCODE = '22023';
  END IF;
  v_cost := round(p_actual_cost_inr, 8);

  -- Lock order matches wallet_reserve/wallet_settle/process_wallet_debit: wallets FIRST
  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'wallet not found for user' USING ERRCODE = 'IXW02';
  END IF;

  SELECT * INTO v_res FROM public.wallet_reservations r
   WHERE r.id = p_reservation_id AND r.user_id = p_user_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation not found' USING ERRCODE = 'IXW02';
  END IF;
  IF v_res.kind <> 'llm_inference' THEN
    RAISE EXCEPTION 'reservation % is kind %, expected llm_inference', v_res.id, v_res.kind USING ERRCODE = '22023';
  END IF;

  -- Per-request idempotency check (safe across retries and process restarts)
  SELECT * INTO v_entry FROM public.wallet_subpaisa_entries e
   WHERE e.user_id = p_user_id AND e.request_key = p_request_key;
  IF FOUND THEN
    IF v_entry.reservation_id <> p_reservation_id OR v_entry.request_cost_inr <> v_cost THEN
      RAISE EXCEPTION 'request_key % was already settled with different terms', p_request_key USING ERRCODE = 'IXW05';
    END IF;
    RETURN QUERY SELECT v_res.id, v_res.status, v_entry.request_cost_inr, v_entry.settled_paise,
                        coalesce(v_res.released_amount, 0.00), v_entry.pending_after,
                        v_entry.wallet_transaction_id, v_balance, true;
    RETURN;
  END IF;

  IF v_res.status = 'expired' THEN
    RAISE EXCEPTION 'reservation expired before settlement' USING ERRCODE = 'IXW04';
  END IF;
  IF v_res.status <> 'held' THEN
    RAISE EXCEPTION 'reservation is already %', v_res.status USING ERRCODE = 'IXW03';
  END IF;

  INSERT INTO public.wallet_subpaisa_balances (user_id, pending_inr)
  VALUES (p_user_id, 0)
  ON CONFLICT (user_id) DO NOTHING;

  SELECT sb.pending_inr INTO v_pending_before
    FROM public.wallet_subpaisa_balances sb
   WHERE sb.user_id = p_user_id
   FOR UPDATE;

  v_total := v_pending_before + v_cost;
  v_settle_paise := trunc(v_total, 2);
  v_pending_after := v_total - v_settle_paise;

  SELECT s.* INTO v_settled
    FROM public.wallet_settle(p_user_id, p_reservation_id, v_settle_paise, p_description) AS s;

  UPDATE public.wallet_subpaisa_balances sb
     SET pending_inr = v_pending_after,
         updated_at = now()
   WHERE sb.user_id = p_user_id;

  INSERT INTO public.wallet_subpaisa_entries (
    user_id, request_key, reservation_id, request_cost_inr,
    total_pending_before, settled_paise, pending_after,
    wallet_transaction_id, settlement_status
  ) VALUES (
    p_user_id, p_request_key, p_reservation_id, v_cost,
    v_pending_before, v_settle_paise, v_pending_after,
    v_settled.transaction_id,
    CASE WHEN v_settled.transaction_id IS NOT NULL THEN 'settled' ELSE 'deferred' END
  );

  RETURN QUERY SELECT v_settled.reservation_id, v_settled.status, v_cost, v_settle_paise,
                      coalesce(v_settled.released_amount, 0.00), v_pending_after,
                      v_settled.transaction_id, v_settled.balance_after, false;
END
$function$;

REVOKE ALL ON FUNCTION public.wallet_settle(text, uuid, numeric, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.wallet_settle_llm_usage(text, uuid, text, numeric, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wallet_settle(text, uuid, numeric, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.wallet_settle_llm_usage(text, uuid, text, numeric, text) TO service_role;

COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT to_regclass('public.wallet_subpaisa_balances') IS NOT NULL;
-- SELECT to_regclass('public.wallet_subpaisa_entries') IS NOT NULL;
-- SELECT to_regprocedure('public.wallet_settle_llm_usage(text,uuid,text,numeric,text)') IS NOT NULL;

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- DROP FUNCTION IF EXISTS public.wallet_settle_llm_usage(text, uuid, text, numeric, text);
-- DROP TRIGGER IF EXISTS wallet_subpaisa_entries_append_only ON public.wallet_subpaisa_entries;
-- DROP TRIGGER IF EXISTS wallet_subpaisa_entries_no_truncate ON public.wallet_subpaisa_entries;
-- DROP FUNCTION IF EXISTS public.wallet_subpaisa_entries_guard();
-- DROP TABLE IF EXISTS public.wallet_subpaisa_entries;
-- DROP TABLE IF EXISTS public.wallet_subpaisa_balances;
-- (Then re-apply 025_wallet_reservations.sql to restore the previous wallet_settle() definition.)
