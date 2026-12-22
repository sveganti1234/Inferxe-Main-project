-- Read-only verification of inferxe_Development (project iohvfpiadlonhyvkoohz) for the Supabase Dashboard SQL Editor.
-- Development only, never production. Every batch is ONE SELECT: the SQL Editor shows only the last statement's
-- result, and one failing statement aborts its run. Run each batch separately (select its text, then Run), and save
-- each result (for example as CSV) for docs/handoff/DATABASE_STATUS.md.
-- Nothing here writes, locks for long, or changes settings. BATCH 6 needs 038 (see BATCH 2).
-- Tested 2026-12-17 on a LOCAL restore of the 2026-12-16 dev schema dump: every batch runs; BATCH 6 fails there because 038 is absent.

-- ================================================================================================================
-- BATCH 0 - Who holds the database connections (session pooler EMAXCONNSESSION investigation)
-- Supavisor's server connections show up here. application_name 'inferxe-notifications-db' marks our notifications
-- pool (after 2026-12-17); other names are other clients. Long "idle" rows that never change are slot holders.
SELECT usename, coalesce(application_name, '') AS application_name, coalesce(host(client_addr), 'local') AS client,
       backend_type, state, count(*) AS connections, min(backend_start) AS oldest_connection,
       max(now() - state_change) AS longest_in_current_state
FROM pg_stat_activity
WHERE datname IS NOT NULL
GROUP BY 1, 2, 3, 4, 5
ORDER BY connections DESC, oldest_connection;

-- ================================================================================================================
-- BATCH 0b - Connection limits and idle timeouts in effect
SELECT name, setting, unit FROM pg_settings
WHERE name IN ('max_connections', 'superuser_reserved_connections', 'reserved_connections', 'idle_session_timeout',
               'idle_in_transaction_session_timeout', 'statement_timeout')
ORDER BY name;

-- ================================================================================================================
-- BATCH 1 - Migration state: the same markers `database/scripts/migrate.py status` uses (this branch, plus
--           038-045 from docs/handoff/patches/post-merge-registry.patch). Catalogue checks only: safe when objects are missing.
SELECT migration, CASE WHEN applied THEN 'applied' ELSE 'NOT applied' END AS state FROM (
SELECT 00 AS ord, '009_deployment_provider_instances.sql' AS migration, (select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'deployments' and column_name = 'provider_id')) AS applied
UNION ALL
SELECT 01 AS ord, '015_customer_workspace_files_revoke_public.sql' AS migration, (select to_regclass('public.customer_workspace_files') is not null and not has_table_privilege('authenticated', 'public.customer_workspace_files', 'SELECT')) AS applied
UNION ALL
SELECT 02 AS ord, '014_gpu_health_history_cleanup.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'gpu_health_history_health_status_check') and not has_table_privilege('service_role', 'public.gpu_health_history', 'UPDATE')) AS applied
UNION ALL
SELECT 03 AS ord, '013_revoke_public_function_execute.sql' AS migration, (select bool_and(to_regprocedure(f) is not null and not has_function_privilege('anon', f, 'EXECUTE')) from unnest(array['public.admin_set_customer_plan(text,text,timestamptz,timestamptz,text,text)', 'public.bump_admin_session_version()', 'public.set_updated_at()']) as f) AS applied
UNION ALL
SELECT 04 AS ord, '008_routing_decisions.sql' AS migration, (select to_regclass('public.routing_decisions') is not null) AS applied
UNION ALL
SELECT 05 AS ord, '007_document_metadata_tenant_isolation.sql' AS migration, (select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'document_metadata' and column_name = 'visibility')) AS applied
UNION ALL
SELECT 06 AS ord, '016_customer_storage_usage.sql' AS migration, (select to_regprocedure('public.customer_storage_used_bytes(text)') is not null) AS applied
UNION ALL
SELECT 07 AS ord, '017_rate_limit_counters.sql' AS migration, (select to_regprocedure('public.rate_limit_hit(text[],integer[])') is not null) AS applied
UNION ALL
SELECT 08 AS ord, '018_payment_orders.sql' AS migration, (select to_regclass('public.payment_orders') is not null) AS applied
UNION ALL
SELECT 09 AS ord, '013_persistent_storage_volumes.sql' AS migration, (select to_regclass('public.storage_volumes') is not null) AS applied
UNION ALL
SELECT 10 AS ord, '015_persistent_volume_files.sql' AS migration, (select to_regclass('public.storage_volume_files') is not null) AS applied
UNION ALL
SELECT 11 AS ord, '016_api_key_scopes.sql' AS migration, (select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'api_keys' and column_name = 'scopes')) AS applied
UNION ALL
SELECT 12 AS ord, '017_persistent_volume_limits.sql' AS migration, (select to_regclass('public.storage_volume_egress_monthly') is not null) AS applied
UNION ALL
SELECT 13 AS ord, '018_persistent_volume_download_refund.sql' AS migration, (select to_regprocedure('public.storage_volume_refund_download') is not null or exists (select 1 from pg_proc where proname = 'storage_volume_refund_download')) AS applied
UNION ALL
SELECT 14 AS ord, '005_admin_permissions.sql' AS migration, (select to_regclass('public.admin_permissions') is not null and to_regclass('public.admin_role_permissions') is not null) AS applied
UNION ALL
SELECT 15 AS ord, '019_inference_request_cost_precision.sql' AS migration, (select coalesce((select numeric_scale = 8 from information_schema.columns where table_schema = 'public' and table_name = 'inference_requests' and column_name = 'cost'), false)) AS applied
UNION ALL
SELECT 16 AS ord, '020_llm_model_endpoints.sql' AS migration, (select to_regclass('public.llm_model_endpoints') is not null) AS applied
UNION ALL
SELECT 17 AS ord, '021_deployment_events.sql' AS migration, (select to_regclass('public.deployment_events') is not null) AS applied
UNION ALL
SELECT 18 AS ord, '021_deployments_hourly_rate_precision.sql' AS migration, (select coalesce((select numeric_scale = 4 from information_schema.columns where table_schema = 'public' and table_name = 'deployments' and column_name = 'hourly_rate'), false)) AS applied
UNION ALL
SELECT 19 AS ord, '022_fk_indexes_and_numeric_nan_guards.sql' AS migration, (select (select count(*) from pg_constraint where connamespace = 'public'::regnamespace and conname like '%\_not\_nan') = 19 and (select count(*) from pg_class where relkind = 'i' and relnamespace = 'public'::regnamespace and relname = any (array['idx_api_keys_organization_id_fk', 'idx_audit_logs_organization_id_fk', 'idx_deployments_listing_id_fk', 'idx_deployments_organization_id_fk', 'idx_gpu_listings_provider_id_fk', 'idx_inference_requests_api_key_id_fk', 'idx_inference_requests_deployment_id_fk', 'idx_inference_requests_organization_id_fk', 'idx_notebook_sessions_deployment_id_fk', 'idx_order_reviews_user_id_fk', 'idx_orders_deployment_id_fk', 'idx_orders_organization_id_fk', 'idx_routing_decisions_api_key_id_fk', 'idx_routing_decisions_organization_id_fk', 'idx_saved_gpu_listings_listing_id_fk', 'idx_usage_records_deployment_id_fk', 'idx_usage_records_order_id_fk', 'idx_usage_records_organization_id_fk', 'idx_user_access_policies_organization_id_fk', 'idx_wallet_accounts_organization_id_fk', 'idx_wallet_transactions_order_id_fk', 'idx_wallet_transactions_parent_transaction_id_fk', 'idx_wallet_transactions_wallet_id_fk'])) = 23) AS applied
UNION ALL
SELECT 20 AS ord, '023_inference_billing_detail_and_wallet_integrity.sql' AS migration, (select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'inference_requests' and column_name = 'usd_inr_rate') and to_regclass('public.wallet_transactions_idempotency_key_unique') is not null and exists (select 1 from pg_constraint where conname = 'wallets_user_id_fkey')) AS applied
UNION ALL
SELECT 21 AS ord, '024_wallet_balance_floor_and_append_only_ledger.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'wallets_balance_non_negative') and exists (select 1 from pg_trigger where tgname = 'wallet_transactions_append_only')) AS applied
UNION ALL
SELECT 22 AS ord, '025_wallet_reservations.sql' AS migration, (select to_regclass('public.wallet_reservation_events') is not null and to_regprocedure('public.wallet_expire_reservations(integer)') is not null) AS applied
UNION ALL
SELECT 23 AS ord, '026_model_free_flag_and_positive_gpu_prices.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'llm_model_endpoints_is_free_valid') and exists (select 1 from pg_constraint where conname = 'gpu_listings_hourly_price_positive')) AS applied
UNION ALL
SELECT 24 AS ord, '027_gpu_usage_billing.sql' AS migration, (select to_regprocedure('public.usage_charge(uuid)') is not null and exists (select 1 from pg_trigger where tgname = 'usage_records_derive_billing')) AS applied
UNION ALL
SELECT 25 AS ord, '029_wallet_transaction_currency_audit.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'wallet_transactions_conversion_valid')) AS applied
UNION ALL
SELECT 26 AS ord, '030_llm_request_billing_links.sql' AS migration, (select to_regclass('public.inference_requests_client_request_key') is not null and exists (select 1 from pg_trigger where tgname = 'inference_requests_billing_links')) AS applied
UNION ALL
SELECT 27 AS ord, '031_notebook_usage_integrity.sql' AS migration, (select to_regclass('public.usage_records_notebook_run_key') is not null and exists (select 1 from pg_constraint where conname = 'notebook_sessions_run_window_valid')) AS applied
UNION ALL
SELECT 28 AS ord, '032_wallet_hold_protection.sql' AS migration, (select exists (select 1 from pg_trigger where tgrelid = 'public.wallets'::regclass and tgname = 'wallets_protect_holds')) AS applied
UNION ALL
SELECT 29 AS ord, '033_financial_integrity_hardening.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'wallet_transactions_currency_valid') and exists (select 1 from pg_trigger where tgname = 'wallet_transactions_refund_link')) AS applied
UNION ALL
SELECT 30 AS ord, '034_api_key_hash_format.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'api_keys_secret_hash_valid')) AS applied
UNION ALL
SELECT 31 AS ord, '035_wallet_reservation_expiry_schedule.sql' AS migration, (select case when not exists (select 1 from pg_available_extensions where name = 'pg_cron') then true when to_regclass('cron.job') is null then false else (xpath('/row/n/text()', query_to_xml('select count(*) as n from cron.job where jobname = ''inferxe-wallet-expire-reservations'' and active', false, true, '')))[1]::text::int = 1 end) AS applied
UNION ALL
SELECT 32 AS ord, '036_refund_link_counts_only_effective_credits.sql' AS migration, (select coalesce((select pg_get_functiondef(f::oid) like '%NOT IN (''failed'', ''reversed'')%' from to_regprocedure('public.wallet_transactions_refund_link()') f where f is not null), false)) AS applied
UNION ALL
SELECT 33 AS ord, '037_llm_reservation_source_and_subpaisa_carry.sql' AS migration, (select to_regclass('public.wallet_subpaisa_balances') is not null and to_regclass('public.wallet_subpaisa_entries') is not null and to_regprocedure('public.wallet_settle_llm_usage(text,uuid,text,numeric,text)') is not null) AS applied
UNION ALL
SELECT 34 AS ord, '038_saved_llm_models.sql' AS migration, (select to_regclass('public.saved_llm_models') is not null) AS applied
UNION ALL
SELECT 35 AS ord, '038_gpu_prepaid_billing_and_coupons.sql' AS migration, (select to_regclass('public.coupons') is not null and to_regclass('public.coupon_redemptions') is not null and to_regprocedure('public.gpu_settle_reservation(text,uuid,uuid,uuid,numeric,text)') is not null and to_regprocedure('public.gpu_release_reservation(text,uuid,text)') is not null) AS applied
UNION ALL
SELECT 36 AS ord, '039_provider_onboarding.sql' AS migration, (select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'gpu_providers' and column_name = 'onboarding_status') and exists (select 1 from pg_constraint where conname = 'gpu_providers_onboarding_status_check')) AS applied
UNION ALL
SELECT 37 AS ord, '040_provider_archival.sql' AS migration, (select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'gpu_providers' and column_name = 'archived_at') and exists (select 1 from pg_constraint where conname = 'gpu_providers_archived_by_fkey')) AS applied
UNION ALL
SELECT 38 AS ord, '041_serverless_endpoints_and_jobs.sql' AS migration, (select to_regclass('public.serverless_endpoints') is not null and to_regclass('public.serverless_jobs') is not null and to_regclass('public.serverless_endpoint_events') is not null) AS applied
UNION ALL
SELECT 39 AS ord, '042_provider_operational_status.sql' AS migration, (select exists (select 1 from pg_constraint where conname = 'gpu_providers_status_mirrors_operational') and exists (select 1 from pg_trigger where tgname = 'gpu_providers_sync_legacy_status' and not tgisinternal)) AS applied
UNION ALL
SELECT 40 AS ord, '043_gpu_catalogue_listing_source.sql' AS migration, (select to_regclass('public.customer_gpu_catalog') is not null and exists (select 1 from pg_constraint where conname = 'gpu_listings_listing_source_valid') and exists (select 1 from pg_trigger where tgname = 'gpu_listings_guard' and not tgisinternal)) AS applied
UNION ALL
SELECT 41 AS ord, '044_gpu_order_projection.sql' AS migration, (select to_regprocedure('public.gpu_lock_deployment_order(text,uuid,uuid)') is not null and exists (select 1 from pg_trigger where tgname = 'orders_deployment_status_guard' and not tgisinternal)) AS applied
UNION ALL
SELECT 42 AS ord, '045_coupon_reserve.sql' AS migration, (select to_regprocedure('public.coupon_reserve(text,text,numeric,text,text)') is not null and to_regprocedure('public.coupon_release_redemption(text,uuid)') is not null) AS applied
) m ORDER BY ord;

-- ================================================================================================================
-- BATCH 2 - Objects 038-045 add (present / absent). Decides whether BATCH 6 can run.
SELECT object, present FROM (VALUES
  (1, '038 gpu prepaid: table coupons', to_regclass('public.coupons') IS NOT NULL),
  (2, '038 gpu prepaid: table coupon_redemptions', to_regclass('public.coupon_redemptions') IS NOT NULL),
  (3, '038 gpu prepaid: gpu_settle_reservation()', EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'gpu_settle_reservation' AND pronamespace = 'public'::regnamespace)),
  (4, '038 gpu prepaid: gpu_release_reservation()', EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'gpu_release_reservation' AND pronamespace = 'public'::regnamespace)),
  (5, '038 gpu prepaid: index orders_deployment_key', to_regclass('public.orders_deployment_key') IS NOT NULL),
  (6, '038 gpu prepaid: deployments.wallet_reservation_id', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'deployments' AND column_name = 'wallet_reservation_id')),
  (7, '038 saved llm: table saved_llm_models', to_regclass('public.saved_llm_models') IS NOT NULL),
  (8, '039 onboarding: gpu_providers.onboarding_status', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_providers' AND column_name = 'onboarding_status')),
  (9, '040 archival: gpu_providers.archived_at', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_providers' AND column_name = 'archived_at')),
  (10, '041 serverless: table serverless_endpoints', to_regclass('public.serverless_endpoints') IS NOT NULL),
  (11, '042: gpu_providers.operational_status', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_providers' AND column_name = 'operational_status')),
  (12, '043: gpu_listings.listing_source', EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'gpu_listings' AND column_name = 'listing_source')),
  (13, '043: view customer_gpu_catalog', to_regclass('public.customer_gpu_catalog') IS NOT NULL),
  (14, '044: trigger orders_deployment_status_guard', EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'orders_deployment_status_guard' AND NOT tgisinternal)),
  (15, '045: coupon_reserve()', EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'coupon_reserve' AND pronamespace = 'public'::regnamespace)),
  (16, '021: table deployment_events', to_regclass('public.deployment_events') IS NOT NULL)
) v(ord, object, present) ORDER BY ord;

-- ================================================================================================================
-- BATCH 3 - Integrity checks. Every row's `found` should equal `expected`.
SELECT check_name, found, expected FROM (
  SELECT 1 AS ord, 'orders sharing one deployment_id (038 unique index would fail)' AS check_name,
         (SELECT count(*) FROM (SELECT deployment_id FROM public.orders WHERE deployment_id IS NOT NULL GROUP BY 1 HAVING count(*) > 1) d) AS found, 0 AS expected
  UNION ALL SELECT 2, 'listings pointing at a missing provider (043 FK)',
         (SELECT count(*) FROM public.gpu_listings l WHERE l.provider_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.gpu_providers p WHERE p.id = l.provider_id)), 0
  UNION ALL SELECT 3, 'providers with a status 042 does not map',
         (SELECT count(*) FROM public.gpu_providers WHERE status IS NULL OR status NOT IN ('active', 'inactive', 'pending', 'maintenance', 'suspended')), 0
  UNION ALL SELECT 4, 'listings with quantity < 0 or price <= 0',
         (SELECT count(*) FROM public.gpu_listings WHERE quantity < 0 OR hourly_price <= 0), 0
  UNION ALL SELECT 5, 'negative wallet balances',
         (SELECT count(*) FROM public.wallets WHERE balance < 0), 0
  UNION ALL SELECT 6, 'wallets whose live holds exceed the balance',
         (SELECT count(*) FROM (SELECT w.user_id FROM public.wallets w JOIN public.wallet_reservations r ON r.user_id = w.user_id
           AND r.status = 'held' AND r.expires_at > now() GROUP BY w.user_id, w.balance HAVING sum(r.amount) > w.balance) x), 0
  UNION ALL SELECT 7, 'settled reservations without their settlement transaction',
         (SELECT count(*) FROM public.wallet_reservations r WHERE r.status = 'settled' AND (r.settlement_transaction_id IS NULL
           OR NOT EXISTS (SELECT 1 FROM public.wallet_transactions t WHERE t.id = r.settlement_transaction_id))), 0
  UNION ALL SELECT 8, 'held reservations past expiry (reconciler backlog, small is normal)',
         (SELECT count(*) FROM public.wallet_reservations WHERE status = 'held' AND expires_at < now() - interval '15 minutes'), 0
  UNION ALL SELECT 9, 'debits refunded beyond their amount (completed refunds)',
         (SELECT count(*) FROM public.wallet_transactions p WHERE p.direction = 'debit' AND p.amount <
           (SELECT coalesce(sum(r.amount), 0) FROM public.wallet_transactions r WHERE r.parent_transaction_id = p.id
             AND r.transaction_type = 'refund' AND r.status = 'completed')), 0
  UNION ALL SELECT 10, 'debits whose refunded_amount differs from their completed refunds',
         (SELECT count(*) FROM public.wallet_transactions p WHERE p.direction = 'debit' AND p.refunded_amount IS DISTINCT FROM
           (SELECT coalesce(sum(r.amount), 0) FROM public.wallet_transactions r WHERE r.parent_transaction_id = p.id
             AND r.transaction_type = 'refund' AND r.status = 'completed')
           AND (p.refunded_amount > 0 OR EXISTS (SELECT 1 FROM public.wallet_transactions r WHERE r.parent_transaction_id = p.id))), 0
  UNION ALL SELECT 11, 'refund rows without a parent debit',
         (SELECT count(*) FROM public.wallet_transactions r WHERE r.transaction_type = 'refund' AND r.parent_transaction_id IS NULL), 0
  UNION ALL SELECT 12, 'running deployment-linked orders whose deployment has ended (044 will project these)',
         (SELECT count(*) FROM public.orders o JOIN public.deployments d ON d.id = o.deployment_id
           WHERE o.status = 'running' AND d.status IN ('terminated', 'stopped', 'failed')), 0
  UNION ALL SELECT 13, 'constraints left NOT VALID',
         (SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND NOT convalidated), 0
  UNION ALL SELECT 14, 'foreign keys without a leading index',
         (SELECT count(*) FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
           AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] = c.conkey)), 0
  UNION ALL SELECT 15, 'public tables without RLS',
         (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity), 0
  UNION ALL SELECT 16, 'table privileges held by anon/authenticated/PUBLIC',
         (SELECT count(*) FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'PUBLIC')), 0
  UNION ALL SELECT 17, 'SECURITY DEFINER functions without a pinned search_path',
         (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
           AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) s WHERE s LIKE 'search_path=%')), 0
  UNION ALL SELECT 18, 'application functions executable by anon/authenticated',
         (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
           AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
           AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
           AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))), 0
  UNION ALL SELECT 19, 'views not using security_invoker',
         (SELECT count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'v'
           AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)), 0
  UNION ALL SELECT 20, 'active superadmins (exactly one expected)',
         (SELECT count(*) FROM public.admin_users WHERE role = 'superadmin' AND is_active), 1
) c ORDER BY ord;

-- ================================================================================================================
-- BATCH 4 - GPU providers and listings snapshot (P1/C1 backfill input)
SELECT kind, grouping_key, rows FROM (
  SELECT 1 AS ord, 'provider status / onboarding / archived' AS kind,
         concat_ws(' / ', status, onboarding_status, CASE WHEN archived_at IS NULL THEN 'live' ELSE 'archived' END) AS grouping_key, count(*) AS rows
  FROM public.gpu_providers GROUP BY 3
  UNION ALL
  SELECT 2, 'listings by provider / provider status / listing status',
         concat_ws(' / ', coalesce(p.name, '(no provider)'), coalesce(p.status, '-'), l.status), count(*)
  FROM public.gpu_listings l LEFT JOIN public.gpu_providers p ON p.id = l.provider_id GROUP BY 3
) s ORDER BY ord, grouping_key;

-- ================================================================================================================
-- BATCH 5 - Orders, deployments, reservations and refunds snapshot
SELECT area, grouping_key, rows, amount FROM (
  SELECT 1 AS ord, 'deployment-linked orders: order status / deployment status' AS area,
         concat_ws(' / ', o.status, coalesce(d.status, '(deployment missing)')) AS grouping_key, count(*) AS rows, sum(o.total_cost) AS amount
  FROM public.orders o LEFT JOIN public.deployments d ON d.id = o.deployment_id WHERE o.deployment_id IS NOT NULL GROUP BY 3
  UNION ALL SELECT 2, 'orders without a deployment: status', o.status, count(*), sum(o.total_cost)
  FROM public.orders o WHERE o.deployment_id IS NULL GROUP BY 3
  UNION ALL SELECT 3, 'wallet reservations: kind / status', concat_ws(' / ', kind, status), count(*), sum(amount)
  FROM public.wallet_reservations GROUP BY 3
  UNION ALL SELECT 4, 'wallet transactions: type / direction / status', concat_ws(' / ', transaction_type, direction, status), count(*), sum(amount)
  FROM public.wallet_transactions GROUP BY 3
) s ORDER BY ord, grouping_key;

-- ================================================================================================================
-- BATCH 6 - ONLY IF BATCH 2 shows `coupons` present (038 GPU prepaid). Otherwise it fails with
--           "relation public.coupons does not exist", which itself confirms 038 is missing.
SELECT area, grouping_key, detail FROM (
  SELECT 1 AS ord, 'coupon' AS area, c.code AS grouping_key,
         format('active=%s max_uses=%s per_user_limit=%s valid_until=%s redemptions=%s',
                c.is_active, coalesce(c.max_uses::text, 'unlimited'), coalesce(c.per_user_limit::text, 'unlimited'),
                coalesce(c.valid_until::text, 'none'), (SELECT count(*) FROM public.coupon_redemptions r WHERE r.coupon_code = c.code)) AS detail
  FROM public.coupons c
  UNION ALL SELECT 2, 'redemptions without a deployment (unlinked)', '-',
         (SELECT count(*) FROM public.coupon_redemptions WHERE deployment_id IS NULL)::text
  UNION ALL SELECT 3, 'prepaid deployments: status / billing_mode', concat_ws(' / ', d.status, d.billing_mode), count(*)::text
  FROM public.deployments d WHERE d.wallet_reservation_id IS NOT NULL GROUP BY 3
) s ORDER BY ord, grouping_key;

-- ================================================================================================================
-- BATCH 7 - Security detail: names behind any non-zero row 13-19 of BATCH 3 (no rows = clean)
SELECT check_name, object FROM (
  SELECT 1 AS ord, 'NOT VALID constraint' AS check_name, conrelid::regclass::text || '.' || conname AS object
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND NOT convalidated
  UNION ALL SELECT 2, 'FK without leading index', c.conrelid::regclass::text || '.' || c.conname
  FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace
    AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] = c.conkey)
  UNION ALL SELECT 3, 'table without RLS', relname::text
  FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity
  UNION ALL SELECT 4, 'grant to ' || grantee, table_name || ': ' || privilege_type
  FROM information_schema.role_table_grants WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  UNION ALL SELECT 5, 'SECURITY DEFINER without search_path', p.oid::regprocedure::text
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prosecdef
    AND NOT EXISTS (SELECT 1 FROM unnest(coalesce(p.proconfig, '{}')) s WHERE s LIKE 'search_path=%')
  UNION ALL SELECT 6, 'function executable by anon/authenticated', p.oid::regprocedure::text
  FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    AND p.prorettype NOT IN ('trigger'::regtype, 'event_trigger'::regtype)
    AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
  UNION ALL SELECT 7, 'view without security_invoker', c.relname::text
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY (c.reloptions), false)
) s ORDER BY ord, object;

-- ================================================================================================================
-- BATCH 8 - Admin / Super Admin boundaries and audit coverage (input for the pending business decision)
SELECT area, grouping_key, detail FROM (
  SELECT 1 AS ord, 'admin users: role / active' AS area, concat_ws(' / ', role, CASE WHEN is_active THEN 'active' ELSE 'inactive' END) AS grouping_key,
         count(*)::text AS detail FROM public.admin_users GROUP BY 3
  UNION ALL SELECT 2, 'permissions per role', rp.role, string_agg(p.name, ', ' ORDER BY p.name)
  FROM public.admin_role_permissions rp JOIN public.admin_permissions p ON p.id = rp.permission_id GROUP BY rp.role
  UNION ALL SELECT 3, 'live admin sessions by role', u.role, count(*)::text
  FROM public.admin_sessions s JOIN public.admin_users u ON u.id = s.admin_user_id
  WHERE s.revoked_at IS NULL AND s.expires_at > now() GROUP BY u.role
  UNION ALL SELECT 4, 'audit_logs actions, last 30 days', action, count(*)::text
  FROM public.audit_logs WHERE created_at > now() - interval '30 days' GROUP BY action
) s ORDER BY ord, grouping_key;
