-- 029: currency audit on wallet transactions (original amount, original currency, applied rate, conversion time).
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database), approved 2026-12-12. (028, orders, is held for business
-- decisions; the number is reserved for it.)
-- Needs 023 and 024 (the append-only ledger freezes these columns once a row is written). Naming: the check ends in
-- _valid, not _not_nan. Additive: four nullable columns; existing rows keep NULL.
--
-- A. wallet_transactions.original_amount, original_currency, exchange_rate, converted_at. The wallet keeps INR
--    (amount, currency); a top-up entered in another currency (backend/notifications/service.py
--    convert_wallet_amount_to_inr: USD, EUR, GBP, AED) records what the customer entered and the rate applied.
--    The rates themselves stay in application code (notifications: Maanya); only the rate actually applied is stored.
-- B. Check: either none of the four is set, or all are, with original_amount > 0, exchange_rate > 0 (neither NaN), a
--    3-letter currency, and amount = round(original_amount x exchange_rate, 2) (the service rounds half-up to the
--    paisa the same way). The application writes none of them yet (notifications: Maanya).
-- C. Rollback (only if needed): ALTER TABLE public.wallet_transactions DROP CONSTRAINT
--    wallet_transactions_conversion_valid, DROP COLUMN original_amount, DROP COLUMN original_currency, DROP COLUMN
--    exchange_rate, DROP COLUMN converted_at.
--
-- One transaction; lock_timeout 5s. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.wallet_transactions
  ADD COLUMN IF NOT EXISTS original_amount numeric(14, 2),
  ADD COLUMN IF NOT EXISTS original_currency character(3),
  ADD COLUMN IF NOT EXISTS exchange_rate numeric(18, 8),
  ADD COLUMN IF NOT EXISTS converted_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass
                 AND conname = 'wallet_transactions_conversion_valid') THEN
    ALTER TABLE public.wallet_transactions ADD CONSTRAINT wallet_transactions_conversion_valid CHECK (
      (original_amount IS NULL AND original_currency IS NULL AND exchange_rate IS NULL AND converted_at IS NULL)
      OR (original_amount IS NOT NULL AND original_currency IS NOT NULL AND exchange_rate IS NOT NULL AND converted_at IS NOT NULL
          AND original_amount > 0 AND original_amount <> 'NaN'::numeric
          AND exchange_rate > 0 AND exchange_rate <> 'NaN'::numeric
          AND original_currency ~ '^[A-Z]{3}$'
          AND amount = round(original_amount * exchange_rate, 2))) NOT VALID;
  END IF;
END $$;
ALTER TABLE public.wallet_transactions VALIDATE CONSTRAINT wallet_transactions_conversion_valid;

COMMIT;
