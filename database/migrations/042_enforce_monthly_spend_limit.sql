-- 042: enforce user_access_policies.monthly_spend_limit on every wallet hold.
--
-- STATUS: NOT APPLIED. Needs 000 (user_access_policies) and 025 (wallet_reservations).
--
-- What it adds:
--   * public.wallet_spend_limit_remaining(user): INR the customer may still spend this calendar month (UTC), or NULL when
--     no limit is set. Remaining = limit - completed debits this month - active holds. "This month" is the same sum the
--     admin customer page shows. A customer with several policy rows (one per organization) gets the lowest limit.
--   * Trigger wallet_reservations_spend_limit: a new hold above that amount is refused (IXW07 -> HTTP 402).
--     A trigger, not a change to wallet_reserve(), so applying or re-running 025 or 038 cannot remove the check.
--     wallet_reserve() locks the wallet row before inserting, so concurrent requests cannot slip past the limit together.
--
-- Not stopped: settling a hold or charging GPU time that was already used (that money is owed).
-- Safe to re-run. No table or row is changed; customers without a limit are unaffected.
--
-- Pre-check (read-only), customers who are already at their limit and will be refused from now on:
--   SELECT p.user_id, p.monthly_spend_limit FROM public.user_access_policies p WHERE p.monthly_spend_limit <=
--     (SELECT coalesce(sum(t.amount), 0) FROM public.wallet_transactions t WHERE t.user_id = p.user_id AND t.direction = 'debit'
--        AND t.status = 'completed' AND t.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
-- Rollback:
--   DROP TRIGGER IF EXISTS wallet_reservations_spend_limit ON public.wallet_reservations;
--   DROP FUNCTION IF EXISTS public.wallet_reservations_spend_limit(), public.wallet_spend_limit_remaining(text);

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.wallet_spend_limit_remaining(p_user_id text)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT min(p.monthly_spend_limit)
       - coalesce((SELECT sum(t.amount) FROM public.wallet_transactions t
                    WHERE t.user_id = p_user_id AND t.direction = 'debit' AND t.status = 'completed'
                      AND t.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 0)
       - coalesce((SELECT sum(r.amount) FROM public.wallet_reservations r
                    WHERE r.user_id = p_user_id AND r.status = 'held' AND r.expires_at > now()), 0)
    FROM public.user_access_policies p
   WHERE p.user_id = p_user_id
$$;

CREATE OR REPLACE FUNCTION public.wallet_reservations_spend_limit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_remaining numeric := public.wallet_spend_limit_remaining(NEW.user_id);
BEGIN
  IF v_remaining IS NOT NULL AND NEW.amount > v_remaining THEN
    RAISE EXCEPTION 'monthly spending limit reached' USING ERRCODE = 'IXW07',
      DETAIL = format('remaining %s, requested %s', greatest(v_remaining, 0), NEW.amount);
  END IF;
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER wallet_reservations_spend_limit
  BEFORE INSERT ON public.wallet_reservations FOR EACH ROW EXECUTE FUNCTION public.wallet_reservations_spend_limit();

REVOKE ALL ON FUNCTION public.wallet_spend_limit_remaining(text), public.wallet_reservations_spend_limit()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.wallet_spend_limit_remaining(text) TO service_role;

COMMIT;
