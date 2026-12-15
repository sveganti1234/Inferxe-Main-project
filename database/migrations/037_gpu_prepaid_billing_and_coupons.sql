-- 037: GPU prepaid billing holds, promotional coupons, order linkage, and atomic settlement.
--
-- Depends on 024 (append-only ledger), 025 (wallet_reservations), 027 (usage_records billing columns),
-- 032 (wallets_protect_holds).
-- Naming: checks end in _valid, FK indexes use non-`idx_*_fk` names, so 022's marker counts stay unchanged.
-- Additive and idempotent: safe to re-run inside a single transaction with lock_timeout = '5s'.
--
-- Summary:
-- A. Extend wallet_reserve() TTL ceiling for kind='gpu_runtime' up to 691,200 s (8 days: up to 168 h runtime
--    plus 24 h settlement buffer) while preserving the 86,400 s ceiling for 'llm_inference' and 'other'.
-- B. Create public.coupons and public.coupon_redemptions (RLS enabled, anon/authenticated revoked), and seed the
--    existing promotional coupons (INFERXE10, FRIEND15, LAUNCH50).
-- C. Add prepaid billing columns to public.deployments (duration_hours, reserved_until, wallet_reservation_id,
--    order_id, coupon_code, billing_mode) and a partial unique index on public.orders(deployment_id).
-- D. Add SECURITY DEFINER functions:
--      gpu_settle_reservation(user, reservation, usage_id, order_id, actual_amount, description)
--        atomically settles a held reservation (linking wallet_transactions.order_id), marks usage_records billed
--        so usage_charge() cannot double-bill, and marks coupon_redemptions applied/released.
--      gpu_release_reservation(user, reservation, reason)
--        releases the wallet hold and restores any linked coupon_redemptions row to 'released'.
--
-- Rollback (only if needed, and only while no rows depend on these additions):
--   DROP FUNCTION IF EXISTS public.gpu_release_reservation(text, uuid, text);
--   DROP FUNCTION IF EXISTS public.gpu_settle_reservation(text, uuid, uuid, uuid, numeric, text);
--   DROP INDEX IF EXISTS public.orders_deployment_key;
--   DROP INDEX IF EXISTS public.deployments_order_key;
--   DROP INDEX IF EXISTS public.deployments_wallet_reservation_key;
--   DROP INDEX IF EXISTS public.deployments_reserved_until_idx;
--   ALTER TABLE public.deployments
--     DROP CONSTRAINT IF EXISTS deployments_coupon_code_fkey,
--     DROP CONSTRAINT IF EXISTS deployments_order_id_fkey,
--     DROP CONSTRAINT IF EXISTS deployments_wallet_reservation_id_fkey,
--     DROP CONSTRAINT IF EXISTS deployments_billing_mode_valid,
--     DROP CONSTRAINT IF EXISTS deployments_duration_hours_valid,
--     DROP COLUMN IF EXISTS billing_mode,
--     DROP COLUMN IF EXISTS coupon_code,
--     DROP COLUMN IF EXISTS order_id,
--     DROP COLUMN IF EXISTS wallet_reservation_id,
--     DROP COLUMN IF EXISTS reserved_until,
--     DROP COLUMN IF EXISTS duration_hours;
--   DROP TABLE IF EXISTS public.coupon_redemptions;
--   DROP TABLE IF EXISTS public.coupons;
--   (Restore wallet_reserve() from 025_wallet_reservations.sql if needed.)

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── A. Extend wallet_reserve TTL ceiling for gpu_runtime holds ──────────────────────────────────────────────────────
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
  v_kind text := coalesce(p_kind, 'llm_inference');
  v_max_ttl integer := CASE WHEN coalesce(p_kind, 'llm_inference') = 'gpu_runtime' THEN 691200 ELSE 86400 END;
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
  IF p_ttl_seconds IS NULL OR p_ttl_seconds NOT BETWEEN 30 AND v_max_ttl THEN
    RAISE EXCEPTION 'ttl_seconds must be 30..%', v_max_ttl USING ERRCODE = '22023';
  END IF;
  p_amount := round(p_amount, 2);

  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = p_user_id FOR UPDATE;

  SELECT * INTO v_existing FROM public.wallet_reservations r WHERE r.user_id = p_user_id AND r.reference = p_reference;
  IF FOUND THEN
    IF v_existing.amount <> p_amount OR v_existing.kind <> v_kind THEN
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
  VALUES (p_user_id, p_reference, v_kind, p_amount, v_expires, coalesce(p_metadata, '{}'::jsonb))
  RETURNING id INTO v_id;
  INSERT INTO public.wallet_reservation_events (reservation_id, user_id, event, amount, available_after)
  VALUES (v_id, p_user_id, 'reserved', p_amount, v_balance - v_held - p_amount);
  RETURN QUERY SELECT v_id, 'held'::text, p_amount, v_expires, v_balance - v_held - p_amount, true;
END
$$;

REVOKE ALL ON FUNCTION public.wallet_reserve(text, text, numeric, text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wallet_reserve(text, text, numeric, text, integer, jsonb) TO service_role;

-- ── B. Promotional Coupons & Redemptions ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.coupons (
  code text PRIMARY KEY,
  discount_type text NOT NULL,
  discount_value numeric(14, 2) NOT NULL,
  min_subtotal_inr numeric(14, 2) NOT NULL DEFAULT 0,
  max_discount_inr numeric(14, 2),
  max_uses integer,
  per_user_limit integer,
  valid_from timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  is_active boolean NOT NULL DEFAULT true,
  portal_scope text NOT NULL DEFAULT 'gpu',
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT coupons_code_valid CHECK (code ~ '^[A-Z0-9_-]{3,40}$'),
  CONSTRAINT coupons_discount_type_valid CHECK (discount_type IN ('percent', 'flat_inr')),
  CONSTRAINT coupons_discount_value_valid CHECK (
    discount_value > 0 AND discount_value <> 'NaN'::numeric
    AND (discount_type <> 'percent' OR discount_value <= 100)),
  CONSTRAINT coupons_min_subtotal_valid CHECK (min_subtotal_inr >= 0 AND min_subtotal_inr <> 'NaN'::numeric),
  CONSTRAINT coupons_max_discount_valid CHECK (
    max_discount_inr IS NULL OR (max_discount_inr > 0 AND max_discount_inr <> 'NaN'::numeric)),
  CONSTRAINT coupons_max_uses_valid CHECK (max_uses IS NULL OR max_uses > 0),
  CONSTRAINT coupons_per_user_limit_valid CHECK (per_user_limit IS NULL OR per_user_limit > 0),
  CONSTRAINT coupons_window_valid CHECK (valid_until IS NULL OR valid_until >= valid_from),
  CONSTRAINT coupons_portal_scope_valid CHECK (portal_scope IN ('gpu', 'llm', 'all'))
);

CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES public.profiles (user_id) ON DELETE RESTRICT,
  coupon_code text NOT NULL REFERENCES public.coupons (code) ON DELETE RESTRICT,
  deployment_id uuid REFERENCES public.deployments (id) ON DELETE RESTRICT,
  order_id uuid REFERENCES public.orders (id) ON DELETE RESTRICT,
  discount_amount_inr numeric(14, 2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'reserved',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT coupon_redemptions_discount_valid CHECK (discount_amount_inr >= 0 AND discount_amount_inr <> 'NaN'::numeric),
  CONSTRAINT coupon_redemptions_status_valid CHECK (status IN ('reserved', 'applied', 'released'))
);

CREATE UNIQUE INDEX IF NOT EXISTS coupon_redemptions_deployment_key
  ON public.coupon_redemptions (deployment_id) WHERE deployment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS coupon_redemptions_user_coupon_idx
  ON public.coupon_redemptions (user_id, coupon_code) WHERE status IN ('reserved', 'applied');
CREATE INDEX IF NOT EXISTS coupon_redemptions_order_idx
  ON public.coupon_redemptions (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS coupons_active_idx
  ON public.coupons (portal_scope, is_active) WHERE is_active IS TRUE;

ALTER TABLE public.coupons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.coupon_redemptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.coupons, public.coupon_redemptions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.coupons, public.coupon_redemptions TO service_role;

INSERT INTO public.coupons (code, discount_type, discount_value, portal_scope, description)
VALUES
  ('INFERXE10', 'percent', 10.00, 'gpu', '10% promotional compute discount'),
  ('FRIEND15', 'percent', 15.00, 'gpu', '15% referral friend discount'),
  ('LAUNCH50', 'flat_inr', 500.00, 'gpu', 'Launch promotional credit discount (up to INR 500)')
ON CONFLICT (code) DO NOTHING;

-- ── C. Deployment Prepaid Billing Columns & Order Index ─────────────────────────────────────────────────────────────
ALTER TABLE public.deployments
  ADD COLUMN IF NOT EXISTS duration_hours integer,
  ADD COLUMN IF NOT EXISTS reserved_until timestamptz,
  ADD COLUMN IF NOT EXISTS wallet_reservation_id uuid,
  ADD COLUMN IF NOT EXISTS order_id uuid,
  ADD COLUMN IF NOT EXISTS coupon_code text,
  ADD COLUMN IF NOT EXISTS billing_mode text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass
                 AND conname = 'deployments_duration_hours_valid') THEN
    ALTER TABLE public.deployments ADD CONSTRAINT deployments_duration_hours_valid
      CHECK (duration_hours IS NULL OR (duration_hours BETWEEN 1 AND 168)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass
                 AND conname = 'deployments_billing_mode_valid') THEN
    ALTER TABLE public.deployments ADD CONSTRAINT deployments_billing_mode_valid
      CHECK (billing_mode IS NULL OR billing_mode IN ('prepaid_hold', 'postpaid_usage', 'unbilled')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass
                 AND conname = 'deployments_wallet_reservation_id_fkey') THEN
    ALTER TABLE public.deployments ADD CONSTRAINT deployments_wallet_reservation_id_fkey
      FOREIGN KEY (wallet_reservation_id) REFERENCES public.wallet_reservations (id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass
                 AND conname = 'deployments_order_id_fkey') THEN
    ALTER TABLE public.deployments ADD CONSTRAINT deployments_order_id_fkey
      FOREIGN KEY (order_id) REFERENCES public.orders (id) ON DELETE RESTRICT NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass
                 AND conname = 'deployments_coupon_code_fkey') THEN
    ALTER TABLE public.deployments ADD CONSTRAINT deployments_coupon_code_fkey
      FOREIGN KEY (coupon_code) REFERENCES public.coupons (code) ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;

ALTER TABLE public.deployments VALIDATE CONSTRAINT deployments_duration_hours_valid;
ALTER TABLE public.deployments VALIDATE CONSTRAINT deployments_billing_mode_valid;
ALTER TABLE public.deployments VALIDATE CONSTRAINT deployments_wallet_reservation_id_fkey;
ALTER TABLE public.deployments VALIDATE CONSTRAINT deployments_order_id_fkey;
ALTER TABLE public.deployments VALIDATE CONSTRAINT deployments_coupon_code_fkey;

CREATE INDEX IF NOT EXISTS deployments_reserved_until_idx
  ON public.deployments (reserved_until)
  WHERE status IN ('provisioning', 'running', 'stopped') AND reserved_until IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS deployments_wallet_reservation_key
  ON public.deployments (wallet_reservation_id) WHERE wallet_reservation_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS deployments_order_key
  ON public.deployments (order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS orders_deployment_key
  ON public.orders (deployment_id) WHERE deployment_id IS NOT NULL;

-- ── D. Atomic GPU Hold Settlement & Release Functions ───────────────────────────────────────────────────────────────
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
            OR (p_order_id IS NOT NULL AND cr.order_id = p_order_id));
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
    p_user_id, p_order_id, 'usage_charge', 'debit', p_actual_amount, 'INR', 'completed',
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
             order_id = coalesce(u.order_id, p_order_id),
             reconciled_at = coalesce(u.reconciled_at, now())
       WHERE u.id = v_usage.id;
      v_usage_status := 'billed';
    ELSE
      v_usage_status := v_usage.billing_status;
    END IF;
  END IF;

  UPDATE public.coupon_redemptions cr
     SET status = 'applied',
         order_id = coalesce(cr.order_id, p_order_id),
         updated_at = now()
   WHERE cr.user_id = p_user_id
     AND cr.status = 'reserved'
     AND ((v_dep_id IS NOT NULL AND cr.deployment_id = v_dep_id)
          OR (p_order_id IS NOT NULL AND cr.order_id = p_order_id));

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
BEGIN
  IF p_reason IS NOT NULL AND length(p_reason) > 500 THEN
    RAISE EXCEPTION 'reason too long' USING ERRCODE = '22023';
  END IF;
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

  RETURN QUERY SELECT v_res.id, 'released'::text, v_res.amount, public.wallet_available_balance(p_user_id);
END
$$;

REVOKE ALL ON FUNCTION public.gpu_settle_reservation(text, uuid, uuid, uuid, numeric, text),
  public.gpu_release_reservation(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gpu_settle_reservation(text, uuid, uuid, uuid, numeric, text),
  public.gpu_release_reservation(text, uuid, text) TO service_role;

COMMIT;
