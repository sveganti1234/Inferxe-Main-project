# Migration index

This records which migration files are reflected in the shared Supabase production database. Nothing in the database records which migrations ran: there is no `supabase_migrations.schema_migrations` table and no custom tracking table. The state below was therefore checked **read-only on 2026-11-30**, by looking for each file's own indexes, tables, columns and policies in production. Files that create no such objects (grant, RLS, function or validation changes) show "n/a"; their status comes from `docs/MIGRATION_EXECUTION_CHECKLIST.md`.

**Do not trust the `STATUS:` line inside a file.** Several still say "PROPOSED, NOT APPLIED" after being applied. Update this index instead.

## Rules

- **Never rename or renumber a file listed as applied.** Other environments and the documents refer to these names.
- **The numbers are not unique.** `004` is used five times and `009` twice. Order within a number is the order in the table below, which is the order of their dependencies.
- **The next free number is `021`.** Numbers 013-018 are each used twice (two independent chains, 2026-12-01); `database/scripts/migrate.py status` tracks all of them. Take the next number when you add a file, and add a row here in the same commit.
- **New environments:** follow `docs/DATABASE_RECOVERY_CHECKLIST.md`, starting with `000_baseline_schema.sql`.
- **Test every new or changed migration** with `py -3.12 database/scripts/test_migrations.py`, which builds temporary local databases only, and add its file to the `APPLIED` or `PROPOSED` list in that script. Details are in the recovery checklist, section F.
- **Apply nothing to production without the owner's and the database owner's approval.** Run each file's pre-check first and record the result here.
- **Follow `docs/MIGRATION_EXECUTION_PLAN.md` for each production run:** the approval table, backups, the apply command, verification SQL, and when rollback is safe. Record approval dates and application times here and there.

## Status

| File | Author | Production (2026-11-30) | Notes |
|---|---|---|---|
| 000_baseline_schema.sql | Anjana | **never run on production** (generated from it) | **Approved by Anjana for new environments only** (2026-11-30). Creates the 31 tables and 3 functions that no other migration creates; for new environments only. Running it against a copy of production's schema changed nothing (343/343 statements identical). |
| 003_supabase_rag_tables.sql | Jyotirmayee | applied (14/14 objects) | |
| 004_admin_users_role_and_sessions.sql | diyal05 | applied (9/9) | **Data step:** fails unless production's superadmin row exists. Skip it in new environments (its schema is in 000). |
| 004_deployment_currency_and_customer_plans.sql | divyateja2219 | applied (2/2) | |
| 004_extend_profiles_customer_management.sql | Jyotirmayee | applied (11/11) | |
| 004_notifications_wallet_indexes.sql | Anjana | applied (1/1) | |
| 004_validate.sql | Anjana | n/a | Validation queries only |
| 005_admin_customer_plan_audit.sql | divyateja2219 | n/a | Function change; its revoke was later found missing (see 013) |
| 005_supabase_access_pattern_indexes.sql | Anjana | applied (1/1) | |
| 005_admin_permissions.sql | diyal05 | **NOT applied** (per `backend/auth/adminSessionStore.js`; not checked on production) | Added 2026-12-07. `admin_permissions` and `admin_role_permissions` (RLS on, one `service_role` policy each, REVOKE from PUBLIC/anon/authenticated, GRANT SELECT to `service_role`), seeded with 21 permissions: superadmin all 21, admin 10. The seed matches the code's fallback list, so applying it changes no admin's permissions. Idempotent; has its own transaction. No dependencies and nothing depends on it: the dev migration package runs it last, as step 24 (tables 39 to 41). Third file numbered 005. `service_role` also keeps every other table privilege (INSERT, UPDATE, DELETE, TRUNCATE and the rest) from Supabase's default `GRANT ALL ON TABLES` for postgres-created tables, as on the other backend tables; the backend only reads these two. |
| 006_enable_rls_service_only_tables.sql | Anjana | n/a | RLS is on for all 36 public tables |
| 007_document_metadata_tenant_isolation.sql | Anjana | **NOT applied (0/3)** | `document_metadata.visibility`, `uploaded_by_admin_id` and `idx_doc_metadata_org_visibility` are missing. The RAG metadata upsert (`backend/database/supabase_client.py`) sends those columns, so Supabase writes fail and fall back to the local SQLite cache. **Pending Jyothi's approval** (and Anjana's). Its 4 existing documents become `quarantined`; customers already don't see them. See `docs/MIGRATION_EXECUTION_PLAN.md` section 7. |
| 008_routing_decisions.sql | diyal05 | **NOT applied (0/3)** | `routing_decisions` table is missing. `POST /recommend` still answers but cannot record its decision (`decision_id: null`, error logged). **Pending diyal05's approval** (and Anjana's). |
| 009_deployment_provider_instances.sql | diyal05 | applied (9/9) | Applied 2026-11-26. Runs before the other 009. |
| 009_customer_workspace_files.sql | Jyotirmayee | applied (3/3) | Added 2026-11-28. Has no REVOKE from `anon`/`authenticated`; production has no such grants anyway. |
| 010_gpu_health_history.sql | Sathwik | applied (4/4) | Its CREATE TABLE was skipped (the ORM had made the table); indexes and policy applied. Followed by 014. |
| 011_reenable_rls_backend_tables.sql | Anjana | applied (per checklist) | |
| 012_deployments_access_indexes.sql | Anjana | applied (1/1) | Section D not run |
| 013_revoke_public_function_execute.sql | Anjana | **NOT applied** | **Pending Anjana's approval.** Tested locally (25/25, and on production's schema copy). |
| 014_gpu_health_history_cleanup.sql | Anjana | **NOT applied** | **Pending approval from both Anjana and Sathwik.** Tested locally 13/13 and 5/5, and on production's schema copy. Also creates `ix_gpu_health_history_created_at` when missing. |
| 015_customer_workspace_files_revoke_public.sql | Anjana | **NOT applied** | **Approved by Anjana (2026-11-30); not yet applied.** No-op on production; closes 009's missing REVOKE for new environments. Steps: `docs/MIGRATION_EXECUTION_PLAN.md` section 4. |
| 016_customer_storage_usage.sql | Anjana and Jyotirmayee | **NOT applied** | **Pending both (2026-12-01).** `customer_storage_used_bytes(user_id)` from `storage.objects` metadata (service_role only) and a 500 MB `file_size_limit` on the 5 customer buckets. Until applied, signed uploads and `register-file` answer 503 (fail closed); `/api/customer/storage/upload` is unaffected. Tested locally (stand-in storage schema). |
| 017_rate_limit_counters.sql | Anjana | **NOT applied** | **Pending Anjana.** Shared rate-limit counters (`rate_limit_counters`, `rate_limit_hit`). Unused until `RATE_LIMIT_STORE=supabase`; needed before more than one Render instance. Tested locally, including 4 concurrent connections. |
| 018_payment_orders.sql | Anjana and the wallet owner | **NOT applied** | **Pending.** `payment_orders` for Paytm top-ups. Unused until `PAYTM_*` is configured. Tested locally (constraints, grants, rollback). |
| 013_persistent_storage_volumes.sql | Jyotirmayee and Anjana | **NOT applied** (per the author's files; not checked on production) | Persistent volumes (`storage_volumes`, `storage_attachments`). **Shares the number 013** with `013_revoke_public_function_execute.sql`: both files are kept (renaming breaks references, as for 004/009); order them as listed here. |
| 015_persistent_volume_files.sql | Jyotirmayee and Anjana | **NOT applied** | Needs 013_persistent_storage_volumes. Shares 015 with the workspace-files revoke. |
| 016_api_key_scopes.sql | Jyotirmayee and Anjana | **NOT applied** | `api_keys.scopes` (default `{inference}`); the verifier works before and after it. Shares 016 with the storage-usage function. |
| 017_persistent_volume_limits.sql | Jyotirmayee and Anjana | **NOT applied** | Needs 015_persistent_volume_files. Shares 017 with the rate-limit counters. |
| 018_persistent_volume_download_refund.sql | Jyotirmayee and Anjana | **NOT applied** | Needs 017_persistent_volume_limits. Shares 018 with payment orders. |
| 019_inference_request_cost_precision.sql | divyateja2219 | **NOT applied** | **Pending Anjana's approval.** `inference_requests.cost` numeric(14,4) → numeric(18,8): LLM gateway prices are fractions of a paisa and were rounded to 4 decimals (or 0). Rewrites the table; run at low traffic. |
| 020_llm_model_endpoints.sql | divyateja2219 | **NOT applied** | **Pending Anjana's approval.** LLM catalogue (`llm_model_endpoints`): per-offer prices, commission, canonical model and an on/off switch, read by the gateway once a minute. Seeded with the built-in table; until applied the gateway uses that table. |
| backend/sql/001_make_profile_avatars_private.sql | Anjana | applied (per checklist) | |

## Tables created outside migrations (schema drift)

- **18 production tables have no `CREATE TABLE` anywhere in git history:** `admin_sessions`, `admin_users`, `audit_logs`, `deployments`, `gpu_listings`, `gpu_providers`, `inferxe_notifications`, `notebook_sessions`, `order_reviews`, `orders`, `organization_members`, `organizations`, `profiles`, `saved_gpu_listings`, `ssh_public_keys`, `usage_records`, `user_access_policies` and `wallet_accounts`. They were likely created in the Supabase dashboard.
- **13 tables are created only by application code:** `api_keys`, `gpu_deployments`, `gpu_inventory`, `gpu_maintenance_schedules`, `inference_requests`, `notebook_instances`, `notification_outbox`, `notifications`, `ssh_keys`, `users`, `wallet_transactions`, `wallets` and `workspace_settings`.
- **Recovered on 2026-11-30:** `000_baseline_schema.sql` now defines all 31 tables. Column-by-column documentation is in `docs/DATABASE_SCHEMA_REFERENCE.md`.
- **Three functions** (`set_updated_at`, `bump_admin_session_version`, `sync_customer_profile`) were also created outside migrations; 000 defines them too.
- **Cleanup candidate (owner decision, not proposed as SQL):** `inferxe_notifications` has 0 rows and no code references it.
