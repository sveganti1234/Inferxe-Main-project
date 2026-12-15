-- 032: wallet hold protection: money held by an active wallet reservation cannot be spent by any other debit.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database). Written 2026-12-12 for local tests and a rehearsal on a
-- restored copy only; applying it to any live database needs a separate approval.
-- Needs 025 (wallet_reservations). Additive: one function and one constraint trigger; no column, row or existing
-- function changes, and no billing rule changes.
--
-- Why: 025's functions keep holds safe among themselves (wallet_reserve and wallet_settle lock the wallet row and count
-- the holds), but any other debit only sees wallets.balance. backend/notifications/service.py process_wallet_debit locks
-- the wallet and checks balance >= amount, so it can spend money a hold has reserved; the held request then cannot be
-- settled (IXW01) and its cost is never collected. Nothing calls the 025 functions yet, so this cannot happen today; it
-- will as soon as reservations are used.
--
-- A. wallets_protect_holds: when a transaction lowers a wallet's balance, then at COMMIT the balance must still cover
--    the wallet's active holds (status 'held' and not yet expired), else the whole transaction fails with SQLSTATE
--    IXW06 and nothing is written (balance and ledger row roll back together). It is a DEFERRABLE INITIALLY DEFERRED
--    constraint trigger on purpose: wallet_settle lowers the balance before it marks its own hold settled, so a check
--    at the time of the UPDATE would refuse every legitimate settlement; at commit the hold is already settled.
--    Expired holds are not counted: wallet_settle refuses them (IXW04), so they protect nothing, and nothing runs
--    wallet_expire_reservations yet. Balance increases (top-ups, refunds) are never checked.
--    Concurrency: every balance change locks the wallet row (UPDATE, or SELECT ... FOR UPDATE in 025 and in the
--    notifications service) until commit, and wallet_reserve takes the same lock before counting holds, so the check
--    and a concurrent hold are serialised; READ COMMITTED gives the check a fresh snapshot.
-- B. A session that runs SET CONSTRAINTS ALL IMMEDIATE before wallet_settle would get IXW06 from the settlement
--    itself; nothing does so.
-- C. Rollback (only if needed): DROP TRIGGER wallets_protect_holds ON public.wallets;
--    DROP FUNCTION public.wallets_protect_holds();
--
-- One transaction; lock_timeout 5s. Safe to re-run. Fails, and changes nothing, if a wallet already holds less than its
-- active holds.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.wallets w
   WHERE w.balance < (SELECT coalesce(sum(r.amount), 0) FROM public.wallet_reservations r
                       WHERE r.user_id = w.user_id AND r.status = 'held' AND r.expires_at > now());
  IF n > 0 THEN
    RAISE EXCEPTION '032: % wallet(s) already hold less than their active holds; resolve them first', n;
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.wallets_protect_holds()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  v_balance numeric;
  v_held numeric;
BEGIN
  -- Deferred: re-read the committed-to-be state, not NEW (later statements of the transaction may have changed it).
  SELECT w.balance INTO v_balance FROM public.wallets w WHERE w.user_id = NEW.user_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT coalesce(sum(r.amount), 0) INTO v_held FROM public.wallet_reservations r
   WHERE r.user_id = NEW.user_id AND r.status = 'held' AND r.expires_at > now();
  IF v_balance < v_held THEN
    RAISE EXCEPTION 'wallet balance % would fall below its active holds %', v_balance, v_held USING ERRCODE = 'IXW06',
      HINT = 'check wallet_available_balance() before debiting, or settle or release the hold first';
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.wallets_protect_holds() FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.wallets'::regclass AND tgname = 'wallets_protect_holds') THEN
    CREATE CONSTRAINT TRIGGER wallets_protect_holds
      AFTER UPDATE OF balance ON public.wallets
      DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW WHEN (NEW.balance < OLD.balance)
      EXECUTE FUNCTION public.wallets_protect_holds();
  END IF;
END $$;

COMMIT;
