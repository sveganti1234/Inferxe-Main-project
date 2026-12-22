# Database schema reference: the 18 tables created outside migrations

For the Inferxe team. These tables exist in the shared Supabase production database but were never created by a file in this repository: no `CREATE TABLE` for them appears anywhere in git history. They were most likely created in the Supabase dashboard or SQL editor.

**Source and status:**
- Generated 2026-11-30 from a local database built with `database/migrations/000_baseline_schema.sql`.
- That file comes from a read-only, schema-only dump of production. A comparison of the rebuilt schema with production's found these 18 tables identical.
- **Executable definitions:** `database/migrations/000_baseline_schema.sql`.
- **Each table's owner:** the feature that uses it.

**What each column means:**
- **Null:** `no` means `NOT NULL`.
- **Default:** the column default.
- **RLS:** every table has row level security enabled, and `anon`/`authenticated` hold no privileges.

## Overview

| Table | Columns | Rows (production, 2026-11-30) | Foreign keys out | Indexes | Triggers | Policies |
|---|---:|---:|---|---:|---:|---:|
| `admin_sessions` | 6 | 153 | admin_users | 5 | 0 | 1 |
| `admin_users` | 9 | 5 | — | 5 | 1 | 1 |
| `audit_logs` | 8 | 222 | organizations, profiles | 2 | 0 | 0 |
| `deployments` | 25 | 5 | gpu_listings, organizations, profiles | 6 | 1 | 0 |
| `gpu_listings` | 15 | 0 | gpu_providers | 2 | 1 | 0 |
| `gpu_providers` | 8 | 0 | — | 2 | 1 | 0 |
| `inferxe_notifications` | 12 | 0 | — | 4 | 0 | 0 |
| `notebook_sessions` | 18 | 2 | deployments, profiles, ssh_public_keys | 3 | 1 | 0 |
| `order_reviews` | 7 | 0 | orders, profiles | 2 | 1 | 0 |
| `orders` | 15 | 1 | deployments, organizations, profiles | 3 | 1 | 0 |
| `organization_members` | 7 | 2 | organizations, profiles | 3 | 0 | 0 |
| `organizations` | 8 | 9 | profiles | 3 | 1 | 0 |
| `profiles` | 17 | 191 | organizations | 8 | 1 | 1 |
| `saved_gpu_listings` | 4 | 0 | gpu_listings, profiles | 2 | 0 | 0 |
| `ssh_public_keys` | 7 | 3 | profiles | 3 | 0 | 0 |
| `usage_records` | 14 | 0 | deployments, orders, organizations, profiles | 2 | 0 | 0 |
| `user_access_policies` | 14 | 0 | organizations, profiles | 3 | 1 | 0 |
| `wallet_accounts` | 8 | 0 | organizations, profiles | 2 | 1 | 0 |

## `admin_sessions`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no |  |
| `admin_user_id` | uuid | no |  |
| `session_version` | bigint | no |  |
| `expires_at` | timestamp with time zone | no |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `revoked_at` | timestamp with time zone | yes |  |

**Constraints:**

- `admin_sessions_pkey` (primary key): `PRIMARY KEY (id)`
- `admin_sessions_expiration_after_creation` (check): `CHECK ((expires_at > created_at))`
- `admin_sessions_admin_user_id_fkey` (foreign key): `FOREIGN KEY (admin_user_id) REFERENCES admin_users(id) ON DELETE CASCADE`
- `admin_sessions_admin_user_id_not_null` (n): `NOT NULL admin_user_id`
- `admin_sessions_created_at_not_null` (n): `NOT NULL created_at`
- `admin_sessions_expires_at_not_null` (n): `NOT NULL expires_at`
- `admin_sessions_id_not_null` (n): `NOT NULL id`
- `admin_sessions_session_version_not_null` (n): `NOT NULL session_version`

**Indexes (besides constraint indexes):**

- `admin_sessions_user_active_idx`: `btree (admin_user_id, expires_at) WHERE (revoked_at IS NULL)`
- `idx_admin_sessions_active_lookup`: `btree (admin_user_id, revoked_at) WHERE (revoked_at IS NULL)`
- `idx_admin_sessions_admin_user_id`: `btree (admin_user_id)`
- `idx_admin_sessions_expires_at`: `btree (expires_at)`

**RLS:** enabled. Policies: `Service role access on admin_sessions` (ALL to {service_role}, using `true`)

## `admin_users`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `email` | text | no |  |
| `password_hash` | text | no |  |
| `is_active` | boolean | no | `true` |
| `session_version` | bigint | no | `1` |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |
| `last_login` | timestamp with time zone | yes |  |
| `role` | text | no | `'admin'::text` |

**Constraints:**

- `admin_users_pkey` (primary key): `PRIMARY KEY (id)`
- `admin_users_email_normalized` (check): `CHECK ((email = lower(btrim(email))))`
- `admin_users_role_check` (check): `CHECK ((role = ANY (ARRAY['admin'::text, 'superadmin'::text])))`
- `admin_users_session_version_check` (check): `CHECK ((session_version > 0))`
- `admin_users_created_at_not_null` (n): `NOT NULL created_at`
- `admin_users_email_not_null` (n): `NOT NULL email`
- `admin_users_id_not_null` (n): `NOT NULL id`
- `admin_users_is_active_not_null` (n): `NOT NULL is_active`
- `admin_users_password_hash_not_null` (n): `NOT NULL password_hash`
- `admin_users_role_not_null` (n): `NOT NULL role`
- `admin_users_session_version_not_null` (n): `NOT NULL session_version`
- `admin_users_updated_at_not_null` (n): `NOT NULL updated_at`

**Indexes (besides constraint indexes):**

- `admin_users_email_lower_unique`: `btree (lower(email))`
- `admin_users_one_active_superadmin`: `btree (role) WHERE ((role = 'superadmin'::text) AND is_active)`
- `idx_admin_users_email_lower`: `btree (lower(email))`
- `idx_admin_users_role`: `btree (role)`

**Triggers:**

- `admin_users_update_session_version`: BEFORE UPDATE, `bump_admin_session_version()`

**RLS:** enabled. Policies: `Service role access on admin_users` (ALL to {service_role}, using `true`)

## `audit_logs`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `actor_user_id` | text | yes |  |
| `organization_id` | uuid | yes |  |
| `action` | text | no |  |
| `target_type` | text | yes |  |
| `target_id` | text | yes |  |
| `details` | jsonb | no | `'{}'::jsonb` |
| `created_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `audit_logs_pkey` (primary key): `PRIMARY KEY (id)`
- `audit_logs_action_not_null` (n): `NOT NULL action`
- `audit_logs_actor_user_id_fkey` (foreign key): `FOREIGN KEY (actor_user_id) REFERENCES profiles(user_id) ON DELETE SET NULL`
- `audit_logs_created_at_not_null` (n): `NOT NULL created_at`
- `audit_logs_details_not_null` (n): `NOT NULL details`
- `audit_logs_id_not_null` (n): `NOT NULL id`
- `audit_logs_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL`

**Indexes (besides constraint indexes):**

- `idx_audit_logs_actor_date`: `btree (actor_user_id, created_at DESC)`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `deployments`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `organization_id` | uuid | yes |  |
| `listing_id` | uuid | yes |  |
| `name` | text | no |  |
| `model_name` | text | no |  |
| `gpu_model` | text | no |  |
| `region` | text | yes |  |
| `status` | text | no | `'provisioning'::text` |
| `hourly_rate` | numeric(12,2) | no | `0` |
| `provider_instance_id` | text | yes |  |
| `endpoint_url` | text | yes |  |
| `started_at` | timestamp with time zone | yes |  |
| `stopped_at` | timestamp with time zone | yes |  |
| `metadata` | jsonb | no | `'{}'::jsonb` |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |
| `currency` | character(3) | no | `'INR'::bpchar` |
| `provider_id` | text | yes |  |
| `ssh_host` | text | yes |  |
| `ssh_port` | integer | yes |  |
| `ssh_username` | text | yes |  |
| `error_message` | text | yes |  |
| `idempotency_key` | text | yes |  |
| `last_status_sync_at` | timestamp with time zone | yes |  |

**Constraints:**

- `deployments_pkey` (primary key): `PRIMARY KEY (id)`
- `deployments_currency_iso` (check): `CHECK ((currency ~ '^[A-Z]{3}$'::text))`
- `deployments_hourly_rate_check` (check): `CHECK ((hourly_rate >= (0)::numeric))`
- `deployments_ssh_port_check` (check): `CHECK (((ssh_port IS NULL) OR ((ssh_port >= 1) AND (ssh_port <= 65535))))`
- `deployments_status_check` (check): `CHECK ((status = ANY (ARRAY['provisioning'::text, 'running'::text, 'stopped'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'terminated'::text])))`
- `deployments_created_at_not_null` (n): `NOT NULL created_at`
- `deployments_currency_not_null` (n): `NOT NULL currency`
- `deployments_gpu_model_not_null` (n): `NOT NULL gpu_model`
- `deployments_hourly_rate_not_null` (n): `NOT NULL hourly_rate`
- `deployments_id_not_null` (n): `NOT NULL id`
- `deployments_listing_id_fkey` (foreign key): `FOREIGN KEY (listing_id) REFERENCES gpu_listings(id) ON DELETE SET NULL`
- `deployments_metadata_not_null` (n): `NOT NULL metadata`
- `deployments_model_name_not_null` (n): `NOT NULL model_name`
- `deployments_name_not_null` (n): `NOT NULL name`
- `deployments_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL`
- `deployments_status_not_null` (n): `NOT NULL status`
- `deployments_updated_at_not_null` (n): `NOT NULL updated_at`
- `deployments_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE RESTRICT`
- `deployments_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `deployments_user_created_idx`: `btree (user_id, created_at DESC, id DESC)`
- `idx_deployments_status`: `btree (status)`
- `idx_deployments_user`: `btree (user_id)`
- `uq_deployments_provider_instance`: `btree (provider_id, provider_instance_id) WHERE (provider_instance_id IS NOT NULL)`
- `uq_deployments_user_idempotency_key`: `btree (user_id, idempotency_key) WHERE (idempotency_key IS NOT NULL)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `gpu_listings`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `provider_id` | uuid | yes |  |
| `name` | text | no |  |
| `gpu_model` | text | no |  |
| `vram` | text | yes |  |
| `architecture` | text | yes |  |
| `bandwidth` | text | yes |  |
| `tflops` | text | yes |  |
| `region` | text | yes |  |
| `quantity` | integer | no | `0` |
| `hourly_price` | numeric(12,2) | no | `0` |
| `currency` | character(3) | no | `'INR'::bpchar` |
| `status` | text | no | `'available'::text` |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `gpu_listings_pkey` (primary key): `PRIMARY KEY (id)`
- `gpu_listings_hourly_price_check` (check): `CHECK ((hourly_price >= (0)::numeric))`
- `gpu_listings_quantity_check` (check): `CHECK ((quantity >= 0))`
- `gpu_listings_status_check` (check): `CHECK ((status = ANY (ARRAY['available'::text, 'paused'::text, 'maintenance'::text, 'unavailable'::text])))`
- `gpu_listings_created_at_not_null` (n): `NOT NULL created_at`
- `gpu_listings_currency_not_null` (n): `NOT NULL currency`
- `gpu_listings_gpu_model_not_null` (n): `NOT NULL gpu_model`
- `gpu_listings_hourly_price_not_null` (n): `NOT NULL hourly_price`
- `gpu_listings_id_not_null` (n): `NOT NULL id`
- `gpu_listings_name_not_null` (n): `NOT NULL name`
- `gpu_listings_provider_id_fkey` (foreign key): `FOREIGN KEY (provider_id) REFERENCES gpu_providers(id) ON DELETE SET NULL`
- `gpu_listings_quantity_not_null` (n): `NOT NULL quantity`
- `gpu_listings_status_not_null` (n): `NOT NULL status`
- `gpu_listings_updated_at_not_null` (n): `NOT NULL updated_at`

**Indexes (besides constraint indexes):**

- `idx_gpu_listings_status`: `btree (status)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

> **Agreed changes (2026-12-17, not migrated yet):**
> - `listing_source` (`platform` | `provider`), which can't change after creation.
> - A CHECK that provider listings have a `provider_id`.
> - One server-side eligibility rule for the catalogue and checkout.
>
> See `docs/proposals/gpu-catalogue-integration.md` §2.2 and §6. The table above is the production snapshot of 2026-11-30.

## `gpu_providers`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `name` | text | no |  |
| `slug` | text | yes |  |
| `region` | text | yes |  |
| `status` | text | no | `'active'::text` |
| `integration_metadata` | jsonb | no | `'{}'::jsonb` |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `gpu_providers_pkey` (primary key): `PRIMARY KEY (id)`
- `gpu_providers_slug_key` (unique): `UNIQUE (slug)`
- `gpu_providers_status_check` (check): `CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'pending'::text, 'maintenance'::text])))`
- `gpu_providers_created_at_not_null` (n): `NOT NULL created_at`
- `gpu_providers_id_not_null` (n): `NOT NULL id`
- `gpu_providers_integration_metadata_not_null` (n): `NOT NULL integration_metadata`
- `gpu_providers_name_not_null` (n): `NOT NULL name`
- `gpu_providers_status_not_null` (n): `NOT NULL status`
- `gpu_providers_updated_at_not_null` (n): `NOT NULL updated_at`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

> **Development differs (checked read-only on 2026-12-16):** inferxe_Development's `gpu_providers` has 20 columns.
> - **Onboarding columns (recorded by upstream migrations 039/040, on `origin/development` only):** `company_name`, `contact_name`, `business_email`, `operating_regions`, `integration_mechanism`, `onboarding_status`, `submitted_at`, `reviewed_at`, `reviewed_by`, `rejection_reason`, `archived_at`, `archived_by`.
> - Their CHECKs, foreign keys to `admin_users`, and 6 indexes.
> - A policy `"Service role access on gpu_providers" TO service_role`.
>
> **Agreed (2026-12-17, not migrated yet):**
> - `operational_status` replaces the legacy `status` after a synchronised transition.
> - `owner_user_id text` references `profiles(user_id)`, not unique, NULL allowed.
> - No separate reconciliation migration: upstream 039/040 record the onboarding columns; 042 builds on them.
>
> See `docs/proposals/gpu-catalogue-integration.md` §2.1, §4 and §10.

## `inferxe_notifications`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `title` | text | no |  |
| `message` | text | no |  |
| `notification_type` | text | yes | `'general'::text` |
| `delivery_channel` | text | yes | `'in_app'::text` |
| `delivery_status` | text | no | `'pending'::text` |
| `error_message` | text | yes |  |
| `metadata` | jsonb | yes | `'{}'::jsonb` |
| `created_at` | timestamp with time zone | yes | `now()` |
| `delivered_at` | timestamp with time zone | yes |  |
| `read_at` | timestamp with time zone | yes |  |

**Constraints:**

- `inferxe_notifications_pkey` (primary key): `PRIMARY KEY (id)`
- `inferxe_notifications_delivery_status_check` (check): `CHECK ((delivery_status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))`
- `inferxe_notifications_delivery_status_not_null` (n): `NOT NULL delivery_status`
- `inferxe_notifications_id_not_null` (n): `NOT NULL id`
- `inferxe_notifications_message_not_null` (n): `NOT NULL message`
- `inferxe_notifications_title_not_null` (n): `NOT NULL title`
- `inferxe_notifications_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_inferxe_notifications_created`: `btree (created_at DESC)`
- `idx_inferxe_notifications_delivery`: `btree (delivery_status)`
- `idx_inferxe_notifications_user`: `btree (user_id)`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `notebook_sessions`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `deployment_id` | uuid | yes |  |
| `name` | text | no | `'Notebook'::text` |
| `status` | text | no | `'stopped'::text` |
| `session_url` | text | yes |  |
| `storage_path` | text | yes |  |
| `bot_access_enabled` | boolean | no | `false` |
| `started_at` | timestamp with time zone | yes |  |
| `stopped_at` | timestamp with time zone | yes |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |
| `gpu_profile` | text | no | `'NVIDIA L4'::text` |
| `runtime_type` | text | no | `'simulated'::text` |
| `runtime_reference` | text | yes |  |
| `selected_ssh_key_id` | uuid | yes |  |
| `token_hash` | character varying(64) | yes |  |
| `last_active_at` | timestamp with time zone | yes |  |

**Constraints:**

- `notebook_sessions_pkey` (primary key): `PRIMARY KEY (id)`
- `chk_notebook_sessions_status` (check): `CHECK ((status = ANY (ARRAY['starting'::text, 'provisioning'::text, 'running'::text, 'stopped'::text, 'failed'::text, 'terminated'::text])))`
- `fk_notebook_sessions_selected_ssh_key_id` (foreign key): `FOREIGN KEY (selected_ssh_key_id) REFERENCES ssh_public_keys(id) ON DELETE SET NULL`
- `notebook_sessions_bot_access_enabled_not_null` (n): `NOT NULL bot_access_enabled`
- `notebook_sessions_created_at_not_null` (n): `NOT NULL created_at`
- `notebook_sessions_deployment_id_fkey` (foreign key): `FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE SET NULL`
- `notebook_sessions_gpu_profile_not_null` (n): `NOT NULL gpu_profile`
- `notebook_sessions_id_not_null` (n): `NOT NULL id`
- `notebook_sessions_name_not_null` (n): `NOT NULL name`
- `notebook_sessions_runtime_type_not_null` (n): `NOT NULL runtime_type`
- `notebook_sessions_status_not_null` (n): `NOT NULL status`
- `notebook_sessions_updated_at_not_null` (n): `NOT NULL updated_at`
- `notebook_sessions_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE CASCADE`
- `notebook_sessions_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_notebook_sessions_selected_ssh_key_id`: `btree (selected_ssh_key_id) WHERE (selected_ssh_key_id IS NOT NULL)`
- `idx_notebook_sessions_user_created`: `btree (user_id, created_at DESC)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `order_reviews`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `order_id` | uuid | no |  |
| `user_id` | text | no |  |
| `rating` | smallint | no |  |
| `note` | text | yes |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `order_reviews_pkey` (primary key): `PRIMARY KEY (id)`
- `order_reviews_order_id_user_id_key` (unique): `UNIQUE (order_id, user_id)`
- `order_reviews_rating_check` (check): `CHECK (((rating >= 1) AND (rating <= 5)))`
- `order_reviews_created_at_not_null` (n): `NOT NULL created_at`
- `order_reviews_id_not_null` (n): `NOT NULL id`
- `order_reviews_order_id_fkey` (foreign key): `FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE`
- `order_reviews_order_id_not_null` (n): `NOT NULL order_id`
- `order_reviews_rating_not_null` (n): `NOT NULL rating`
- `order_reviews_updated_at_not_null` (n): `NOT NULL updated_at`
- `order_reviews_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE CASCADE`
- `order_reviews_user_id_not_null` (n): `NOT NULL user_id`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `orders`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `order_number` | text | yes |  |
| `user_id` | text | no |  |
| `organization_id` | uuid | yes |  |
| `deployment_id` | uuid | yes |  |
| `item_name` | text | no |  |
| `provider_name` | text | yes |  |
| `order_date` | timestamp with time zone | no | `now()` |
| `duration_minutes` | integer | yes |  |
| `total_cost` | numeric(14,2) | no | `0` |
| `currency` | character(3) | no | `'INR'::bpchar` |
| `status` | text | no | `'pending'::text` |
| `details` | text | yes |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `orders_pkey` (primary key): `PRIMARY KEY (id)`
- `orders_order_number_key` (unique): `UNIQUE (order_number)`
- `orders_duration_minutes_check` (check): `CHECK (((duration_minutes IS NULL) OR (duration_minutes >= 0)))`
- `orders_status_check` (check): `CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'completed'::text, 'cancelled'::text, 'archived'::text, 'failed'::text])))`
- `orders_total_cost_check` (check): `CHECK ((total_cost >= (0)::numeric))`
- `orders_created_at_not_null` (n): `NOT NULL created_at`
- `orders_currency_not_null` (n): `NOT NULL currency`
- `orders_deployment_id_fkey` (foreign key): `FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE SET NULL`
- `orders_id_not_null` (n): `NOT NULL id`
- `orders_item_name_not_null` (n): `NOT NULL item_name`
- `orders_order_date_not_null` (n): `NOT NULL order_date`
- `orders_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL`
- `orders_status_not_null` (n): `NOT NULL status`
- `orders_total_cost_not_null` (n): `NOT NULL total_cost`
- `orders_updated_at_not_null` (n): `NOT NULL updated_at`
- `orders_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE RESTRICT`
- `orders_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_orders_user_date`: `btree (user_id, order_date DESC)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `organization_members`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `organization_id` | uuid | no |  |
| `user_id` | text | no |  |
| `member_role` | text | no | `'developer'::text` |
| `status` | text | no | `'active'::text` |
| `joined_at` | timestamp with time zone | yes |  |
| `created_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `organization_members_pkey` (primary key): `PRIMARY KEY (id)`
- `organization_members_organization_id_user_id_key` (unique): `UNIQUE (organization_id, user_id)`
- `organization_members_member_role_check` (check): `CHECK ((member_role = ANY (ARRAY['owner'::text, 'admin'::text, 'developer'::text, 'viewer'::text])))`
- `organization_members_status_check` (check): `CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'invited'::text])))`
- `organization_members_created_at_not_null` (n): `NOT NULL created_at`
- `organization_members_id_not_null` (n): `NOT NULL id`
- `organization_members_member_role_not_null` (n): `NOT NULL member_role`
- `organization_members_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE`
- `organization_members_organization_id_not_null` (n): `NOT NULL organization_id`
- `organization_members_status_not_null` (n): `NOT NULL status`
- `organization_members_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE CASCADE`
- `organization_members_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_org_members_user`: `btree (user_id)`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `organizations`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `name` | text | no |  |
| `slug` | text | yes |  |
| `billing_email` | text | yes |  |
| `status` | text | no | `'active'::text` |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |
| `owner_user_id` | text | yes |  |

**Constraints:**

- `organizations_pkey` (primary key): `PRIMARY KEY (id)`
- `organizations_slug_key` (unique): `UNIQUE (slug)`
- `organizations_status_check` (check): `CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'suspended'::text])))`
- `organizations_created_at_not_null` (n): `NOT NULL created_at`
- `organizations_id_not_null` (n): `NOT NULL id`
- `organizations_name_not_null` (n): `NOT NULL name`
- `organizations_owner_user_id_fkey` (foreign key): `FOREIGN KEY (owner_user_id) REFERENCES profiles(user_id) ON DELETE SET NULL`
- `organizations_status_not_null` (n): `NOT NULL status`
- `organizations_updated_at_not_null` (n): `NOT NULL updated_at`

**Indexes (besides constraint indexes):**

- `idx_organizations_owner_user_id`: `btree (owner_user_id)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `profiles`

| Column | Type | Null | Default |
|---|---|---|---|
| `user_id` | text | no |  |
| `full_name` | text | no |  |
| `email` | text | no |  |
| `username` | text | yes |  |
| `avatar_path` | text | yes |  |
| `role` | text | no | `'customer'::text` |
| `status` | text | no | `'active'::text` |
| `organization_id` | uuid | yes |  |
| `auth_provider` | text | no | `'cognito'::text` |
| `last_active_at` | timestamp with time zone | yes |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |
| `last_login_at` | timestamp with time zone | yes |  |
| `last_seen_at` | timestamp with time zone | yes | `now()` |
| `login_count` | integer | no | `0` |
| `phone_number` | text | yes |  |
| `organization` | text | yes |  |

**Constraints:**

- `profiles_pkey` (primary key): `PRIMARY KEY (user_id)`
- `profiles_email_key` (unique): `UNIQUE (email)`
- `profiles_role_check` (check): `CHECK ((role = ANY (ARRAY['admin'::text, 'customer'::text, 'provider'::text, 'developer'::text, 'viewer'::text])))`
- `profiles_status_check` (check): `CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'pending'::text, 'suspended'::text])))`
- `profiles_auth_provider_not_null` (n): `NOT NULL auth_provider`
- `profiles_created_at_not_null` (n): `NOT NULL created_at`
- `profiles_email_not_null` (n): `NOT NULL email`
- `profiles_full_name_not_null` (n): `NOT NULL full_name`
- `profiles_login_count_not_null` (n): `NOT NULL login_count`
- `profiles_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL`
- `profiles_role_not_null` (n): `NOT NULL role`
- `profiles_status_not_null` (n): `NOT NULL status`
- `profiles_updated_at_not_null` (n): `NOT NULL updated_at`
- `profiles_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_profiles_created_at`: `btree (created_at DESC)`
- `idx_profiles_email`: `btree (email)`
- `idx_profiles_last_login_at`: `btree (last_login_at DESC)`
- `idx_profiles_last_seen_at`: `btree (last_seen_at DESC)`
- `idx_profiles_org`: `btree (organization_id)`
- `idx_profiles_role_status`: `btree (role, status)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. Policies: `Service role full access on profiles` (ALL to {service_role}, using `true`)

## `saved_gpu_listings`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `listing_id` | uuid | no |  |
| `created_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `saved_gpu_listings_pkey` (primary key): `PRIMARY KEY (id)`
- `saved_gpu_listings_user_id_listing_id_key` (unique): `UNIQUE (user_id, listing_id)`
- `saved_gpu_listings_created_at_not_null` (n): `NOT NULL created_at`
- `saved_gpu_listings_id_not_null` (n): `NOT NULL id`
- `saved_gpu_listings_listing_id_fkey` (foreign key): `FOREIGN KEY (listing_id) REFERENCES gpu_listings(id) ON DELETE CASCADE`
- `saved_gpu_listings_listing_id_not_null` (n): `NOT NULL listing_id`
- `saved_gpu_listings_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE CASCADE`
- `saved_gpu_listings_user_id_not_null` (n): `NOT NULL user_id`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `ssh_public_keys`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `name` | text | no |  |
| `public_key` | text | no |  |
| `fingerprint` | text | no |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `revoked_at` | timestamp with time zone | yes |  |

**Constraints:**

- `ssh_public_keys_pkey` (primary key): `PRIMARY KEY (id)`
- `ssh_public_keys_user_id_fingerprint_key` (unique): `UNIQUE (user_id, fingerprint)`
- `ssh_public_keys_created_at_not_null` (n): `NOT NULL created_at`
- `ssh_public_keys_fingerprint_not_null` (n): `NOT NULL fingerprint`
- `ssh_public_keys_id_not_null` (n): `NOT NULL id`
- `ssh_public_keys_name_not_null` (n): `NOT NULL name`
- `ssh_public_keys_public_key_not_null` (n): `NOT NULL public_key`
- `ssh_public_keys_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE CASCADE`
- `ssh_public_keys_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_ssh_keys_user`: `btree (user_id)`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `usage_records`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `organization_id` | uuid | yes |  |
| `deployment_id` | uuid | yes |  |
| `order_id` | uuid | yes |  |
| `model_name` | text | yes |  |
| `gpu_model` | text | yes |  |
| `input_tokens` | bigint | no | `0` |
| `output_tokens` | bigint | no | `0` |
| `duration_seconds` | numeric(14,3) | no | `0` |
| `amount` | numeric(14,4) | no | `0` |
| `currency` | character(3) | no | `'INR'::bpchar` |
| `recorded_at` | timestamp with time zone | no | `now()` |
| `metadata` | jsonb | no | `'{}'::jsonb` |

**Constraints:**

- `usage_records_pkey` (primary key): `PRIMARY KEY (id)`
- `usage_records_amount_check` (check): `CHECK ((amount >= (0)::numeric))`
- `usage_records_duration_seconds_check` (check): `CHECK ((duration_seconds >= (0)::numeric))`
- `usage_records_input_tokens_check` (check): `CHECK ((input_tokens >= 0))`
- `usage_records_output_tokens_check` (check): `CHECK ((output_tokens >= 0))`
- `usage_records_amount_not_null` (n): `NOT NULL amount`
- `usage_records_currency_not_null` (n): `NOT NULL currency`
- `usage_records_deployment_id_fkey` (foreign key): `FOREIGN KEY (deployment_id) REFERENCES deployments(id) ON DELETE SET NULL`
- `usage_records_duration_seconds_not_null` (n): `NOT NULL duration_seconds`
- `usage_records_id_not_null` (n): `NOT NULL id`
- `usage_records_input_tokens_not_null` (n): `NOT NULL input_tokens`
- `usage_records_metadata_not_null` (n): `NOT NULL metadata`
- `usage_records_order_id_fkey` (foreign key): `FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL`
- `usage_records_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL`
- `usage_records_output_tokens_not_null` (n): `NOT NULL output_tokens`
- `usage_records_recorded_at_not_null` (n): `NOT NULL recorded_at`
- `usage_records_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE RESTRICT`
- `usage_records_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_usage_user_time`: `btree (user_id, recorded_at DESC)`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `user_access_policies`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `organization_id` | uuid | yes |  |
| `model_access` | text | no | `'all'::text` |
| `selected_models` | text[] | no | `'{}'::text[]` |
| `provider_access` | text | no | `'all'::text` |
| `selected_providers` | text[] | no | `'{}'::text[]` |
| `api_access` | boolean | no | `true` |
| `analytics_access` | boolean | no | `true` |
| `monthly_spend_limit` | numeric(14,2) | yes |  |
| `rate_limit` | text | yes |  |
| `internal_note` | text | yes |  |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `user_access_policies_pkey` (primary key): `PRIMARY KEY (id)`
- `user_access_policies_user_id_organization_id_key` (unique): `UNIQUE (user_id, organization_id)`
- `user_access_policies_model_access_check` (check): `CHECK ((model_access = ANY (ARRAY['all'::text, 'selected'::text])))`
- `user_access_policies_provider_access_check` (check): `CHECK ((provider_access = ANY (ARRAY['all'::text, 'selected'::text])))`
- `user_access_policies_analytics_access_not_null` (n): `NOT NULL analytics_access`
- `user_access_policies_api_access_not_null` (n): `NOT NULL api_access`
- `user_access_policies_created_at_not_null` (n): `NOT NULL created_at`
- `user_access_policies_id_not_null` (n): `NOT NULL id`
- `user_access_policies_model_access_not_null` (n): `NOT NULL model_access`
- `user_access_policies_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE`
- `user_access_policies_provider_access_not_null` (n): `NOT NULL provider_access`
- `user_access_policies_selected_models_not_null` (n): `NOT NULL selected_models`
- `user_access_policies_selected_providers_not_null` (n): `NOT NULL selected_providers`
- `user_access_policies_updated_at_not_null` (n): `NOT NULL updated_at`
- `user_access_policies_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE CASCADE`
- `user_access_policies_user_id_not_null` (n): `NOT NULL user_id`

**Indexes (besides constraint indexes):**

- `idx_access_policies_user`: `btree (user_id)`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## `wallet_accounts`

| Column | Type | Null | Default |
|---|---|---|---|
| `id` | uuid | no | `gen_random_uuid()` |
| `user_id` | text | no |  |
| `organization_id` | uuid | yes |  |
| `balance` | numeric(14,2) | no | `0` |
| `currency` | character(3) | no | `'INR'::bpchar` |
| `status` | text | no | `'active'::text` |
| `created_at` | timestamp with time zone | no | `now()` |
| `updated_at` | timestamp with time zone | no | `now()` |

**Constraints:**

- `wallet_accounts_pkey` (primary key): `PRIMARY KEY (id)`
- `wallet_accounts_user_id_organization_id_key` (unique): `UNIQUE (user_id, organization_id)`
- `wallet_accounts_balance_check` (check): `CHECK ((balance >= (0)::numeric))`
- `wallet_accounts_status_check` (check): `CHECK ((status = ANY (ARRAY['active'::text, 'frozen'::text, 'closed'::text])))`
- `wallet_accounts_balance_not_null` (n): `NOT NULL balance`
- `wallet_accounts_created_at_not_null` (n): `NOT NULL created_at`
- `wallet_accounts_currency_not_null` (n): `NOT NULL currency`
- `wallet_accounts_id_not_null` (n): `NOT NULL id`
- `wallet_accounts_organization_id_fkey` (foreign key): `FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL`
- `wallet_accounts_status_not_null` (n): `NOT NULL status`
- `wallet_accounts_updated_at_not_null` (n): `NOT NULL updated_at`
- `wallet_accounts_user_id_fkey` (foreign key): `FOREIGN KEY (user_id) REFERENCES profiles(user_id) ON DELETE RESTRICT`
- `wallet_accounts_user_id_not_null` (n): `NOT NULL user_id`

**Triggers:**

- `set_updated_at`: BEFORE UPDATE, `set_updated_at()`

**RLS:** enabled. No policies: only roles that bypass RLS (`service_role`, the table owner) can read or write.

## Proposed objects: migrations 016-018 (2026-12-01, NOT in production)

These exist only after their migrations are approved and applied (`database/migrations/MIGRATIONS.md`). They are
listed here so the backend code that uses them can be read against a definition.

### `customer_storage_used_bytes(p_user_id text) -> bigint` (016)

- `SECURITY DEFINER`, `search_path = ''`, `STABLE`. EXECUTE: `service_role` only.
- Sums `storage.objects.metadata->>'size'` (negative or missing sizes count as 0) for objects named `<p_user_id>/...`
  in `workspace-files`, `profile-avatars`, `notebook-files`, `inference-outputs`, `model-artifacts`.
- Refuses an empty user id or one containing `/` (SQLSTATE 22023).
- 016 also sets `storage.buckets.file_size_limit = 524288000` (500 MB) on those buckets where it is unset or larger.

### `rate_limit_counters` (017)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `key` | text | no | | Primary key; 1-200 characters: a rule name plus an IP or a SHA-256 prefix of a credential |
| `hit_count` | integer | no | | `>= 0` |
| `reset_at` | timestamptz | no | | End of the fixed window |

- Index `idx_rate_limit_counters_reset_at (reset_at)`. RLS on, no policies. Grants: `service_role` SELECT, INSERT,
  UPDATE, DELETE; none for `anon`/`authenticated`.
- `rate_limit_hit(p_keys text[], p_window_ms integer[])` returns `(key, hit_count, reset_at)` per key, in input order:
  1-10 keys, windows 1 s to 24 h, one atomic upsert per key; deletes rows expired over an hour, about 1 call in 500.
  EXECUTE: `service_role` only.

### `payment_orders` (018)

| Column | Type | Null | Default | Notes |
|---|---|---|---|---|
| `id` | text | no | | Primary key; `^[A-Za-z0-9_-]{8,50}$` (the gateway order id, `IXW...`) |
| `user_id` | text | no | | The paying customer (Cognito `sub`) |
| `gateway` | text | no | `'paytm'` | CHECK `IN ('paytm')` |
| `amount` | numeric(12,2) | no | | CHECK `> 0` |
| `currency` | text | no | `'INR'` | CHECK `= 'INR'` |
| `status` | text | no | `'created'` | CHECK `IN ('created','pending','success','failed')` |
| `gateway_txn_id` | text | yes | | UNIQUE: one gateway transaction settles at most one order |
| `result_code` | text | yes | | |
| `result_message` | text | yes | | |
| `credited_at` | timestamptz | yes | | When the wallet was credited |
| `created_at` | timestamptz | no | `now()` | |
| `updated_at` | timestamptz | no | `now()` | |

- CHECK: `status <> 'success' OR (gateway_txn_id IS NOT NULL AND credited_at IS NOT NULL)`.
- Index `idx_payment_orders_user_created (user_id, created_at DESC)`. RLS on, no policies. Grants: `service_role`
  SELECT, INSERT, UPDATE; none for the browser roles.
