-- 033: financial integrity hardening: currency codes, payment owner, refund linkage, delete protection, fixed search_path.
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database). Written 2026-12-12 for local tests and a rehearsal on a
-- restored copy only; applying it to any live database needs a separate approval.
-- Needs 018 (payment_orders) and 024 (append-only ledger). Naming: checks end in _valid, no new index, so 022's marker is
-- unaffected. Additive and compatible: every rule below matches what the application already writes (checked
-- 2026-12-12); no column, row or type changes and no business rule (the wallet currency stays whatever the code writes).
--
-- A. Currency codes: wallets.currency, wallet_transactions.currency, usage_records.currency and
--    wallet_accounts.currency must be a 3-letter upper-case code (as deployments, inference_requests and
--    wallet_reservations already require). The wallet code writes only 'INR'. Fails, and changes nothing, if a stored
--    value is not such a code.
-- B. payment_orders.user_id -> profiles(user_id) ON DELETE RESTRICT, as wallets, wallet_transactions and orders already
--    do (a payment always belongs to a signed-in customer with a profile). Covered by idx_payment_orders_user_created.
-- C. Refund linkage (trigger wallet_transactions_refund_link, BEFORE INSERT, only for rows with a
--    parent_transaction_id): the parent must be a debit of the same user, the new row a credit, and the credits linked
--    to one parent can never add up to more than the parent's amount (SQLSTATE IXL05). The parent row is locked, so
--    concurrent refunds of the same debit are serialised. Rows without a parent (top-ups, the credit endpoint) are
--    unaffected. This only enforces what 024 already states for refunded_amount; no refund policy is decided.
-- D. service_role loses DELETE and TRUNCATE on wallets, wallet_accounts and usage_records (024 did the same for the
--    ledger). No application code deletes or truncates them; billed usage and balances are financial records.
-- E. set_updated_at() and bump_admin_session_version() get a fixed search_path (''): they use only now() and a
--    schema-qualified table, so behaviour is unchanged; it closes Supabase's mutable-search_path warning.
-- F. Rollback (only if needed): DROP TRIGGER wallet_transactions_refund_link ON public.wallet_transactions;
--    DROP FUNCTION public.wallet_transactions_refund_link(); ALTER TABLE public.payment_orders DROP CONSTRAINT
--    payment_orders_user_id_fkey; ALTER TABLE public.wallets DROP CONSTRAINT wallets_currency_valid; ALTER TABLE
--    public.wallet_transactions DROP CONSTRAINT wallet_transactions_currency_valid; ALTER TABLE public.usage_records
--    DROP CONSTRAINT usage_records_currency_valid; ALTER TABLE public.wallet_accounts DROP CONSTRAINT
--    wallet_accounts_currency_valid; GRANT DELETE, TRUNCATE ON public.wallets, public.wallet_accounts,
--    public.usage_records TO service_role; ALTER FUNCTION public.set_updated_at() RESET search_path; ALTER FUNCTION
--    public.bump_admin_session_version() RESET search_path.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- A + B
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['wallets', 'wallet_transactions', 'usage_records', 'wallet_accounts'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = format('public.%I', t)::regclass AND conname = t || '_currency_valid') THEN
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (currency ~ ''^[A-Z]{3}$'') NOT VALID', t, t || '_currency_valid');
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payment_orders'::regclass AND conname = 'payment_orders_user_id_fkey') THEN
    ALTER TABLE public.payment_orders ADD CONSTRAINT payment_orders_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES public.profiles (user_id) ON DELETE RESTRICT NOT VALID;
  END IF;
END $$;
ALTER TABLE public.wallets VALIDATE CONSTRAINT wallets_currency_valid;
ALTER TABLE public.wallet_transactions VALIDATE CONSTRAINT wallet_transactions_currency_valid;
ALTER TABLE public.usage_records VALIDATE CONSTRAINT usage_records_currency_valid;
ALTER TABLE public.wallet_accounts VALIDATE CONSTRAINT wallet_accounts_currency_valid;
ALTER TABLE public.payment_orders VALIDATE CONSTRAINT payment_orders_user_id_fkey;

-- C. Existing linked rows must already satisfy the rule, or nothing changes.
DO $$
DECLARE
  n bigint;
BEGIN
  SELECT count(*) INTO n FROM public.wallet_transactions c JOIN public.wallet_transactions p ON p.id = c.parent_transaction_id
   WHERE c.user_id <> p.user_id OR p.direction <> 'debit' OR c.direction <> 'credit';
  IF n > 0 THEN
    RAISE EXCEPTION '033: % linked ledger row(s) are not a credit against a debit of the same user; resolve them first', n;
  END IF;
  SELECT count(*) INTO n FROM (SELECT p.id FROM public.wallet_transactions p JOIN public.wallet_transactions c ON c.parent_transaction_id = p.id
                                GROUP BY p.id, p.amount HAVING sum(c.amount) > p.amount) x;
  IF n > 0 THEN
    RAISE EXCEPTION '033: % ledger row(s) have more linked credits than their amount; resolve them first', n;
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
  SELECT coalesce(sum(x.amount), 0) INTO v_linked FROM public.wallet_transactions x WHERE x.parent_transaction_id = NEW.parent_transaction_id;
  IF v_linked + NEW.amount > p.amount THEN
    RAISE EXCEPTION 'credits linked to ledger row % would exceed its amount %', NEW.parent_transaction_id, p.amount USING ERRCODE = 'IXL05',
      DETAIL = format('already linked %s, new %s', v_linked, NEW.amount);
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.wallet_transactions_refund_link() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE TRIGGER wallet_transactions_refund_link
  BEFORE INSERT ON public.wallet_transactions
  FOR EACH ROW WHEN (NEW.parent_transaction_id IS NOT NULL)
  EXECUTE FUNCTION public.wallet_transactions_refund_link();

-- D
REVOKE DELETE, TRUNCATE ON public.wallets, public.wallet_accounts, public.usage_records FROM service_role;

-- E
ALTER FUNCTION public.set_updated_at() SET search_path = '';
ALTER FUNCTION public.bump_admin_session_version() SET search_path = '';

COMMIT;
