"""
Status and one-at-a-time application of the pending migrations (005_admin_permissions, 007, 008, 013-018 in both chains,
019, 020, 021 (three files), 022, 023, 024, 025, 026, 027, 029, 030, 031, 032, 033, 034, 035, 036, 037, 038; 028 is held for business decisions), for the operator who has the
approvals. It never reads .env files: the target is MIGRATION_DATABASE_URL, set by hand for the session.

  status                       read-only session (refused writes): which migrations are applied, and what each needs
  apply <file> --confirm <file>  apply one file with psql (ON_ERROR_STOP, lock_timeout 5s), then re-check it

`apply` refuses a file whose dependencies are not applied, a file that is already applied, and anything not in the
list below. It does not record approvals: check docs/MIGRATION_EXECUTION_PLAN.md (and run each file's section A)
first. Requires psql on PATH (or PG_BIN) for `apply`.
"""
import argparse
import os
import shutil
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

import psycopg2

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"

# file -> (read-only marker query returning true when applied, files it needs first, approvers)
PENDING = {
    "009_deployment_provider_instances.sql": (
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'deployments' and column_name = 'provider_id')",
        [], "diyal05"),
    "015_customer_workspace_files_revoke_public.sql": (
        "select to_regclass('public.customer_workspace_files') is not null and not "
        "has_table_privilege('authenticated', 'public.customer_workspace_files', 'SELECT')", [], "Anjana (approved)"),
    "014_gpu_health_history_cleanup.sql": (
        # 010 already creates a CHECK of that name; 014's distinguishing change is narrowing service_role.
        "select exists (select 1 from pg_constraint where conname = 'gpu_health_history_health_status_check') "
        "and not has_table_privilege('service_role', 'public.gpu_health_history', 'UPDATE')",
        [], "Anjana and Sathwik"),
    "013_revoke_public_function_execute.sql": (
        # all three functions 013 closes (one alone can already be closed by an earlier migration)
        "select bool_and(to_regprocedure(f) is not null and not has_function_privilege('anon', f, 'EXECUTE')) from unnest("
        "array['public.admin_set_customer_plan(text,text,timestamptz,timestamptz,text,text)', "
        "'public.bump_admin_session_version()', 'public.set_updated_at()']) as f", [], "Anjana"),
    "008_routing_decisions.sql": ("select to_regclass('public.routing_decisions') is not null", [], "diyal05 and Anjana"),
    "007_document_metadata_tenant_isolation.sql": (
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'document_metadata' and column_name = 'visibility')", [], "Jyothi and Anjana"),
    "016_customer_storage_usage.sql": (
        "select to_regprocedure('public.customer_storage_used_bytes(text)') is not null", [], "Anjana and Jyotirmayee"),
    "017_rate_limit_counters.sql": (
        "select to_regprocedure('public.rate_limit_hit(text[],integer[])') is not null", [], "Anjana"),
    "018_payment_orders.sql": ("select to_regclass('public.payment_orders') is not null", [], "Anjana and the wallet owner"),
    # Persistent volumes and API-key scopes (teammates, 2026-12-01): a separate chain sharing numbers 013-018.
    "013_persistent_storage_volumes.sql": ("select to_regclass('public.storage_volumes') is not null", [],
                                           "Jyotirmayee and Anjana"),
    "015_persistent_volume_files.sql": ("select to_regclass('public.storage_volume_files') is not null",
                                        ["013_persistent_storage_volumes.sql"], "Jyotirmayee and Anjana"),
    "016_api_key_scopes.sql": (
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'api_keys' and column_name = 'scopes')", [], "Jyotirmayee and Anjana"),
    "017_persistent_volume_limits.sql": ("select to_regclass('public.storage_volume_egress_monthly') is not null",
                                         ["015_persistent_volume_files.sql"], "Jyotirmayee and Anjana"),
    "018_persistent_volume_download_refund.sql": (
        "select to_regprocedure('public.storage_volume_refund_download') is not null or exists (select 1 from pg_proc "
        "where proname = 'storage_volume_refund_download')", ["017_persistent_volume_limits.sql"], "Jyotirmayee and Anjana"),
    # Added 2026-12-10. Each file is one transaction, so a failed apply leaves nothing half-done.
    "005_admin_permissions.sql": (
        "select to_regclass('public.admin_permissions') is not null and "
        "to_regclass('public.admin_role_permissions') is not null", [], "diyal05 and Anjana"),
    "019_inference_request_cost_precision.sql": (
        # coalesce: no row (inference_requests missing) must read as "not applied", not crash the status run
        "select coalesce((select numeric_scale = 8 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'inference_requests' and column_name = 'cost'), false)", [], "Anjana and divyateja2219"),
    "020_llm_model_endpoints.sql": ("select to_regclass('public.llm_model_endpoints') is not null", [],
                                    "Anjana and divyateja2219"),
    "021_deployment_events.sql": (
        "select to_regclass('public.deployment_events') is not null",
        ["009_deployment_provider_instances.sql"],
        "Anjana"),
    # Added 2026-12-11. coalesce: a missing deployments table reads as "not applied" instead of crashing status.
    "021_deployments_hourly_rate_precision.sql": (
        "select coalesce((select numeric_scale = 4 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'deployments' and column_name = 'hourly_rate'), false)", [], "Anjana"),
    # Registered 2026-12-24 (the file dates from 2026-12-15). Table AND 021's own policy: a table made by the ORM's
    # create_all (local databases) has no policy, so it does not read as applied.
    "021_llm_health_check_history.sql": (
        "select to_regclass('public.llm_health_check_history') is not null and exists (select 1 from pg_policies "
        "where schemaname = 'public' and tablename = 'llm_health_check_history' "
        "and policyname = 'Service role full access on llm_health_check_history')",
        [], "Sathvik and Anjana"),
    # Added 2026-12-11. Names only (pg_catalog), so it never fails when a table is missing; applied = all 19 + 23 exist.
    "022_fk_indexes_and_numeric_nan_guards.sql": (
        r"select (select count(*) from pg_constraint where connamespace = 'public'::regnamespace "
        r"and conname like '%\_not\_nan') = 19 and (select count(*) from pg_class where relkind = 'i' "
        # 022's own 23 index names: later idx_*_fk indexes (e.g. gpu_providers review columns) must not hide it
        r"and relnamespace = 'public'::regnamespace and relname = any (array["
        r"'idx_api_keys_organization_id_fk', 'idx_audit_logs_organization_id_fk', 'idx_deployments_listing_id_fk', "
        r"'idx_deployments_organization_id_fk', 'idx_gpu_listings_provider_id_fk', 'idx_inference_requests_api_key_id_fk', "
        r"'idx_inference_requests_deployment_id_fk', 'idx_inference_requests_organization_id_fk', "
        r"'idx_notebook_sessions_deployment_id_fk', 'idx_order_reviews_user_id_fk', 'idx_orders_deployment_id_fk', "
        r"'idx_orders_organization_id_fk', 'idx_routing_decisions_api_key_id_fk', 'idx_routing_decisions_organization_id_fk', "
        r"'idx_saved_gpu_listings_listing_id_fk', 'idx_usage_records_deployment_id_fk', 'idx_usage_records_order_id_fk', "
        r"'idx_usage_records_organization_id_fk', 'idx_user_access_policies_organization_id_fk', "
        r"'idx_wallet_accounts_organization_id_fk', 'idx_wallet_transactions_order_id_fk', "
        r"'idx_wallet_transactions_parent_transaction_id_fk', 'idx_wallet_transactions_wallet_id_fk'])) = 23",
        ["008_routing_decisions.sql", "018_payment_orders.sql", "020_llm_model_endpoints.sql"], "Anjana"),
    # Added 2026-12-11. All three parts (columns, unique index, wallet foreign key) must exist.
    "023_inference_billing_detail_and_wallet_integrity.sql": (
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'inference_requests' and column_name = 'usd_inr_rate') "
        "and to_regclass('public.wallet_transactions_idempotency_key_unique') is not null "
        "and exists (select 1 from pg_constraint where conname = 'wallets_user_id_fkey')",
        ["019_inference_request_cost_precision.sql", "022_fk_indexes_and_numeric_nan_guards.sql"], "Anjana"),
    # Added 2026-12-12 (approved by Anjana). Markers use catalog names only, so they never fail on a missing table.
    "024_wallet_balance_floor_and_append_only_ledger.sql": (
        "select exists (select 1 from pg_constraint where conname = 'wallets_balance_non_negative') "
        "and exists (select 1 from pg_trigger where tgname = 'wallet_transactions_append_only')",
        ["023_inference_billing_detail_and_wallet_integrity.sql"], "Anjana"),
    "025_wallet_reservations.sql": (
        "select to_regclass('public.wallet_reservation_events') is not null "
        "and to_regprocedure('public.wallet_expire_reservations(integer)') is not null",
        ["024_wallet_balance_floor_and_append_only_ledger.sql"], "Anjana"),
    "026_model_free_flag_and_positive_gpu_prices.sql": (
        "select exists (select 1 from pg_constraint where conname = 'llm_model_endpoints_is_free_valid') "
        "and exists (select 1 from pg_constraint where conname = 'gpu_listings_hourly_price_positive')",
        ["020_llm_model_endpoints.sql", "022_fk_indexes_and_numeric_nan_guards.sql"], "Anjana"),
    "027_gpu_usage_billing.sql": (
        "select to_regprocedure('public.usage_charge(uuid)') is not null "
        "and exists (select 1 from pg_trigger where tgname = 'usage_records_derive_billing')",
        ["024_wallet_balance_floor_and_append_only_ledger.sql", "025_wallet_reservations.sql"], "Anjana"),
    "029_wallet_transaction_currency_audit.sql": (
        "select exists (select 1 from pg_constraint where conname = 'wallet_transactions_conversion_valid')",
        ["024_wallet_balance_floor_and_append_only_ledger.sql"], "Anjana"),
    "030_llm_request_billing_links.sql": (
        "select to_regclass('public.inference_requests_client_request_key') is not null "
        "and exists (select 1 from pg_trigger where tgname = 'inference_requests_billing_links')",
        ["023_inference_billing_detail_and_wallet_integrity.sql", "025_wallet_reservations.sql"], "Anjana"),
    "031_notebook_usage_integrity.sql": (
        "select to_regclass('public.usage_records_notebook_run_key') is not null "
        "and exists (select 1 from pg_constraint where conname = 'notebook_sessions_run_window_valid')",
        ["027_gpu_usage_billing.sql"], "Anjana"),
    "032_wallet_hold_protection.sql": (
        "select exists (select 1 from pg_trigger where tgrelid = 'public.wallets'::regclass and tgname = 'wallets_protect_holds')",
        ["025_wallet_reservations.sql"], "Anjana"),
    "033_financial_integrity_hardening.sql": (
        "select exists (select 1 from pg_constraint where conname = 'wallet_transactions_currency_valid') "
        "and exists (select 1 from pg_trigger where tgname = 'wallet_transactions_refund_link')",
        ["018_payment_orders.sql", "024_wallet_balance_floor_and_append_only_ledger.sql"], "Anjana"),
    "034_api_key_hash_format.sql": (
        "select exists (select 1 from pg_constraint where conname = 'api_keys_secret_hash_valid')",
        [], "Anjana"),
    # Reads applied on a server without pg_cron (nothing to schedule there); otherwise exactly one active job.
    # query_to_xml keeps cron.job out of the parsed statement, so the marker runs where the schema does not exist.
    "035_wallet_reservation_expiry_schedule.sql": (
        "select case when not exists (select 1 from pg_available_extensions where name = 'pg_cron') then true "
        "when to_regclass('cron.job') is null then false "
        "else (xpath('/row/n/text()', query_to_xml('select count(*) as n from cron.job where jobname = "
        "''inferxe-wallet-expire-reservations'' and active', false, true, '')))[1]::text::int = 1 end",
        ["025_wallet_reservations.sql"], "Anjana"),
    "036_refund_link_counts_only_effective_credits.sql": (
        "select coalesce((select pg_get_functiondef(f::oid) like '%NOT IN (''failed'', ''reversed'')%' "
        "from to_regprocedure('public.wallet_transactions_refund_link()') f where f is not null), false)",
        ["033_financial_integrity_hardening.sql"], "Anjana"),
    "037_llm_reservation_source_and_subpaisa_carry.sql": (
        "select to_regclass('public.wallet_subpaisa_balances') is not null "
        "and to_regclass('public.wallet_subpaisa_entries') is not null "
        "and to_regprocedure('public.wallet_settle_llm_usage(text,uuid,text,numeric,text)') is not null",
        ["025_wallet_reservations.sql", "032_wallet_hold_protection.sql"], "Phase 2 Stage 1"),
    "038_saved_llm_models.sql": (
        # 038's effects, by shape, not by name: 000 makes the same table (so a 000-built database reads applied) and
        # inferxe_Development's copy has other constraint names (saved_llm_models_user_model_unique, char_length checks).
        # Columns and types, FK to profiles ON DELETE CASCADE, unique (user_id, model_id), a CHECK on each text column,
        # RLS on, nothing for anon/authenticated, SELECT/INSERT/UPDATE/DELETE for service_role (the saved-models API
        # reads, upserts and deletes: backend/api/supabaseApi.js).
        "select coalesce((select c.relrowsecurity "
        "and (select string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) "
        "|| case when a.attnotnull then ' not null' else '' end, ', ' order by a.attnum) "
        "from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) "
        "= 'id uuid not null, user_id text not null, model_id text not null, model_name text not null, "
        "provider text not null, playground_model_id text, created_at timestamp with time zone not null' "
        "and exists (select 1 from pg_constraint k join pg_attribute a on a.attrelid = c.oid and a.attnum = k.conkey[1] "
        "where k.conrelid = c.oid and k.contype = 'f' and cardinality(k.conkey) = 1 and a.attname = 'user_id' "
        "and k.confrelid = to_regclass('public.profiles') and k.confdeltype = 'c') "
        "and exists (select 1 from pg_index i where i.indrelid = c.oid and i.indisunique and i.indpred is null "
        "and i.indnatts = 2 and (select array_agg(a.attname::text order by a.attname) from pg_attribute a "
        "where a.attrelid = c.oid and a.attnum = any(i.indkey)) = array['model_id', 'user_id']) "
        "and (select count(distinct a.attname) from pg_constraint k join pg_attribute a on a.attrelid = c.oid "
        "and a.attnum = any(k.conkey) where k.conrelid = c.oid and k.contype = 'c' "
        "and a.attname in ('model_id', 'model_name', 'provider', 'playground_model_id')) = 4 "
        "and not has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE') "
        "and not has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE') "
        "and has_table_privilege('service_role', c.oid, 'SELECT') and has_table_privilege('service_role', c.oid, 'INSERT') "
        "and has_table_privilege('service_role', c.oid, 'UPDATE') and has_table_privilege('service_role', c.oid, 'DELETE') "
        "from pg_class c where c.oid = to_regclass('public.saved_llm_models')), false)",
        [], "Pending owner/database approval"),
    "038_gpu_prepaid_billing_and_coupons.sql": (
        # Post-038 wallet_reserve allows gpu_runtime TTL above the legacy 86400 ceiling.
        "select coalesce((select pg_get_functiondef(f::oid) like '%691200%' "
        "from to_regprocedure('public.wallet_reserve(text,text,numeric,text,integer,jsonb)') f "
        "where f is not null), false) "
        "and to_regprocedure('public.gpu_settle_reservation(text,uuid,uuid,uuid,numeric,text)') is not null "
        "and to_regclass('public.coupons') is not null",
        ["024_wallet_balance_floor_and_append_only_ledger.sql", "025_wallet_reservations.sql",
         "027_gpu_usage_billing.sql", "032_wallet_hold_protection.sql"],
        "Prepaid GPU Billing"),
    "041_serverless_endpoints_and_jobs.sql": (
        "select to_regclass('public.serverless_endpoints') is not null "
        "and to_regclass('public.serverless_jobs') is not null "
        "and to_regclass('public.serverless_endpoint_events') is not null",
        [], "Pending local/dev approval"),
    "039_provider_onboarding.sql": (
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'gpu_providers' and column_name = 'onboarding_status') "
        "and exists (select 1 from pg_constraint where conname = 'gpu_providers_onboarding_status_check')",
        [], "Provider onboarding (Diya)"),
    "040_provider_archival.sql": (
        "select exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'gpu_providers' and column_name = 'archived_at') "
        "and exists (select 1 from pg_constraint where conname = 'gpu_providers_archived_by_fkey')",
        [], "Provider onboarding (Diya)"),
    "042_provider_operational_status.sql": (
        "select exists (select 1 from pg_constraint where conname = 'gpu_providers_status_mirrors_operational') "
        "and exists (select 1 from pg_trigger where tgname = 'gpu_providers_sync_legacy_status' and not tgisinternal)",
        ["039_provider_onboarding.sql", "040_provider_archival.sql"], "Anjana and Diya"),
    "043_gpu_catalogue_listing_source.sql": (
        "select to_regclass('public.customer_gpu_catalog') is not null "
        "and exists (select 1 from information_schema.columns where table_schema = 'public' "
        "and table_name = 'gpu_listings' and column_name = 'catalogue_activated_at') "
        "and exists (select 1 from pg_trigger where tgname = 'gpu_listings_guard' and not tgisinternal)",
        ["042_provider_operational_status.sql"], "Anjana and Diya"),
    "044_gpu_order_projection.sql": (
        "select to_regprocedure('public.gpu_lock_deployment_order(text,uuid,uuid)') is not null "
        "and exists (select 1 from pg_trigger where tgname = 'orders_deployment_status_guard' and not tgisinternal)",
        ["038_gpu_prepaid_billing_and_coupons.sql"], "Anjana (GPU prepaid owners informed)"),
    "045_coupon_reserve.sql": (
        "select to_regprocedure('public.coupon_reserve(text,text,numeric,text,text)') is not null "
        "and to_regprocedure('public.coupon_release_redemption(text,uuid)') is not null",
        ["038_gpu_prepaid_billing_and_coupons.sql"], "Anjana (GPU prepaid owners informed)"),
    "046_enforce_monthly_spend_limit.sql": (
        # The refund-aware version (refunds linked by parent_transaction_id restore the limit); the first draft read
        # as not applied, and re-running the file replaces it.
        "select coalesce((select pg_get_functiondef(f::oid) like '%parent_transaction_id%' "
        "from to_regprocedure('public.wallet_spend_limit_remaining(text)') f where f is not null), false) "
        "and exists (select 1 from pg_trigger where tgname = 'wallet_reservations_spend_limit' and not tgisinternal)",
        ["025_wallet_reservations.sql"], "Admin user limits (Divya), revised by Anjana"),
    "048_gpu_capacity_overrides.sql": (
        "select to_regclass('public.gpu_capacity_overrides') is not null "
        "and to_regclass('public.gpu_capacity_override_history') is not null "
        "and (select count(*) from pg_trigger where not tgisinternal and tgname in ('gpu_capacity_overrides_guard', "
        "'gpu_capacity_overrides_audit', 'gpu_capacity_override_history_append_only')) = 3",
        [], "Anjana (GPU capacity allocation)"),
    "049_llm_model_health_check_history.sql": (
        "select to_regclass('public.llm_model_health_check_history') is not null "
        "and to_regclass('public.idx_llm_model_health_provider_model_time') is not null "
        "and to_regclass('public.idx_llm_model_health_status') is not null",
        [], "Anjana (model-level LLM health history; backend by Sathvik)"),
    "050_llm_health_check_history_service_role_grants.sql": (
        "select coalesce((select has_table_privilege('service_role', c.oid, 'SELECT') "
        "and has_table_privilege('service_role', c.oid, 'INSERT') "
        "and not has_table_privilege('service_role', c.oid, 'UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') "
        "from pg_class c where c.oid = to_regclass('public.llm_health_check_history')), false)",
        ["021_llm_health_check_history.sql"], "Anjana (applied to inferxe_Development 2026-12-25)"),
    "050_support_tickets.sql": (
        # One transaction: the last index and the trigger exist only if the whole file committed.
        "select to_regclass('public.support_tickets') is not null "
        "and to_regclass('public.support_ticket_messages') is not null "
        "and to_regclass('public.idx_support_ticket_messages_ticket_created') is not null "
        "and exists (select 1 from pg_trigger where tgname = 'trg_support_tickets_updated_at' and not tgisinternal)",
        [], "NOT yet approved (LLM portal support tickets)"),
}
# Every dependency must itself be registered, or `apply` could never see it applied.
_UNREGISTERED = sorted({d for _m, deps, _w in PENDING.values() for d in deps} - set(PENDING))
assert not _UNREGISTERED, f"dependencies missing from PENDING: {_UNREGISTERED}"
NEEDED_BY = {
    "009_deployment_provider_instances.sql": "GPU provider deployment lifecycle (deployment events and provider instance tracking)",
    "008_routing_decisions.sql": "GET /api/v1/recommend/decisions (502 without it); POST /recommend records decisions",
    "007_document_metadata_tenant_isolation.sql": "RAG metadata writes to Supabase (they fall back to the local cache without it)",
    "016_customer_storage_usage.sql": "signed uploads and register-file: large workspace uploads (503 without it)",
    "017_rate_limit_counters.sql": "RATE_LIMIT_STORE=supabase only",
    "018_payment_orders.sql": "Paytm top-ups only (payments are off)",
    "005_admin_permissions.sql": "admin permissions from the database (the code's built-in list is used without it)",
    "019_inference_request_cost_precision.sql": "LLM costs to 8 decimals (rounded to 4 without it); REWRITES "
                                                "inference_requests under an ACCESS EXCLUSIVE lock: apply at low traffic",
    "020_llm_model_endpoints.sql": "LLM catalogue prices from the database (the built-in price table without it)",
    "021_deployment_events.sql": "immutable deployment lifecycle history for deployment creation and state transitions",
    "021_llm_health_check_history.sql": "provider-level LLM health history (GET /api/v1/llm/health/, /providers/{id} and "
                                        "/history; checks are not saved without it)",
    "021_deployments_hourly_rate_precision.sql": "sub-cent USD deployment rates (0.165 stored as 0.17, 0.004 as 0 without "
                                                 "it); REWRITES deployments under an ACCESS EXCLUSIVE lock: apply at low traffic",
    "022_fk_indexes_and_numeric_nan_guards.sql": "nothing (defence in depth): indexes for 23 foreign keys and a NaN guard "
                                                 "on all 19 numeric columns; short locks, no table rewrite",
    "023_inference_billing_detail_and_wallet_integrity.sql": "requested model, linked failover attempts, route and the "
                                                             "input/output cost split with currency and exchange rate "
                                                             "in LLM telemetry (written without them until applied); "
                                                             "unique wallet idempotency keys; wallets tied to profiles",
    "024_wallet_balance_floor_and_append_only_ledger.sql": "nothing in the code (database safeguard): wallet balance >= 0 "
                                                           "and an append-only ledger (refund updates still allowed)",
    "025_wallet_reservations.sql": "wallet holds before inference and settlement of the actual cost (LLM inference "
                                   "billing calls them when WALLET_BILLING_ENABLED is on)",
    "026_model_free_flag_and_positive_gpu_prices.sql": "is_free on the LLM catalogue (sets it on every seeded zero-price model; "
                                                       "prices unchanged) and GPU prices above 0",
    "027_gpu_usage_billing.sql": "one-hour-minimum GPU billing figures, verification and reconciliation of usage, notebook "
                                 "link (GPU runs charged when WALLET_BILLING_ENABLED is on; notebook charging refused)",
    "029_wallet_transaction_currency_audit.sql": "original amount, currency, rate and time of converted top-ups (the "
                                                 "notifications code does not write them yet)",
    "030_llm_request_billing_links.sql": "LLM request -> wallet hold and ledger debit links, per-user client request ids "
                                         "and the interrupted / not_started statuses (written by the inference "
                                         "telemetry; links set when WALLET_BILLING_ENABLED is on)",
    "031_notebook_usage_integrity.sql": "one usage row per notebook run and finished notebook sessions stopping after "
                                        "they start (notebook charging stays refused)",
    "032_wallet_hold_protection.sql": "money held by an active wallet reservation cannot be spent by another debit (a debit "
                                      "that would leave less than the active holds fails at commit with IXW06)",
    "033_financial_integrity_hardening.sql": "currency codes on wallet tables, payments tied to profiles, refunds that "
                                             "cannot exceed or cross their original debit (IXL05), no DELETE/TRUNCATE "
                                             "of balances or usage for service_role, fixed search_path on 2 functions",
    "034_api_key_hash_format.sql": "api_keys.secret_hash must be a 64-character hex digest (no plaintext key can be stored)",
    "035_wallet_reservation_expiry_schedule.sql": "expired wallet holds released every minute by pg_cron "
                                                  "(wallet_expire_reservations), so they stop reducing available balance",
    "036_refund_link_counts_only_effective_credits.sql": "failed refund attempts recorded against a debit (the refund route's "
                                                         "failure record) without using up its refundable amount (033 counted them)",
    "037_llm_reservation_source_and_subpaisa_carry.sql": "Phase 2 LLM reservation settlement source ('llm_inference') and "
                                                         "persistent sub-paisa carry (wallet_settle_llm_usage)",
    "038_saved_llm_models.sql": "persistent account-scoped LLM model wishlist",
    "038_gpu_prepaid_billing_and_coupons.sql": "prepaid GPU wallet holds with runtime TTL up to 8 days, "
                                               "promotional coupons, and gpu_settle/gpu_release reservation helpers",
    "041_serverless_endpoints_and_jobs.sql": "Serverless GPU endpoint, job, and event persistence (serverless routes fail with 503 without it)",
    "039_provider_onboarding.sql": "provider onboarding columns and review workflow (admin provider pages)",
    "040_provider_archival.sql": "provider archival columns (archive route)",
    "042_provider_operational_status.sql": "operational_status (pending/active/suspended/inactive) as the provider state; "
                                           "legacy status mirrored, status-only writes fail with IXP01",
    "043_gpu_catalogue_listing_source.sql": "platform/provider listing source, listing guard, catalogue activation and "
                                            "customer_gpu_catalog (the single customer catalogue eligibility rule)",
    "044_gpu_order_projection.sql": "deployment orders completed/cancelled atomically with settlement/release; finished "
                                    "deployment orders never reopen (IXO01)",
    "045_coupon_reserve.sql": "atomic coupon reservation with limits before the wallet hold (fail closed)",
    "046_enforce_monthly_spend_limit.sql": "user_access_policies.monthly_spend_limit enforced on every wallet hold "
                                           "(IXW07 -> 402); refunds restore the limit",
    "048_gpu_capacity_overrides.sql": "admin GPU capacity overrides (available/paused/maintenance per live offer, spot included) with an append-only history; nothing reads them until the offer-selection change ships",
    "049_llm_model_health_check_history.sql": "per-model LLM health-check history (nothing writes it until Sathvik's "
                                              "backend persistence ships)",
    "050_llm_health_check_history_service_role_grants.sql": "nothing in the code (least privilege): service_role keeps "
                                                            "SELECT and INSERT on llm_health_check_history; its default "
                                                            "UPDATE/DELETE/TRUNCATE/REFERENCES/TRIGGER are revoked",
    "050_support_tickets.sql": "LLM portal Support page: customer support tickets and replies (nothing writes them "
                               "until the support API ships)",
}


def target_url() -> str:
    url = (os.environ.get("MIGRATION_DATABASE_URL") or "").strip()
    if not url:
        sys.exit("Set MIGRATION_DATABASE_URL for this session (this tool never reads .env files).")
    return url


def masked(url: str) -> str:
    p = urlsplit(url)
    return f"{p.hostname}:{p.port or 5432}/{p.path.lstrip('/')}"


def applied_state(url: str) -> dict:
    conn = psycopg2.connect(url)
    conn.set_session(readonly=True, autocommit=False)
    try:
        cur = conn.cursor()
        state = {}
        for name, (marker, _deps, _who) in PENDING.items():
            cur.execute("savepoint s")
            try:
                cur.execute(marker)
                state[name] = bool(cur.fetchone()[0])
            except psycopg2.Error as err:
                cur.execute("rollback to savepoint s")
                state[name] = f"unknown ({type(err).__name__})"
        conn.rollback()
        return state
    finally:
        conn.close()


def cmd_status(_args) -> int:
    url = target_url()
    print(f"target {masked(url)} (read-only session)")
    for name, applied in applied_state(url).items():
        label = "applied" if applied is True else ("NOT applied" if applied is False else applied)
        print(f"  {label:<12} {name:<48} approvers: {PENDING[name][2]}" + (f"; needed by {NEEDED_BY[name]}" if name in NEEDED_BY else ""))
    return 0


def psql_binary() -> str:
    for candidate in [os.environ.get("PG_BIN") and str(Path(os.environ["PG_BIN"]) / "psql"), shutil.which("psql")] + \
            [str(p) for p in sorted(Path(r"C:\Program Files\PostgreSQL").glob(r"*\bin\psql.exe"), reverse=True)]:
        if candidate and (Path(candidate).is_file() or Path(candidate + ".exe").is_file()):
            return candidate
    sys.exit("psql not found: put it on PATH or set PG_BIN.")


def cmd_apply(args) -> int:
    name = Path(args.file).name
    if name not in PENDING:
        sys.exit(f"{name} is not one of the pending migrations this tool applies: {', '.join(PENDING)}")
    if args.confirm != name:
        sys.exit(f"Refusing: repeat the file name to confirm (--confirm {name}).")
    url = target_url()
    state = applied_state(url)
    if state[name] is True:
        print(f"{name} is already applied on {masked(url)}; nothing to do.")
        return 0
    missing = [d for d in PENDING[name][1] if state.get(d) is not True]
    if missing:
        sys.exit(f"Refusing: {name} needs {', '.join(missing)} first.")
    print(f"applying {name} to {masked(url)} (lock_timeout 5s, stop on the first error)")
    env = {**os.environ, "PGOPTIONS": "-c lock_timeout=5s"}
    rc = subprocess.run([psql_binary(), url, "-v", "ON_ERROR_STOP=1", "-q", "-f", str(MIGRATIONS / name)], env=env).returncode
    if rc != 0:
        print(f"psql failed (exit {rc}); the file's own transaction was rolled back. See its section D before retrying.")
        return rc
    after = applied_state(url)[name]
    print(f"{name}: {'applied and verified' if after is True else 'NOT verified: run its section C queries'}")
    return 0 if after is True else 1


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    a = sub.add_parser("apply")
    a.add_argument("file")
    a.add_argument("--confirm", required=True)
    args = ap.parse_args()
    return cmd_status(args) if args.cmd == "status" else cmd_apply(args)


if __name__ == "__main__":
    sys.exit(main())
