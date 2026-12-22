-- Read-only checks on inferxe_Development before 038 GPU prepaid / 042-045 are applied.
-- NOT RUN. Needs Anjana's explicit approval. Development only: never point this at production.
--
-- How to run (after approval):
--   * one psql session over the existing dev connection; no new pooler, role or connection-limit settings;
--     if the pool is full, wait and retry once, do not open more sessions;
--   * psql -X -v ON_ERROR_STOP=0 -f docs/handoff/DEV_READONLY_VERIFICATION.sql > dev_readonly_<date>.txt
--   * run `py -3.12 database/scripts/migrate.py status` (also read-only) in the same window.
-- Every statement below is a SELECT. The session is forced read-only first, so even a mistake cannot write.
-- Queries 4b and 6b name tables that only exist once 038 GPU prepaid is applied: if 1 shows `coupons` is absent,
-- they fail with "relation ... does not exist" / "column d.billing_mode does not exist", which is the expected answer.
-- (Tried 2026-12-17 on a LOCAL throwaway restore of the 2026-12-16 dev schema dump only: everything else runs.)

SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY;
SET statement_timeout = '15s';
SET lock_timeout = '2s';

-- 0. Where am I (must say inferxe_Development's database and a read-only session)
SELECT current_database(), current_user, version(), now(), current_setting('transaction_read_only') AS read_only;

-- 1. Upstream migrations 038-041: present or not
SELECT 'coupons (038 gpu prepaid)' AS object, to_regclass('public.coupons') IS NOT NULL AS present
UNION ALL SELECT 'coupon_redemptions (038 gpu prepaid)', to_regclass('public.coupon_redemptions') IS NOT NULL
UNION ALL SELECT 'gpu_settle_reservation() (038 gpu prepaid)',
       EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'gpu_settle_reservation' AND pronamespace = 'public'::regnamespace)
UNION ALL SELECT 'gpu_release_reservation() (038 gpu prepaid)',
       EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'gpu_release_reservation' AND pronamespace = 'public'::regnamespace)
UNION ALL SELECT 'saved_llm_models (038 saved llm)', to_regclass('public.saved_llm_models') IS NOT NULL
UNION ALL SELECT 'serverless_endpoints (041)', to_regclass('public.serverless_endpoints') IS NOT NULL
UNION ALL SELECT 'orders_deployment_key (038 gpu prepaid unique index)', to_regclass('public.orders_deployment_key') IS NOT NULL
UNION ALL SELECT 'deployments_wallet_reservation_key (038 gpu prepaid)', to_regclass('public.deployments_wallet_reservation_key') IS NOT NULL;

-- 1b. deployments columns added by 038 GPU prepaid
SELECT column_name, data_type
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'deployments'
  AND column_name IN ('duration_hours', 'reserved_until', 'wallet_reservation_id', 'order_id', 'coupon_code', 'billing_mode')
ORDER BY column_name;

-- 2. 039/040 provider onboarding and archival columns (expected present), 042 columns (expected absent)
SELECT column_name, data_type, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public' AND table_name = 'gpu_providers'
ORDER BY ordinal_position;

-- 3. 042-045 must not exist yet
SELECT 'gpu_providers.operational_status (042)' AS object,
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_providers' AND column_name = 'operational_status') AS present
UNION ALL SELECT 'gpu_providers.owner_user_id (042)',
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_providers' AND column_name = 'owner_user_id')
UNION ALL SELECT 'gpu_listings.listing_source (043)',
       EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_listings' AND column_name = 'listing_source')
UNION ALL SELECT 'customer_gpu_catalog view (043)', to_regclass('public.customer_gpu_catalog') IS NOT NULL
UNION ALL SELECT 'orders_deployment_status_guard trigger (044)',
       EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'orders_deployment_status_guard' AND NOT tgisinternal)
UNION ALL SELECT 'coupon_reserve() (045)',
       EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'coupon_reserve' AND pronamespace = 'public'::regnamespace);

-- 4. 038's unique orders.deployment_id: duplicates would make 038 fail (expected: no rows)
SELECT deployment_id, count(*) AS orders, array_agg(status ORDER BY created_at) AS statuses
FROM public.orders
WHERE deployment_id IS NOT NULL
GROUP BY deployment_id
HAVING count(*) > 1;

-- 4a. Deployment-linked orders by status (044 projects these; IXO01 forbids completed/cancelled -> running)
SELECT o.status AS order_status, d.status AS deployment_status, count(*)
FROM public.orders o
LEFT JOIN public.deployments d ON d.id = o.deployment_id
WHERE o.deployment_id IS NOT NULL
GROUP BY 1, 2
ORDER BY 1, 2;

-- 4b. (only if 038 GPU prepaid is present) coupons and redemptions that 045 will start limiting
SELECT c.code, c.max_uses, c.per_user_limit, c.valid_until, count(r.*) AS redemptions
FROM public.coupons c
LEFT JOIN public.coupon_redemptions r ON r.coupon_code = c.code
GROUP BY c.code, c.max_uses, c.per_user_limit, c.valid_until
ORDER BY c.code;

-- 5. P1 backfill input: providers by legacy status, onboarding status and archival
SELECT status, onboarding_status, (archived_at IS NOT NULL) AS archived, count(*)
FROM public.gpu_providers
GROUP BY 1, 2, 3
ORDER BY 1, 2, 3;

-- 5a. Legacy status values 042's mapping does not know (expected: no rows)
SELECT status, count(*)
FROM public.gpu_providers
WHERE status IS NULL OR status NOT IN ('active', 'inactive', 'pending', 'maintenance', 'suspended')
GROUP BY status;

-- 6. C1 input: listings by provider and status (043 marks every existing row 'platform')
SELECT l.provider_id, p.name AS provider, p.status AS provider_status, l.status AS listing_status, count(*) AS listings,
       sum(l.quantity) AS quantity
FROM public.gpu_listings l
LEFT JOIN public.gpu_providers p ON p.id = l.provider_id
GROUP BY 1, 2, 3, 4
ORDER BY 2 NULLS FIRST, 4;

-- 6a. Listings pointing at a missing provider (043's FK RESTRICT would fail; expected: none)
SELECT l.id, l.name, l.provider_id
FROM public.gpu_listings l
WHERE l.provider_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.gpu_providers p WHERE p.id = l.provider_id);

-- 6b. (only if 038 GPU prepaid is present) deployments holding a live wallet reservation, for the 044 swap window
SELECT d.status, d.billing_mode, count(*)
FROM public.deployments d
WHERE d.wallet_reservation_id IS NOT NULL
GROUP BY 1, 2
ORDER BY 1, 2;

-- 7. The 022 marker: its 23 own idx_*_fk indexes, plus any extra idx_*_fk names (039/040 add two)
SELECT relname, relname = ANY (ARRAY[
  'idx_api_keys_organization_id_fk', 'idx_audit_logs_organization_id_fk', 'idx_deployments_listing_id_fk',
  'idx_deployments_organization_id_fk', 'idx_gpu_listings_provider_id_fk', 'idx_inference_requests_api_key_id_fk',
  'idx_inference_requests_deployment_id_fk', 'idx_inference_requests_organization_id_fk',
  'idx_notebook_sessions_deployment_id_fk', 'idx_order_reviews_user_id_fk', 'idx_orders_deployment_id_fk',
  'idx_orders_organization_id_fk', 'idx_routing_decisions_api_key_id_fk', 'idx_routing_decisions_organization_id_fk',
  'idx_saved_gpu_listings_listing_id_fk', 'idx_usage_records_deployment_id_fk', 'idx_usage_records_order_id_fk',
  'idx_usage_records_organization_id_fk', 'idx_user_access_policies_organization_id_fk',
  'idx_wallet_accounts_organization_id_fk', 'idx_wallet_transactions_order_id_fk',
  'idx_wallet_transactions_parent_transaction_id_fk', 'idx_wallet_transactions_wallet_id_fk']) AS from_022
FROM pg_class
WHERE relkind = 'i' AND relnamespace = 'public'::regnamespace AND relname LIKE 'idx\_%\_fk'
ORDER BY 2, 1;

-- 8. Triggers on the tables 042-044 change (a foreign trigger could write gpu_providers.status behind 042's back)
SELECT c.relname AS table_name, t.tgname, pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
WHERE NOT t.tgisinternal AND c.relnamespace = 'public'::regnamespace
  AND c.relname IN ('gpu_providers', 'gpu_listings', 'orders', 'deployments', 'coupons', 'coupon_redemptions')
ORDER BY 1, 2;

-- 9. Grants: anon/authenticated must have nothing on these tables; 021's events are SELECT/INSERT for service_role
SELECT table_name, grantee, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
FROM information_schema.role_table_grants
WHERE table_schema = 'public'
  AND table_name IN ('gpu_providers', 'gpu_listings', 'orders', 'deployments', 'deployment_events', 'coupons', 'coupon_redemptions')
  AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC')
GROUP BY 1, 2
ORDER BY 1, 2;

-- 9a. RLS state on the same tables
SELECT relname, relrowsecurity AS rls_enabled, relforcerowsecurity AS rls_forced
FROM pg_class
WHERE relnamespace = 'public'::regnamespace
  AND relname IN ('gpu_providers', 'gpu_listings', 'orders', 'deployments', 'deployment_events', 'coupons', 'coupon_redemptions')
ORDER BY 1;

-- 10. Roles 043/045 grant to (service_role must exist; nothing is granted to anon/authenticated)
SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname IN ('service_role', 'anon', 'authenticated', 'postgres') ORDER BY 1;

-- 11. Wallet reservation consistency
-- 11a. Reservations by kind and state; held ones past expiry are the reconciler's backlog
SELECT kind, status, count(*) AS reservations, sum(amount) AS amount,
       count(*) FILTER (WHERE status = 'held' AND expires_at < now()) AS held_past_expiry
FROM public.wallet_reservations
GROUP BY 1, 2
ORDER BY 1, 2;

-- 11b. Wallets whose active holds exceed the balance (expected: none; wallet_reserve refuses this)
SELECT w.user_id, w.balance, sum(r.amount) AS held
FROM public.wallets w
JOIN public.wallet_reservations r ON r.user_id = w.user_id AND r.status = 'held' AND r.expires_at > now()
GROUP BY w.user_id, w.balance
HAVING sum(r.amount) > w.balance;

-- 11c. Settled reservations whose settlement transaction is missing (expected: none)
SELECT r.id, r.kind, r.settled_amount
FROM public.wallet_reservations r
WHERE r.status = 'settled'
  AND (r.settlement_transaction_id IS NULL
       OR NOT EXISTS (SELECT 1 FROM public.wallet_transactions t WHERE t.id = r.settlement_transaction_id));

-- 11d. Negative wallet balances (expected: none)
SELECT user_id, balance FROM public.wallets WHERE balance < 0;

-- 12. Constraint integrity: constraints left NOT VALID (each one is unchecked for old rows)
SELECT conrelid::regclass AS table_name, conname, contype
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace AND NOT convalidated
ORDER BY 1, 2;

-- 13. Security posture
-- 13a. SECURITY DEFINER functions without a pinned search_path (expected: none)
SELECT p.oid::regprocedure AS function
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
  AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) c WHERE c LIKE 'search_path=%');

-- 13b. Application functions anon/authenticated can execute (extension built-ins such as pgcrypto excluded; trigger and
--      event-trigger functions excluded because they cannot be called directly, e.g. Supabase's rls_auto_enable())
SELECT p.oid::regprocedure AS function
FROM pg_proc p
WHERE p.pronamespace = 'public'::regnamespace
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
  AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
ORDER BY 1;

-- 13c. Public tables without RLS, and any table privilege held by anon/authenticated (expected: none for both)
SELECT relname AS table_without_rls FROM pg_class
WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity ORDER BY 1;

SELECT table_name, grantee, string_agg(privilege_type, ', ' ORDER BY privilege_type) AS privileges
FROM information_schema.role_table_grants
WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
GROUP BY 1, 2 ORDER BY 1, 2;
