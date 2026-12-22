-- 045: Atomic coupon reservation (coupon_reserve) with limits, database time and idempotency.
--
-- Depends on 038_gpu_prepaid_billing_and_coupons.sql (coupons, coupon_redemptions, deployments.coupon_code).
-- NOT APPLIED ANYWHERE.
--
-- Why: the application counted redemptions, then inserted one after the wallet hold, and swallowed errors, so limits
-- could be exceeded under concurrency or when the insert failed (and a count error read as 0). The database now
-- decides, in one call, before the wallet hold:
--
--   coupon_reserve(user, code, base_inr, reservation_key, portal_scope DEFAULT 'gpu')
--     -> (redemption_id, coupon_code, discount_type, discount_value, discount_amount_inr, created)
--     1. locks the coupon row (FOR UPDATE: redemptions of one code are serialised);
--     2. validates is_active, portal scope, the validity window (database now()) and min_subtotal_inr;
--     3. counts live redemptions for max_uses and per_user_limit;
--     4. inserts a 'reserved' redemption keyed by (user_id, reservation_key) and returns the discount:
--          percent  -> round(base * value / 100, 2) (half away from zero, = half-up for positive amounts),
--                      capped by max_discount_inr; flat_inr -> value; never more than base.
--     Repeating the call with the same user and key returns the same redemption (created = false); the same key with
--     another code or base fails with IXC06.
--   coupon_attach_redemption(user, redemption_id, deployment_id, order_id) -> boolean
--     links the redemption once the deployment/order rows exist (038's settle/release find it by deployment_id).
--   coupon_release_redemption(user, redemption_id) -> boolean
--     releases a 'reserved' redemption (call it when the wallet hold or the launch fails). Idempotent.
--
-- Errors (SQLSTATE): IXC01 unknown/inactive/out-of-scope code, IXC02 outside the validity window, IXC03 below the
-- minimum subtotal, IXC04 max_uses reached, IXC05 per_user_limit reached, IXC06 reservation key reused with other
-- terms, 22023 invalid input. The caller must treat every error as "coupon not applied" (fail closed).
--
-- Live redemptions = 'applied', plus 'reserved' ones that are linked to a deployment/order or younger than one hour.
-- shortcut: an unlinked reservation older than 1 hour stops counting instead of being swept; add a sweeper job if
-- abandoned reservations become common.
--
-- Also adds the two covering indexes 038 left out for its coupon_code foreign keys (named *_idx, so 022's
-- idx_*_fk marker count is unchanged).
--
-- 038's seeds (INFERXE10, FRIEND15, LAUNCH50) have no max_uses, per_user_limit or valid_until: their limits are a
-- pending business decision and are NOT set here.
--
-- Idempotency: guarded column/constraint, IF NOT EXISTS indexes, CREATE OR REPLACE functions. One transaction;
-- lock_timeout 5s.
--
-- Rollback (only while no caller uses these functions):
--   DROP FUNCTION IF EXISTS public.coupon_release_redemption(text, uuid);
--   DROP FUNCTION IF EXISTS public.coupon_attach_redemption(text, uuid, uuid, uuid);
--   DROP FUNCTION IF EXISTS public.coupon_reserve(text, text, numeric, text, text);
--   DROP INDEX IF EXISTS public.coupon_redemptions_reservation_key;
--   DROP INDEX IF EXISTS public.coupon_redemptions_coupon_code_idx;
--   DROP INDEX IF EXISTS public.deployments_coupon_code_idx;
--   ALTER TABLE public.coupon_redemptions DROP CONSTRAINT IF EXISTS coupon_redemptions_reservation_key_valid;
--   ALTER TABLE public.coupon_redemptions DROP COLUMN IF EXISTS reservation_key;

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $c$
BEGIN
  IF to_regclass('public.coupons') IS NULL OR to_regclass('public.coupon_redemptions') IS NULL THEN
    RAISE EXCEPTION '045 needs 038_gpu_prepaid_billing_and_coupons.sql first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public'
                 AND table_name = 'coupon_redemptions' AND column_name = 'reservation_key') THEN
    ALTER TABLE public.coupon_redemptions ADD COLUMN reservation_key text;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.coupon_redemptions'::regclass
                 AND conname = 'coupon_redemptions_reservation_key_valid') THEN
    ALTER TABLE public.coupon_redemptions ADD CONSTRAINT coupon_redemptions_reservation_key_valid
      CHECK (reservation_key IS NULL OR length(reservation_key) BETWEEN 1 AND 200);
  END IF;
END
$c$;

CREATE UNIQUE INDEX IF NOT EXISTS coupon_redemptions_reservation_key
  ON public.coupon_redemptions (user_id, reservation_key) WHERE reservation_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS coupon_redemptions_coupon_code_idx ON public.coupon_redemptions (coupon_code);
CREATE INDEX IF NOT EXISTS deployments_coupon_code_idx ON public.deployments (coupon_code);

CREATE OR REPLACE FUNCTION public.coupon_reserve(
  p_user_id text,
  p_code text,
  p_base_inr numeric,
  p_reservation_key text,
  p_portal_scope text DEFAULT 'gpu')
RETURNS TABLE (redemption_id uuid, coupon_code text, discount_type text, discount_value numeric,
               discount_amount_inr numeric, created boolean)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
DECLARE
  v_code text := upper(btrim(coalesce(p_code, '')));
  v_c public.coupons%ROWTYPE;
  v_existing public.coupon_redemptions%ROWTYPE;
  v_used integer;
  v_discount numeric;
  v_id uuid;
BEGIN
  IF p_user_id IS NULL OR length(p_user_id) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'a user id is required' USING ERRCODE = '22023';
  END IF;
  IF p_reservation_key IS NULL OR length(p_reservation_key) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'a reservation key of 1..200 characters is required' USING ERRCODE = '22023';
  END IF;
  IF p_base_inr IS NULL OR p_base_inr = 'NaN'::numeric OR p_base_inr <= 0 OR p_base_inr <> round(p_base_inr, 2) THEN
    RAISE EXCEPTION 'the base amount must be positive and in whole paise' USING ERRCODE = '22023';
  END IF;
  IF p_portal_scope IS NULL OR p_portal_scope NOT IN ('gpu', 'llm') THEN
    RAISE EXCEPTION 'portal scope must be gpu or llm' USING ERRCODE = '22023';
  END IF;

  -- 1. Serialise redemptions of this code.
  SELECT * INTO v_c FROM public.coupons c WHERE c.code = v_code FOR UPDATE;
  IF NOT FOUND OR NOT v_c.is_active OR v_c.portal_scope NOT IN (p_portal_scope, 'all') THEN
    RAISE EXCEPTION 'coupon % is not valid', v_code USING ERRCODE = 'IXC01';
  END IF;

  -- Idempotent repeat of the same reservation.
  SELECT * INTO v_existing FROM public.coupon_redemptions cr
   WHERE cr.user_id = p_user_id AND cr.reservation_key = p_reservation_key;
  IF FOUND THEN
    IF v_existing.coupon_code <> v_code OR v_existing.status = 'released' THEN
      RAISE EXCEPTION 'reservation key % was already used for another coupon reservation', p_reservation_key
        USING ERRCODE = 'IXC06';
    END IF;
  END IF;

  -- 2. Window and minimum, on database time.
  IF now() < v_c.valid_from OR (v_c.valid_until IS NOT NULL AND now() > v_c.valid_until) THEN
    RAISE EXCEPTION 'coupon % is outside its validity window', v_code USING ERRCODE = 'IXC02';
  END IF;
  IF p_base_inr < v_c.min_subtotal_inr THEN
    RAISE EXCEPTION 'coupon % needs a subtotal of at least %', v_code, v_c.min_subtotal_inr USING ERRCODE = 'IXC03';
  END IF;

  IF v_c.discount_type = 'percent' THEN
    v_discount := round(p_base_inr * v_c.discount_value / 100, 2);
    IF v_c.max_discount_inr IS NOT NULL THEN
      v_discount := least(v_discount, v_c.max_discount_inr);
    END IF;
  ELSE
    v_discount := v_c.discount_value;
  END IF;
  v_discount := least(v_discount, p_base_inr);

  IF v_existing.id IS NOT NULL THEN
    IF v_existing.discount_amount_inr <> v_discount THEN
      RAISE EXCEPTION 'reservation key % was already used with a different amount', p_reservation_key
        USING ERRCODE = 'IXC06';
    END IF;
    RETURN QUERY SELECT v_existing.id, v_c.code, v_c.discount_type, v_c.discount_value, v_existing.discount_amount_inr, false;
    RETURN;
  END IF;

  -- 3. Limits over live redemptions.
  IF v_c.max_uses IS NOT NULL OR v_c.per_user_limit IS NOT NULL THEN
    SELECT count(*) INTO v_used FROM public.coupon_redemptions cr
     WHERE cr.coupon_code = v_c.code
       AND (cr.status = 'applied'
            OR (cr.status = 'reserved' AND (cr.deployment_id IS NOT NULL OR cr.order_id IS NOT NULL
                                            OR cr.created_at > now() - interval '1 hour')));
    IF v_c.max_uses IS NOT NULL AND v_used >= v_c.max_uses THEN
      RAISE EXCEPTION 'coupon % has reached its usage limit', v_code USING ERRCODE = 'IXC04';
    END IF;
    IF v_c.per_user_limit IS NOT NULL THEN
      SELECT count(*) INTO v_used FROM public.coupon_redemptions cr
       WHERE cr.coupon_code = v_c.code AND cr.user_id = p_user_id
         AND (cr.status = 'applied'
              OR (cr.status = 'reserved' AND (cr.deployment_id IS NOT NULL OR cr.order_id IS NOT NULL
                                              OR cr.created_at > now() - interval '1 hour')));
      IF v_used >= v_c.per_user_limit THEN
        RAISE EXCEPTION 'coupon % has reached its per-user limit', v_code USING ERRCODE = 'IXC05';
      END IF;
    END IF;
  END IF;

  -- 4. Reserve.
  INSERT INTO public.coupon_redemptions (user_id, coupon_code, discount_amount_inr, status, reservation_key)
  VALUES (p_user_id, v_c.code, v_discount, 'reserved', p_reservation_key)
  RETURNING id INTO v_id;
  RETURN QUERY SELECT v_id, v_c.code, v_c.discount_type, v_c.discount_value, v_discount, true;
END
$$;

CREATE OR REPLACE FUNCTION public.coupon_attach_redemption(
  p_user_id text, p_redemption_id uuid, p_deployment_id uuid DEFAULT NULL, p_order_id uuid DEFAULT NULL)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.coupon_redemptions cr
     SET deployment_id = coalesce(cr.deployment_id, p_deployment_id),
         order_id = coalesce(cr.order_id, p_order_id),
         updated_at = now()
   WHERE cr.id = p_redemption_id AND cr.user_id = p_user_id AND cr.status IN ('reserved', 'applied')
     AND (cr.deployment_id IS NULL AND p_deployment_id IS NOT NULL OR cr.order_id IS NULL AND p_order_id IS NOT NULL);
  IF FOUND THEN
    RETURN true;
  END IF;
  -- Already linked to exactly these ids: an idempotent repeat.
  RETURN EXISTS (SELECT 1 FROM public.coupon_redemptions cr
                  WHERE cr.id = p_redemption_id AND cr.user_id = p_user_id AND cr.status IN ('reserved', 'applied')
                    AND (p_deployment_id IS NULL OR cr.deployment_id = p_deployment_id)
                    AND (p_order_id IS NULL OR cr.order_id = p_order_id));
END
$$;

CREATE OR REPLACE FUNCTION public.coupon_release_redemption(p_user_id text, p_redemption_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.coupon_redemptions cr
     SET status = 'released', updated_at = now()
   WHERE cr.id = p_redemption_id AND cr.user_id = p_user_id AND cr.status = 'reserved';
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION public.coupon_reserve(text, text, numeric, text, text),
  public.coupon_attach_redemption(text, uuid, uuid, uuid),
  public.coupon_release_redemption(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.coupon_reserve(text, text, numeric, text, text),
  public.coupon_attach_redemption(text, uuid, uuid, uuid),
  public.coupon_release_redemption(text, uuid) TO service_role;

COMMIT;
