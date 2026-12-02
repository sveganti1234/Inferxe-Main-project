-- 018: payment orders for wallet top-ups through a payment gateway (Paytm), backend/notifications/payments.py
--
-- STATUS: PROPOSED, NOT APPLIED. Approver: Anjana (database) and the wallet owner (Manya / Jyotirmayee).
-- Payments stay off until PAYTM_* is configured, so this table is unused before then.
--
-- One row per checkout. The wallet is credited only after the backend has confirmed the payment with Paytm's own
-- order-status API (never from the browser's word), and the credit is idempotent per order (wallet outbox key
-- 'paytm:<order id>'), so a repeated callback cannot credit twice. gateway_txn_id is unique: one Paytm transaction
-- can never settle two orders.
--
-- Safe to re-run. New objects only.

-- ── A. Pre-check (read-only) ────────────────────────────────────────────────────────────────────────────────────────
-- SELECT to_regclass('public.payment_orders');   -- NULL before 018

-- ── B. Change ───────────────────────────────────────────────────────────────────────────────────────────────────────
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.payment_orders (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9_-]{8,50}$'),
  user_id text NOT NULL,
  gateway text NOT NULL DEFAULT 'paytm' CHECK (gateway IN ('paytm')),
  amount numeric(12, 2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  status text NOT NULL DEFAULT 'created' CHECK (status IN ('created', 'pending', 'success', 'failed')),
  gateway_txn_id text UNIQUE,
  result_code text,
  result_message text,
  credited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'success' OR (gateway_txn_id IS NOT NULL AND credited_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_payment_orders_user_created ON public.payment_orders (user_id, created_at DESC);
ALTER TABLE public.payment_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_orders FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.payment_orders TO service_role;
COMMIT;

-- ── C. Verify ───────────────────────────────────────────────────────────────────────────────────────────────────────
-- SELECT has_table_privilege('authenticated', 'public.payment_orders', 'SELECT');   -- false
-- SELECT relrowsecurity FROM pg_class WHERE oid = 'public.payment_orders'::regclass;  -- true

-- ── D. Rollback ─────────────────────────────────────────────────────────────────────────────────────────────────────
-- (Only while no real payment was taken: export the rows first, they are the record of money received.)
-- DROP TABLE IF EXISTS public.payment_orders;
