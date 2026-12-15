-- 036: the refund-link rule (033) counts only credits that moved or may move money.
--
-- Approver: Anjana (database), 2026-12-12, under the "complete all remaining development work" task. Needs 033.
-- Why: 033's trigger wallet_transactions_refund_link summed EVERY credit linked to a debit, including rows with status
--   'failed' or 'reversed', which never moved money. Two effects, both found by the live HTTP validation on dev:
--   (1) the refund route records a failed refund as a 'failed' linked row (audit + customer notification); an attempt
--       to refund more than remains was refused by the trigger (IXL05), so that failure record was lost;
--   (2) a recorded failed refund used up the debit's refundable headroom, so a later legitimate refund was refused.
-- A. Unchanged for every linked row: the parent must be a debit of the same user and the new row a credit (IXL05);
--    the parent row is still locked, so concurrent refunds stay serialised.
-- B. The amount cap no longer applies to a new row with status 'failed' or 'reversed', and no longer counts linked
--    rows with those statuses: they are records of attempts, not money. Every other status (pending, completed,
--    and NULL) still counts, so nothing that can move money escapes the cap.
-- C. No row is changed; the trigger definition is unchanged (BEFORE INSERT, only rows with parent_transaction_id).
-- D. Rollback (only if needed): re-run section C of 033_financial_integrity_hardening.sql (CREATE OR REPLACE FUNCTION
--    public.wallet_transactions_refund_link() as written there).
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF to_regprocedure('public.wallet_transactions_refund_link()') IS NULL THEN
    RAISE EXCEPTION '036 needs 033 (public.wallet_transactions_refund_link)' USING ERRCODE = '42883';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.wallet_transactions_refund_link()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  p record;
  v_linked numeric;
BEGIN
  SELECT x.user_id, x.direction, x.amount INTO p FROM public.wallet_transactions x WHERE x.id = NEW.parent_transaction_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;  -- the foreign key reports a missing parent
  END IF;
  IF p.user_id <> NEW.user_id OR p.direction <> 'debit' OR NEW.direction <> 'credit' THEN
    RAISE EXCEPTION 'a linked ledger row must be a credit against a debit of the same user' USING ERRCODE = 'IXL05';
  END IF;
  IF coalesce(NEW.status, '') NOT IN ('failed', 'reversed') THEN  -- failed / reversed rows record an attempt; no money moved
    SELECT coalesce(sum(x.amount), 0) INTO v_linked FROM public.wallet_transactions x
     WHERE x.parent_transaction_id = NEW.parent_transaction_id AND coalesce(x.status, '') NOT IN ('failed', 'reversed');
    IF v_linked + NEW.amount > p.amount THEN
      RAISE EXCEPTION 'credits linked to ledger row % would exceed its amount %', NEW.parent_transaction_id, p.amount USING ERRCODE = 'IXL05',
        DETAIL = format('already linked %s, new %s', v_linked, NEW.amount);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.wallet_transactions_refund_link() FROM PUBLIC, anon, authenticated;

COMMIT;
