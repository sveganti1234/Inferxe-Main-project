-- 024: wallet balance floor and an append-only wallet ledger.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database), approved 2026-12-12.
-- Needs 023 (wallets -> profiles). Naming: new checks end in _valid / _non_negative, not _not_nan, so 022's marker
-- keeps counting 19 and 23. Additive: no column, row or existing constraint is changed or removed.
--
-- A. wallets.balance >= 0 (NOT VALID then VALIDATE: fails and changes nothing if a negative balance exists). Every
--    debit path already refuses to overspend under a row lock; this makes the floor hold at the table itself.
-- B. wallet_transactions.refunded_amount stays between 0 and amount.
-- C. wallet_transactions is append-only (trigger wallet_transactions_append_only, function wallet_transactions_guard):
--      UPDATE   may change only refunded_amount (never down, never above amount: the refund path in
--               backend/notifications/service.py increments it), status (only away from 'pending') and updated_at.
--               Every other column, including any column added later, is frozen once written.
--      DELETE / TRUNCATE are refused. Maintenance escape: a session that runs
--               SET inferxe.ledger_maintenance = 'on' (a deliberate, logged operator action; used by the test harness
--               to remove its own synthetic rows) may delete. Anyone able to set it could also drop the trigger, so it
--               adds no power; PostgREST cannot set it.
--    Note: deleting an order that a ledger row points to (order_id, ON DELETE SET NULL) is now refused, because the
--    ledger row would change. No code deletes orders.
-- D. service_role loses DELETE and TRUNCATE on wallet_transactions (no code path deletes ledger rows; the REST
--    services only read it). INSERT, SELECT and UPDATE are unchanged.
-- E. Rollback (only if needed): DROP TRIGGER wallet_transactions_append_only, wallet_transactions_no_truncate ON
--    public.wallet_transactions; DROP FUNCTION public.wallet_transactions_guard(); ALTER TABLE public.wallets DROP
--    CONSTRAINT wallets_balance_non_negative; ALTER TABLE public.wallet_transactions DROP CONSTRAINT
--    wallet_transactions_refunded_amount_valid; GRANT DELETE, TRUNCATE ON public.wallet_transactions TO service_role.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallets'::regclass AND conname = 'wallets_balance_non_negative') THEN
    ALTER TABLE public.wallets ADD CONSTRAINT wallets_balance_non_negative CHECK (balance >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass
                 AND conname = 'wallet_transactions_refunded_amount_valid') THEN
    ALTER TABLE public.wallet_transactions ADD CONSTRAINT wallet_transactions_refunded_amount_valid
      CHECK (refunded_amount >= 0 AND refunded_amount <= amount) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.wallets VALIDATE CONSTRAINT wallets_balance_non_negative;
ALTER TABLE public.wallet_transactions VALIDATE CONSTRAINT wallet_transactions_refunded_amount_valid;

CREATE OR REPLACE FUNCTION public.wallet_transactions_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  mutable CONSTANT text[] := ARRAY['refunded_amount', 'status', 'updated_at'];
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - mutable) IS DISTINCT FROM (to_jsonb(OLD) - mutable) THEN
      RAISE EXCEPTION 'wallet_transactions is append-only: only refunded_amount, status and updated_at may change'
        USING ERRCODE = 'IXL01';
    END IF;
    IF NEW.refunded_amount < OLD.refunded_amount THEN
      RAISE EXCEPTION 'refunded_amount can only grow' USING ERRCODE = 'IXL02';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status AND OLD.status <> 'pending' THEN
      RAISE EXCEPTION 'a % transaction cannot change status', OLD.status USING ERRCODE = 'IXL03';
    END IF;
    RETURN NEW;
  END IF;
  IF coalesce(current_setting('inferxe.ledger_maintenance', true), '') = 'on' THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'wallet_transactions rows cannot be deleted' USING ERRCODE = 'IXL04';
END
$$;
REVOKE ALL ON FUNCTION public.wallet_transactions_guard() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER wallet_transactions_append_only
  BEFORE UPDATE OR DELETE ON public.wallet_transactions
  FOR EACH ROW EXECUTE FUNCTION public.wallet_transactions_guard();
CREATE OR REPLACE TRIGGER wallet_transactions_no_truncate
  BEFORE TRUNCATE ON public.wallet_transactions
  FOR EACH STATEMENT EXECUTE FUNCTION public.wallet_transactions_guard();

REVOKE DELETE, TRUNCATE ON public.wallet_transactions FROM service_role;

COMMIT;
