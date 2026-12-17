-- Wallet reconciliation audit (READ-ONLY). Run in a read-only session, e.g.:
--   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -c "SET default_transaction_read_only = on" -f wallet_reconciliation_audit.sql
-- Reports, without changing anything, where the database's financial records disagree. It is deliberately NOT a
-- constraint: wallets may start with a balance that has no ledger row (legacy and opening balances), and 'pending'
-- ledger rows have not moved money yet, so balance = ledger cannot be enforced until those rules are decided.
-- Every query returns no rows when the records agree.
BEGIN READ ONLY;

-- 1. Wallets whose balance differs from their completed ledger (credits - debits). Expected only for wallets with an
--    opening balance that predates the ledger; any other row is a balance change without a ledger row, or the reverse.
SELECT w.user_id, w.balance,
       coalesce(sum(CASE t.direction WHEN 'credit' THEN t.amount ELSE -t.amount END) FILTER (WHERE t.status = 'completed'), 0) AS ledger_net,
       w.balance - coalesce(sum(CASE t.direction WHEN 'credit' THEN t.amount ELSE -t.amount END) FILTER (WHERE t.status = 'completed'), 0) AS difference,
       count(t.id) FILTER (WHERE t.status = 'pending') AS pending_rows
FROM public.wallets w LEFT JOIN public.wallet_transactions t ON t.user_id = w.user_id
GROUP BY w.user_id, w.balance
HAVING w.balance <> coalesce(sum(CASE t.direction WHEN 'credit' THEN t.amount ELSE -t.amount END) FILTER (WHERE t.status = 'completed'), 0)
ORDER BY abs(w.balance - coalesce(sum(CASE t.direction WHEN 'credit' THEN t.amount ELSE -t.amount END) FILTER (WHERE t.status = 'completed'), 0)) DESC;

-- 2. Wallets holding less than their active holds (032 prevents new cases once applied).
SELECT w.user_id, w.balance, sum(r.amount) AS active_holds
FROM public.wallets w JOIN public.wallet_reservations r ON r.user_id = w.user_id AND r.status = 'held' AND r.expires_at > now()
GROUP BY w.user_id, w.balance HAVING w.balance < sum(r.amount);

-- 3. Debits whose refunded_amount disagrees with the refund credits linked to them.
SELECT p.id, p.user_id, p.amount, p.refunded_amount, coalesce(sum(c.amount), 0) AS linked_credits
FROM public.wallet_transactions p LEFT JOIN public.wallet_transactions c ON c.parent_transaction_id = p.id AND c.status = 'completed'
WHERE p.direction = 'debit'
GROUP BY p.id, p.user_id, p.amount, p.refunded_amount HAVING p.refunded_amount <> coalesce(sum(c.amount), 0);

-- 4. Held reservations already past their expiry (nothing runs wallet_expire_reservations yet).
SELECT r.user_id, count(*) AS expired_but_held, sum(r.amount) AS amount
FROM public.wallet_reservations r WHERE r.status = 'held' AND r.expires_at <= now() GROUP BY r.user_id;

-- 5. Billed usage whose ledger debit amount differs from its billable amount.
SELECT u.id, u.user_id, u.billable_amount, t.amount
FROM public.usage_records u JOIN public.wallet_transactions t ON t.id = u.wallet_transaction_id
WHERE u.billing_status = 'billed' AND t.amount <> u.billable_amount;

ROLLBACK;
