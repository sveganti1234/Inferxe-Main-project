-- 044: GPU deployment orders as an atomic projection of settlement and release (C2').
--
-- Depends on 038_gpu_prepaid_billing_and_coupons.sql (gpu_settle_reservation, gpu_release_reservation,
-- deployments.order_id, coupon_redemptions). NOT APPLIED ANYWHERE.
--
-- Deployments and wallet reservations own runtime, termination and settlement. The linked order (orders.deployment_id
-- / deployments.order_id) is updated in the same transaction as the money:
--   - gpu_settle_reservation: order 'pending'/'running' -> 'completed'; details gain payment_status, transaction_id,
--     actual_cost, released_hold_amount and settled_at.
--   - gpu_release_reservation: order 'pending'/'running' -> 'cancelled'; details gain payment_status,
--     released_hold_amount, release_reason and released_at.
--   - An order in any other state is left alone (never completed -> cancelled, cancelled -> completed, or a terminal
--     state back to running). Replays are idempotent: an already settled/released reservation projects onto an order
--     that is still open (catch-up for runs settled before this file) and changes nothing otherwise.
--   - Details keys the application already wrote are merged, not replaced (settlement keys win).
-- Lock order (matches the order-cancel path): orders -> wallets -> wallet_reservations -> usage_records ->
-- wallet_transactions -> coupon_redemptions. The order row is locked before the wallet.
-- Trigger orders_deployment_status_guard: a deployment-linked order that reached completed, cancelled, failed or
-- archived never goes back to pending or running (SQLSTATE IXO01). Archive / un-archive stays allowed.
-- The application's own order update (update_linked_order) stays as a fallback; it becomes a no-op for orders this
-- file already projected.
--
-- Signatures, return columns, grants, SECURITY DEFINER and search_path = '' are unchanged from 038, so callers need no
-- change. The ledger row's order_id is now the resolved linked order when the caller passes none.
--
-- Idempotency: CREATE OR REPLACE for every function and the trigger. One transaction; lock_timeout 5s.
--
-- Rollback (restores 038's behaviour; orders already projected keep their status):
--   DROP TRIGGER IF EXISTS orders_deployment_status_guard ON public.orders;
--   DROP FUNCTION IF EXISTS public.orders_deployment_status_guard();
-- (Then re-run 038_gpu_prepaid_billing_and_coupons.sql, which is idempotent, to restore both functions from section D.)
--   DROP FUNCTION IF EXISTS public.gpu_project_deployment_order(uuid, text, jsonb);
--   DROP FUNCTION IF EXISTS public.gpu_lock_deployment_order(text, uuid, uuid);

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $dep$
BEGIN
  IF to_regprocedure('public.gpu_settle_reservation(text,uuid,uuid,uuid,numeric,text)') IS NULL
     OR to_regprocedure('public.gpu_release_reservation(text,uuid,text)') IS NULL
     OR to_regclass('public.coupon_redemptions') IS NULL THEN
    RAISE EXCEPTION '044 needs 038_gpu_prepaid_billing_and_coupons.sql first';
  END IF;
END
$dep$;

-- ── Projection helper: only an open order moves; details (stored as text) are merged as JSON.
CREATE OR REPLACE FUNCTION public.gpu_project_deployment_order(p_order_id uuid, p_status text, p_patch jsonb)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_details text;
  v_json jsonb;
BEGIN
  IF p_order_id IS NULL OR p_status NOT IN ('completed', 'cancelled') THEN
    RETURN false;
  END IF;
  SELECT o.details INTO v_details FROM public.orders o
   WHERE o.id = p_order_id AND o.status IN ('pending', 'running');
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  BEGIN
    v_json := coalesce(nullif(btrim(v_details), ''), '{}')::jsonb;
  EXCEPTION WHEN others THEN
    v_json := jsonb_build_object('legacy_details', v_details);
  END;
  IF jsonb_typeof(v_json) <> 'object' THEN
    v_json := jsonb_build_object('legacy_details', v_json);
  END IF;
  UPDATE public.orders o
     SET status = p_status, details = (v_json || coalesce(p_patch, '{}'::jsonb))::text
   WHERE o.id = p_order_id AND o.status IN ('pending', 'running');
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION public.gpu_project_deployment_order(uuid, text, jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── Resolve and lock the linked order before any wallet lock. Returns NULL when there is none for this user.
CREATE OR REPLACE FUNCTION public.gpu_lock_deployment_order(p_user_id text, p_reservation_id uuid, p_order_id uuid)
RETURNS uuid
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_meta jsonb;
  v_dep uuid;
  v_order uuid := p_order_id;
BEGIN
  SELECT r.metadata INTO v_meta FROM public.wallet_reservations r WHERE r.id = p_reservation_id AND r.user_id = p_user_id;
  BEGIN
    v_dep := nullif(v_meta->>'deployment_id', '')::uuid;
  EXCEPTION WHEN others THEN
    v_dep := NULL;
  END;
  IF v_order IS NULL AND v_dep IS NOT NULL THEN
    SELECT d.order_id INTO v_order FROM public.deployments d WHERE d.id = v_dep;
    IF v_order IS NULL THEN
      SELECT o.id INTO v_order FROM public.orders o WHERE o.deployment_id = v_dep AND o.user_id = p_user_id;
    END IF;
  END IF;
  IF v_order IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.id = v_order AND o.user_id = p_user_id FOR UPDATE;
  RETURN CASE WHEN FOUND THEN v_order END;
END
$$;

REVOKE ALL ON FUNCTION public.gpu_lock_deployment_order(text, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.gpu_settle_reservation(
  p_user_id text,
  p_reservation_id uuid,
  p_usage_id uuid DEFAULT NULL,
  p_order_id uuid DEFAULT NULL,
  p_actual_amount numeric DEFAULT 0,
  p_description text DEFAULT NULL)
RETURNS TABLE (
  reservation_id uuid,
  status text,
  settled_amount numeric,
  released_amount numeric,
  transaction_id uuid,
  balance_after numeric,
  usage_id uuid,
  billing_status text)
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
  v_usage public.usage_records%ROWTYPE;
  v_usage_status text;
  v_dep_id uuid;
  v_order uuid;
  v_ledger_order uuid;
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

  v_order := public.gpu_lock_deployment_order(p_user_id, p_reservation_id, p_order_id);   -- orders first
  v_ledger_order := coalesce(p_order_id, v_order);

  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;
  SELECT * INTO v_res FROM public.wallet_reservations r WHERE r.id = p_reservation_id AND r.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation not found' USING ERRCODE = 'IXW02';
  END IF;

  BEGIN
    v_dep_id := nullif(v_res.metadata->>'deployment_id', '')::uuid;
  EXCEPTION WHEN others THEN
    v_dep_id := NULL;
  END;

  IF p_usage_id IS NOT NULL THEN
    SELECT * INTO v_usage FROM public.usage_records u WHERE u.id = p_usage_id AND u.user_id = p_user_id FOR UPDATE;
  END IF;

  IF v_res.status = 'settled' THEN
    IF v_res.settled_amount = p_actual_amount THEN
      PERFORM public.gpu_project_deployment_order(v_order, 'completed', jsonb_build_object(
        'payment_status', 'Paid & Settled', 'transaction_id', v_res.settlement_transaction_id,
        'actual_cost', v_res.settled_amount, 'released_hold_amount', v_res.released_amount,
        'settled_at', v_res.settled_at));
      RETURN QUERY SELECT v_res.id, v_res.status, v_res.settled_amount, v_res.released_amount,
                          v_res.settlement_transaction_id, v_balance, v_usage.id, v_usage.billing_status;
      RETURN;
    END IF;
    RAISE EXCEPTION 'reservation was already settled for %', v_res.settled_amount USING ERRCODE = 'IXW03';
  END IF;

  IF v_res.status = 'released' AND p_actual_amount = 0 THEN
    RETURN QUERY SELECT v_res.id, v_res.status, NULL::numeric, v_res.released_amount,
                        NULL::uuid, v_balance, v_usage.id, v_usage.billing_status;
    RETURN;
  END IF;
  IF v_res.status = 'expired' THEN
    RAISE EXCEPTION 'reservation expired before settlement' USING ERRCODE = 'IXW04';
  END IF;
  IF v_res.status <> 'held' THEN
    RAISE EXCEPTION 'reservation is %', v_res.status USING ERRCODE = 'IXW03';
  END IF;

  IF p_actual_amount = 0 THEN
    UPDATE public.wallet_reservations r
       SET status = 'released', released_amount = r.amount, released_at = now()
     WHERE r.id = v_res.id;
    INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, reason)
    VALUES (v_res.id, p_user_id, 'released', v_res.amount, public.wallet_available_balance(p_user_id),
            coalesce(p_description, 'settled with nothing to charge'));
    IF v_usage.id IS NOT NULL AND v_usage.billing_status IN ('unbilled', 'pending_reconciliation') THEN
      UPDATE public.usage_records u
         SET billing_status = 'waived', reconciled_at = coalesce(u.reconciled_at, now()),
             reconciliation_note = coalesce(u.reconciliation_note, 'Zero billable settlement')
       WHERE u.id = v_usage.id;
      v_usage_status := 'waived';
    ELSE
      v_usage_status := v_usage.billing_status;
    END IF;
    UPDATE public.coupon_redemptions cr
       SET status = 'released', updated_at = now()
     WHERE cr.user_id = p_user_id
       AND cr.status = 'reserved'
       AND ((v_dep_id IS NOT NULL AND cr.deployment_id = v_dep_id)
            OR (v_ledger_order IS NOT NULL AND cr.order_id = v_ledger_order));
    PERFORM public.gpu_project_deployment_order(v_order, 'completed', jsonb_build_object(
      'payment_status', 'Settled (No Charge)', 'actual_cost', 0, 'released_hold_amount', v_res.amount,
      'settled_at', now()));
    RETURN QUERY SELECT v_res.id, 'released'::text, NULL::numeric, v_res.amount,
                        NULL::uuid, v_balance, v_usage.id, v_usage_status;
    RETURN;
  END IF;

  SELECT coalesce(sum(r.amount), 0) INTO v_other
    FROM public.wallet_reservations r
   WHERE r.user_id = p_user_id AND r.status = 'held' AND r.id <> v_res.id;

  IF v_balance < p_actual_amount OR (p_actual_amount > v_res.amount AND v_balance - v_other < p_actual_amount) THEN
    RAISE EXCEPTION 'insufficient wallet balance for the actual cost' USING ERRCODE = 'IXW01',
      DETAIL = format('balance %s, other holds %s, actual %s', v_balance, v_other, p_actual_amount);
  END IF;

  v_new := v_balance - p_actual_amount;
  UPDATE public.wallets w SET balance = v_new, updated_at = v_now WHERE w.user_id = p_user_id;

  INSERT INTO public.wallet_transactions (
    user_id, order_id, transaction_type, direction, amount, currency, status, description,
    balance_after, idempotency_key, source, updated_at
  )
  VALUES (
    p_user_id, v_ledger_order, 'usage_charge', 'debit', p_actual_amount, 'INR', 'completed',
    coalesce(p_description, format('Usage charge (%s reservation %s)', v_res.kind, v_res.reference)),
    v_new, 'reservation:' || v_res.id::text || ':settle', 'reservation', v_now
  )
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

  IF v_usage.id IS NOT NULL THEN
    IF v_usage.billing_status IS DISTINCT FROM 'billed' THEN
      UPDATE public.usage_records u
         SET verified = true,
             billing_status = 'billed',
             wallet_transaction_id = v_tx,
             order_id = coalesce(u.order_id, v_ledger_order),
             reconciled_at = coalesce(u.reconciled_at, now())
       WHERE u.id = v_usage.id;
      v_usage_status := 'billed';
    ELSE
      v_usage_status := v_usage.billing_status;
    END IF;
  END IF;

  UPDATE public.coupon_redemptions cr
     SET status = 'applied',
         order_id = coalesce(cr.order_id, v_ledger_order),
         updated_at = now()
   WHERE cr.user_id = p_user_id
     AND cr.status = 'reserved'
     AND ((v_dep_id IS NOT NULL AND cr.deployment_id = v_dep_id)
          OR (v_ledger_order IS NOT NULL AND cr.order_id = v_ledger_order));

  PERFORM public.gpu_project_deployment_order(v_order, 'completed', jsonb_build_object(
    'payment_status', 'Paid & Settled', 'transaction_id', v_tx, 'actual_cost', p_actual_amount,
    'released_hold_amount', v_released, 'settled_at', now()));

  RETURN QUERY SELECT v_res.id, 'settled'::text, p_actual_amount, v_released,
                      v_tx, v_new, v_usage.id, v_usage_status;
END
$$;

CREATE OR REPLACE FUNCTION public.gpu_release_reservation(
  p_user_id text,
  p_reservation_id uuid,
  p_reason text DEFAULT NULL)
RETURNS TABLE (reservation_id uuid, status text, released_amount numeric, available_after numeric)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_res public.wallet_reservations%ROWTYPE;
  v_dep_id uuid;
  v_order uuid;
BEGIN
  IF p_reason IS NOT NULL AND length(p_reason) > 500 THEN
    RAISE EXCEPTION 'reason too long' USING ERRCODE = '22023';
  END IF;
  v_order := public.gpu_lock_deployment_order(p_user_id, p_reservation_id, NULL);   -- orders first
  PERFORM 1 FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;
  SELECT * INTO v_res FROM public.wallet_reservations r WHERE r.id = p_reservation_id AND r.user_id = p_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'reservation not found' USING ERRCODE = 'IXW02';
  END IF;

  BEGIN
    v_dep_id := nullif(v_res.metadata->>'deployment_id', '')::uuid;
  EXCEPTION WHEN others THEN
    v_dep_id := NULL;
  END;

  IF v_res.status IN ('released', 'expired') THEN
    IF v_dep_id IS NOT NULL THEN
      UPDATE public.coupon_redemptions cr
         SET status = 'released', updated_at = now()
       WHERE cr.user_id = p_user_id AND cr.deployment_id = v_dep_id AND cr.status = 'reserved';
    END IF;
    PERFORM public.gpu_project_deployment_order(v_order, 'cancelled', jsonb_build_object(
      'payment_status', 'Released (Cancelled)', 'released_hold_amount', v_res.released_amount,
      'release_reason', p_reason, 'released_at', coalesce(v_res.released_at, now())));
    RETURN QUERY SELECT v_res.id, v_res.status, v_res.released_amount, public.wallet_available_balance(p_user_id);
    RETURN;
  END IF;
  IF v_res.status <> 'held' THEN
    RAISE EXCEPTION 'reservation was already settled' USING ERRCODE = 'IXW03';
  END IF;

  UPDATE public.wallet_reservations r
     SET status = 'released', released_amount = r.amount, released_at = now()
   WHERE r.id = v_res.id;
  INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after, reason)
  VALUES (v_res.id, p_user_id, 'released', v_res.amount, public.wallet_available_balance(p_user_id), p_reason);

  IF v_dep_id IS NOT NULL THEN
    UPDATE public.coupon_redemptions cr
       SET status = 'released', updated_at = now()
     WHERE cr.user_id = p_user_id AND cr.deployment_id = v_dep_id AND cr.status = 'reserved';
  END IF;

  PERFORM public.gpu_project_deployment_order(v_order, 'cancelled', jsonb_build_object(
    'payment_status', 'Released (Cancelled)', 'released_hold_amount', v_res.amount,
    'release_reason', p_reason, 'released_at', now()));

  RETURN QUERY SELECT v_res.id, 'released'::text, v_res.amount, public.wallet_available_balance(p_user_id);
END
$$;

REVOKE ALL ON FUNCTION public.gpu_settle_reservation(text, uuid, uuid, uuid, numeric, text),
  public.gpu_release_reservation(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gpu_settle_reservation(text, uuid, uuid, uuid, numeric, text),
  public.gpu_release_reservation(text, uuid, text) TO service_role;

-- ── A finished deployment order never reopens (archive and un-archive stay allowed).
CREATE OR REPLACE FUNCTION public.orders_deployment_status_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $fn$
BEGIN
  IF OLD.deployment_id IS NOT NULL
     AND OLD.status IN ('completed', 'cancelled', 'failed', 'archived')
     AND NEW.status IN ('pending', 'running') THEN
    RAISE EXCEPTION USING ERRCODE = 'IXO01', MESSAGE = format(
      'deployment order %s is %s and cannot return to %s', OLD.id, OLD.status, NEW.status);
  END IF;
  RETURN NEW;
END
$fn$;

REVOKE ALL ON FUNCTION public.orders_deployment_status_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER orders_deployment_status_guard
  BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_deployment_status_guard();

COMMIT;
