-- 000: baseline schema for tables that no other migration creates
--
-- STATUS: PROPOSED. FOR NEW ENVIRONMENTS ONLY. DO NOT RUN ON PRODUCTION: production already has every object here
-- (this file was generated from it). It is idempotent, so an accidental run changes nothing structural, but it does
-- CREATE OR REPLACE the three functions below with production's own definitions.
--
-- Why: 18 production tables were created outside this repository (Supabase dashboard / SQL editor; no CREATE TABLE
-- for them exists anywhere in git history) and 13 more are created only by application code at startup
-- (notifications init_db, SQLAlchemy create_all). Without this file a fresh database cannot be built from the
-- repository, and migrations 004, 005, 006, 011 and 012 fail on missing tables.
--
-- Source: read-only `pg_dump --schema-only --schema=public` of production, 2026-11-30 (PostgreSQL 17, no data).
-- Order in a new environment: this file first, then 003 → 014 as listed in MIGRATIONS.md.
-- Prerequisite: Supabase roles anon, authenticated and service_role exist (any Supabase project has them).
--
-- Tables from the dashboard (18): admin_sessions, admin_users, audit_logs, deployments, gpu_listings, gpu_providers,
--   inferxe_notifications, notebook_sessions, order_reviews, orders, organization_members, organizations, profiles,
--   saved_gpu_listings, ssh_public_keys, usage_records, user_access_policies, wallet_accounts.
-- Tables otherwise created only by application code (13): api_keys, gpu_deployments, gpu_inventory,
--   gpu_maintenance_schedules, inference_requests, notebook_instances, notification_outbox, notifications, ssh_keys,
--   users, wallet_transactions, wallets, workspace_settings.
-- Not here (their own migrations create them): chat_history, document_metadata (003), customer_plans (004),
--   customer_workspace_files (009), gpu_health_history (010), routing_decisions (008).
--
-- The schema matches production as of 2026-11-30, including columns and indexes that later migrations add with
-- IF NOT EXISTS (004, 005, 009, 012), so those migrations are no-ops after it.
--
-- Rollback (new environment only; destroys every table listed above and their data):
--   DROP TABLE IF EXISTS <the 32 tables above> CASCADE;
--   DROP FUNCTION IF EXISTS public.sync_customer_profile(text, text, text, text), public.bump_admin_session_version(),
--     public.set_updated_at() CASCADE;
-- Never run the rollback against production.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── Tables ──────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.admin_sessions (
    id uuid NOT NULL,
    admin_user_id uuid NOT NULL,
    session_version bigint NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT admin_sessions_expiration_after_creation CHECK ((expires_at > created_at))
);

CREATE TABLE IF NOT EXISTS public.admin_users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    email text NOT NULL,
    password_hash text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    session_version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login timestamp with time zone,
    role text DEFAULT 'admin'::text NOT NULL,
    CONSTRAINT admin_users_email_normalized CHECK ((email = lower(btrim(email)))),
    CONSTRAINT admin_users_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'superadmin'::text]))),
    CONSTRAINT admin_users_session_version_check CHECK ((session_version > 0))
);

CREATE TABLE IF NOT EXISTS public.api_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    organization_id uuid,
    name text NOT NULL,
    key_prefix text NOT NULL,
    secret_hash text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    expires_at timestamp with time zone,
    revoked_at timestamp with time zone,
    status text DEFAULT 'active'::text NOT NULL,
    CONSTRAINT api_keys_status_check CHECK ((status = ANY (ARRAY['active'::text, 'revoked'::text, 'expired'::text])))
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_user_id text,
    organization_id uuid,
    action text NOT NULL,
    target_type text,
    target_id text,
    details jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.deployments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    organization_id uuid,
    listing_id uuid,
    name text NOT NULL,
    model_name text NOT NULL,
    gpu_model text NOT NULL,
    region text,
    status text DEFAULT 'provisioning'::text NOT NULL,
    hourly_rate numeric(12,2) DEFAULT 0 NOT NULL,
    provider_instance_id text,
    endpoint_url text,
    started_at timestamp with time zone,
    stopped_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    currency character(3) DEFAULT 'INR'::bpchar NOT NULL,
    provider_id text,
    ssh_host text,
    ssh_port integer,
    ssh_username text,
    error_message text,
    idempotency_key text,
    last_status_sync_at timestamp with time zone,
    CONSTRAINT deployments_currency_iso CHECK ((currency ~ '^[A-Z]{3}$'::text)),
    CONSTRAINT deployments_hourly_rate_check CHECK ((hourly_rate >= (0)::numeric)),
    CONSTRAINT deployments_ssh_port_check CHECK (((ssh_port IS NULL) OR ((ssh_port >= 1) AND (ssh_port <= 65535)))),
    CONSTRAINT deployments_status_check CHECK ((status = ANY (ARRAY['provisioning'::text, 'running'::text, 'stopped'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'terminated'::text])))
);

CREATE TABLE IF NOT EXISTS public.gpu_deployments (
    id character varying(64) NOT NULL,
    user_id character varying(128) NOT NULL,
    name character varying(128) NOT NULL,
    model character varying(128) NOT NULL,
    gpu character varying(64) NOT NULL,
    vram character varying(64) NOT NULL,
    region character varying(128) NOT NULL,
    hourly_rate numeric(10,2) NOT NULL,
    status character varying(32) DEFAULT 'Provisioning'::character varying NOT NULL,
    error_message text,
    idempotency_key character varying(255),
    created_at text NOT NULL,
    updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.gpu_inventory (
    id character varying(64) NOT NULL,
    name character varying(128) NOT NULL,
    gpu_model character varying(128) NOT NULL,
    vram character varying(64) NOT NULL,
    region character varying(128) NOT NULL,
    price numeric(10,2) NOT NULL,
    currency character varying(16) DEFAULT 'INR'::character varying NOT NULL,
    billing_unit character varying(32) DEFAULT 'hr'::character varying NOT NULL,
    updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.gpu_listings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_id uuid,
    name text NOT NULL,
    gpu_model text NOT NULL,
    vram text,
    architecture text,
    bandwidth text,
    tflops text,
    region text,
    quantity integer DEFAULT 0 NOT NULL,
    hourly_price numeric(12,2) DEFAULT 0 NOT NULL,
    currency character(3) DEFAULT 'INR'::bpchar NOT NULL,
    status text DEFAULT 'available'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT gpu_listings_hourly_price_check CHECK ((hourly_price >= (0)::numeric)),
    CONSTRAINT gpu_listings_quantity_check CHECK ((quantity >= 0)),
    CONSTRAINT gpu_listings_status_check CHECK ((status = ANY (ARRAY['available'::text, 'paused'::text, 'maintenance'::text, 'unavailable'::text])))
);

CREATE TABLE IF NOT EXISTS public.gpu_maintenance_schedules (
    id character varying(64) NOT NULL,
    cluster_region character varying(128) NOT NULL,
    gpu_model character varying(128),
    window_start text NOT NULL,
    window_end text NOT NULL,
    reason text NOT NULL,
    status character varying(32) DEFAULT 'SCHEDULED'::character varying NOT NULL,
    scheduled_by character varying(128),
    created_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.gpu_providers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text,
    region text,
    status text DEFAULT 'active'::text NOT NULL,
    integration_metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT gpu_providers_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'pending'::text, 'maintenance'::text])))
);

CREATE TABLE IF NOT EXISTS public.inference_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text,
    organization_id uuid,
    api_key_id uuid,
    deployment_id uuid,
    model_name text,
    provider_name text,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    latency_ms integer,
    status text DEFAULT 'pending'::text NOT NULL,
    error_message text,
    cost numeric(14,4) DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT inference_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'success'::text, 'failed'::text])))
);

CREATE TABLE IF NOT EXISTS public.inferxe_notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    title text NOT NULL,
    message text NOT NULL,
    notification_type text DEFAULT 'general'::text,
    delivery_channel text DEFAULT 'in_app'::text,
    delivery_status text DEFAULT 'pending'::text NOT NULL,
    error_message text,
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now(),
    delivered_at timestamp with time zone,
    read_at timestamp with time zone,
    CONSTRAINT inferxe_notifications_delivery_status_check CHECK ((delivery_status = ANY (ARRAY['pending'::text, 'sent'::text, 'failed'::text])))
);

CREATE TABLE IF NOT EXISTS public.notebook_instances (
    id uuid NOT NULL,
    user_id character varying(255) NOT NULL,
    name character varying(255) NOT NULL,
    gpu_profile character varying(128) NOT NULL,
    status character varying(32) NOT NULL,
    runtime_type character varying(64) NOT NULL,
    runtime_reference character varying(255),
    selected_ssh_key_id uuid,
    token_hash character varying(64),
    created_at timestamp with time zone NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    last_active_at timestamp with time zone
);

CREATE TABLE IF NOT EXISTS public.notebook_sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    deployment_id uuid,
    name text DEFAULT 'Notebook'::text NOT NULL,
    status text DEFAULT 'stopped'::text NOT NULL,
    session_url text,
    storage_path text,
    bot_access_enabled boolean DEFAULT false NOT NULL,
    started_at timestamp with time zone,
    stopped_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    gpu_profile text DEFAULT 'NVIDIA L4'::text NOT NULL,
    runtime_type text DEFAULT 'simulated'::text NOT NULL,
    runtime_reference text,
    selected_ssh_key_id uuid,
    token_hash character varying(64),
    last_active_at timestamp with time zone,
    CONSTRAINT chk_notebook_sessions_status CHECK ((status = ANY (ARRAY['starting'::text, 'provisioning'::text, 'running'::text, 'stopped'::text, 'failed'::text, 'terminated'::text])))
);

CREATE TABLE IF NOT EXISTS public.notification_outbox (
    id character varying(64) NOT NULL,
    event_type character varying(64) NOT NULL,
    user_id character varying(128),
    payload text NOT NULL,
    idempotency_key character varying(255),
    status character varying(32) DEFAULT 'PENDING'::character varying NOT NULL,
    retry_count integer DEFAULT 0 NOT NULL,
    created_at text NOT NULL,
    processed_at text,
    error text
);

CREATE TABLE IF NOT EXISTS public.notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    title text NOT NULL,
    detail text,
    notification_type text DEFAULT 'general'::text NOT NULL,
    is_read boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    read_at timestamp with time zone,
    metadata text DEFAULT '{}'::text,
    related_entity_id character varying(128),
    message text DEFAULT ''::text
);

CREATE TABLE IF NOT EXISTS public.order_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_id uuid NOT NULL,
    user_id text NOT NULL,
    rating smallint NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT order_reviews_rating_check CHECK (((rating >= 1) AND (rating <= 5)))
);

CREATE TABLE IF NOT EXISTS public.orders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    order_number text,
    user_id text NOT NULL,
    organization_id uuid,
    deployment_id uuid,
    item_name text NOT NULL,
    provider_name text,
    order_date timestamp with time zone DEFAULT now() NOT NULL,
    duration_minutes integer,
    total_cost numeric(14,2) DEFAULT 0 NOT NULL,
    currency character(3) DEFAULT 'INR'::bpchar NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    details text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT orders_duration_minutes_check CHECK (((duration_minutes IS NULL) OR (duration_minutes >= 0))),
    CONSTRAINT orders_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'running'::text, 'completed'::text, 'cancelled'::text, 'archived'::text, 'failed'::text]))),
    CONSTRAINT orders_total_cost_check CHECK ((total_cost >= (0)::numeric))
);

CREATE TABLE IF NOT EXISTS public.organization_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    user_id text NOT NULL,
    member_role text DEFAULT 'developer'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    joined_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT organization_members_member_role_check CHECK ((member_role = ANY (ARRAY['owner'::text, 'admin'::text, 'developer'::text, 'viewer'::text]))),
    CONSTRAINT organization_members_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'invited'::text])))
);

CREATE TABLE IF NOT EXISTS public.organizations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text,
    billing_email text,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    owner_user_id text,
    CONSTRAINT organizations_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'suspended'::text])))
);

CREATE TABLE IF NOT EXISTS public.profiles (
    user_id text NOT NULL,
    full_name text NOT NULL,
    email text NOT NULL,
    username text,
    avatar_path text,
    role text DEFAULT 'customer'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    organization_id uuid,
    auth_provider text DEFAULT 'cognito'::text NOT NULL,
    last_active_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_login_at timestamp with time zone,
    last_seen_at timestamp with time zone DEFAULT now(),
    login_count integer DEFAULT 0 NOT NULL,
    phone_number text,
    organization text,
    CONSTRAINT profiles_role_check CHECK ((role = ANY (ARRAY['admin'::text, 'customer'::text, 'provider'::text, 'developer'::text, 'viewer'::text]))),
    CONSTRAINT profiles_status_check CHECK ((status = ANY (ARRAY['active'::text, 'inactive'::text, 'pending'::text, 'suspended'::text])))
);

CREATE TABLE IF NOT EXISTS public.saved_gpu_listings (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    listing_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.saved_llm_models (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    model_id text NOT NULL,
    model_name text NOT NULL,
    provider text NOT NULL,
    playground_model_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE IF NOT EXISTS public.ssh_keys (
    id uuid NOT NULL,
    user_id character varying(255) NOT NULL,
    name character varying(255) NOT NULL,
    public_key text NOT NULL,
    fingerprint character varying(128) NOT NULL,
    key_type character varying(32) NOT NULL,
    created_at timestamp with time zone NOT NULL
);

CREATE TABLE IF NOT EXISTS public.ssh_public_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    name text NOT NULL,
    public_key text NOT NULL,
    fingerprint text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone
);

CREATE TABLE IF NOT EXISTS public.usage_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    organization_id uuid,
    deployment_id uuid,
    order_id uuid,
    model_name text,
    gpu_model text,
    input_tokens bigint DEFAULT 0 NOT NULL,
    output_tokens bigint DEFAULT 0 NOT NULL,
    duration_seconds numeric(14,3) DEFAULT 0 NOT NULL,
    amount numeric(14,4) DEFAULT 0 NOT NULL,
    currency character(3) DEFAULT 'INR'::bpchar NOT NULL,
    recorded_at timestamp with time zone DEFAULT now() NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT usage_records_amount_check CHECK ((amount >= (0)::numeric)),
    CONSTRAINT usage_records_duration_seconds_check CHECK ((duration_seconds >= (0)::numeric)),
    CONSTRAINT usage_records_input_tokens_check CHECK ((input_tokens >= 0)),
    CONSTRAINT usage_records_output_tokens_check CHECK ((output_tokens >= 0))
);

CREATE TABLE IF NOT EXISTS public.user_access_policies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    organization_id uuid,
    model_access text DEFAULT 'all'::text NOT NULL,
    selected_models text[] DEFAULT '{}'::text[] NOT NULL,
    provider_access text DEFAULT 'all'::text NOT NULL,
    selected_providers text[] DEFAULT '{}'::text[] NOT NULL,
    api_access boolean DEFAULT true NOT NULL,
    analytics_access boolean DEFAULT true NOT NULL,
    monthly_spend_limit numeric(14,2),
    rate_limit text,
    internal_note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT user_access_policies_model_access_check CHECK ((model_access = ANY (ARRAY['all'::text, 'selected'::text]))),
    CONSTRAINT user_access_policies_provider_access_check CHECK ((provider_access = ANY (ARRAY['all'::text, 'selected'::text])))
);

CREATE TABLE IF NOT EXISTS public.users (
    id character varying(128) NOT NULL,
    email character varying(255) NOT NULL,
    full_name character varying(255) DEFAULT ''::character varying NOT NULL,
    role character varying(32) DEFAULT 'customer'::character varying NOT NULL,
    status character varying(32) DEFAULT 'active'::character varying NOT NULL,
    created_at character varying(64) NOT NULL
);

CREATE TABLE IF NOT EXISTS public.wallet_accounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id text NOT NULL,
    organization_id uuid,
    balance numeric(14,2) DEFAULT 0 NOT NULL,
    currency character(3) DEFAULT 'INR'::bpchar NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT wallet_accounts_balance_check CHECK ((balance >= (0)::numeric)),
    CONSTRAINT wallet_accounts_status_check CHECK ((status = ANY (ARRAY['active'::text, 'frozen'::text, 'closed'::text])))
);

CREATE TABLE IF NOT EXISTS public.wallet_transactions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    wallet_id uuid,
    user_id text NOT NULL,
    order_id uuid,
    transaction_reference text,
    transaction_type text NOT NULL,
    direction text NOT NULL,
    amount numeric(14,2) NOT NULL,
    currency character(3) DEFAULT 'INR'::bpchar NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    description text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    balance_after numeric(14,2),
    idempotency_key character varying(255),
    updated_at text DEFAULT ''::text NOT NULL,
    parent_transaction_id uuid,
    refunded_amount numeric(14,2) DEFAULT 0 NOT NULL,
    source character varying(32) DEFAULT 'legacy'::character varying NOT NULL,
    CONSTRAINT wallet_transactions_amount_check CHECK ((amount > (0)::numeric)),
    CONSTRAINT wallet_transactions_direction_check CHECK ((direction = ANY (ARRAY['credit'::text, 'debit'::text]))),
    CONSTRAINT wallet_transactions_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'failed'::text, 'reversed'::text]))),
    CONSTRAINT wallet_transactions_transaction_type_check CHECK ((transaction_type = ANY (ARRAY['top_up'::text, 'usage_charge'::text, 'refund'::text, 'adjustment'::text])))
);

CREATE TABLE IF NOT EXISTS public.wallets (
    user_id character varying(128) NOT NULL,
    balance numeric(14,2) DEFAULT 0.0 NOT NULL,
    currency character varying(16) DEFAULT 'INR'::character varying NOT NULL,
    low_balance_alert_level character varying(32) DEFAULT 'NORMAL'::character varying NOT NULL,
    updated_at text NOT NULL
);

CREATE TABLE IF NOT EXISTS public.workspace_settings (
    user_id character varying(128) NOT NULL,
    monthly_budget numeric(14,2) DEFAULT 10000.0 NOT NULL,
    spending_alerts_enabled boolean DEFAULT true NOT NULL,
    weekly_report_enabled boolean DEFAULT false NOT NULL,
    cors_origins text DEFAULT 'https://app.novatech.ai, http://localhost:3000'::text NOT NULL,
    updated_at text NOT NULL,
    budget_configured boolean DEFAULT false NOT NULL
);

-- ── Primary keys, unique and check constraints ──────────────────────────────────────────────────────────
DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.admin_sessions'::regclass AND conname = 'admin_sessions_pkey') THEN
        ALTER TABLE ONLY public.admin_sessions ADD CONSTRAINT admin_sessions_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.admin_users'::regclass AND conname = 'admin_users_pkey') THEN
        ALTER TABLE ONLY public.admin_users ADD CONSTRAINT admin_users_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.api_keys'::regclass AND conname = 'api_keys_pkey') THEN
        ALTER TABLE ONLY public.api_keys ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.audit_logs'::regclass AND conname = 'audit_logs_pkey') THEN
        ALTER TABLE ONLY public.audit_logs ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass AND conname = 'deployments_pkey') THEN
        ALTER TABLE ONLY public.deployments ADD CONSTRAINT deployments_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_deployments'::regclass AND conname = 'gpu_deployments_pkey') THEN
        ALTER TABLE ONLY public.gpu_deployments ADD CONSTRAINT gpu_deployments_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_inventory'::regclass AND conname = 'gpu_inventory_pkey') THEN
        ALTER TABLE ONLY public.gpu_inventory ADD CONSTRAINT gpu_inventory_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass AND conname = 'gpu_listings_pkey') THEN
        ALTER TABLE ONLY public.gpu_listings ADD CONSTRAINT gpu_listings_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_maintenance_schedules'::regclass AND conname = 'gpu_maintenance_schedules_pkey') THEN
        ALTER TABLE ONLY public.gpu_maintenance_schedules ADD CONSTRAINT gpu_maintenance_schedules_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_providers'::regclass AND conname = 'gpu_providers_pkey') THEN
        ALTER TABLE ONLY public.gpu_providers ADD CONSTRAINT gpu_providers_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_providers'::regclass AND conname = 'gpu_providers_slug_key') THEN
        ALTER TABLE ONLY public.gpu_providers ADD CONSTRAINT gpu_providers_slug_key UNIQUE (slug);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass AND conname = 'inference_requests_pkey') THEN
        ALTER TABLE ONLY public.inference_requests ADD CONSTRAINT inference_requests_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inferxe_notifications'::regclass AND conname = 'inferxe_notifications_pkey') THEN
        ALTER TABLE ONLY public.inferxe_notifications ADD CONSTRAINT inferxe_notifications_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_instances'::regclass AND conname = 'notebook_instances_pkey') THEN
        ALTER TABLE ONLY public.notebook_instances ADD CONSTRAINT notebook_instances_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_sessions'::regclass AND conname = 'notebook_sessions_pkey') THEN
        ALTER TABLE ONLY public.notebook_sessions ADD CONSTRAINT notebook_sessions_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notification_outbox'::regclass AND conname = 'notification_outbox_idempotency_key_key') THEN
        ALTER TABLE ONLY public.notification_outbox ADD CONSTRAINT notification_outbox_idempotency_key_key UNIQUE (idempotency_key);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notification_outbox'::regclass AND conname = 'notification_outbox_pkey') THEN
        ALTER TABLE ONLY public.notification_outbox ADD CONSTRAINT notification_outbox_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_pkey') THEN
        ALTER TABLE ONLY public.notifications ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.order_reviews'::regclass AND conname = 'order_reviews_order_id_user_id_key') THEN
        ALTER TABLE ONLY public.order_reviews ADD CONSTRAINT order_reviews_order_id_user_id_key UNIQUE (order_id, user_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.order_reviews'::regclass AND conname = 'order_reviews_pkey') THEN
        ALTER TABLE ONLY public.order_reviews ADD CONSTRAINT order_reviews_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.orders'::regclass AND conname = 'orders_order_number_key') THEN
        ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_order_number_key UNIQUE (order_number);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.orders'::regclass AND conname = 'orders_pkey') THEN
        ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organization_members'::regclass AND conname = 'organization_members_organization_id_user_id_key') THEN
        ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_organization_id_user_id_key UNIQUE (organization_id, user_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organization_members'::regclass AND conname = 'organization_members_pkey') THEN
        ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organizations'::regclass AND conname = 'organizations_pkey') THEN
        ALTER TABLE ONLY public.organizations ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organizations'::regclass AND conname = 'organizations_slug_key') THEN
        ALTER TABLE ONLY public.organizations ADD CONSTRAINT organizations_slug_key UNIQUE (slug);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_email_key') THEN
        ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_email_key UNIQUE (email);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_pkey') THEN
        ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_pkey PRIMARY KEY (user_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_gpu_listings'::regclass AND conname = 'saved_gpu_listings_pkey') THEN
        ALTER TABLE ONLY public.saved_gpu_listings ADD CONSTRAINT saved_gpu_listings_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_gpu_listings'::regclass AND conname = 'saved_gpu_listings_user_id_listing_id_key') THEN
        ALTER TABLE ONLY public.saved_gpu_listings ADD CONSTRAINT saved_gpu_listings_user_id_listing_id_key UNIQUE (user_id, listing_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_pkey') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_user_id_model_id_key') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_user_id_model_id_key UNIQUE (user_id, model_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_model_id_check') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_model_id_check CHECK (length(model_id) BETWEEN 1 AND 300);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_model_name_check') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_model_name_check CHECK (length(model_name) BETWEEN 1 AND 200);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_provider_check') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_provider_check CHECK (length(provider) BETWEEN 1 AND 120);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_playground_model_id_check') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_playground_model_id_check CHECK (playground_model_id IS NULL OR length(playground_model_id) BETWEEN 1 AND 300);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ssh_keys'::regclass AND conname = 'ssh_keys_pkey') THEN
        ALTER TABLE ONLY public.ssh_keys ADD CONSTRAINT ssh_keys_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ssh_public_keys'::regclass AND conname = 'ssh_public_keys_pkey') THEN
        ALTER TABLE ONLY public.ssh_public_keys ADD CONSTRAINT ssh_public_keys_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ssh_public_keys'::regclass AND conname = 'ssh_public_keys_user_id_fingerprint_key') THEN
        ALTER TABLE ONLY public.ssh_public_keys ADD CONSTRAINT ssh_public_keys_user_id_fingerprint_key UNIQUE (user_id, fingerprint);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ssh_keys'::regclass AND conname = 'uq_ssh_keys_user_fingerprint') THEN
        ALTER TABLE ONLY public.ssh_keys ADD CONSTRAINT uq_ssh_keys_user_fingerprint UNIQUE (user_id, fingerprint);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.usage_records'::regclass AND conname = 'usage_records_pkey') THEN
        ALTER TABLE ONLY public.usage_records ADD CONSTRAINT usage_records_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.user_access_policies'::regclass AND conname = 'user_access_policies_pkey') THEN
        ALTER TABLE ONLY public.user_access_policies ADD CONSTRAINT user_access_policies_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.user_access_policies'::regclass AND conname = 'user_access_policies_user_id_organization_id_key') THEN
        ALTER TABLE ONLY public.user_access_policies ADD CONSTRAINT user_access_policies_user_id_organization_id_key UNIQUE (user_id, organization_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.users'::regclass AND conname = 'users_email_key') THEN
        ALTER TABLE ONLY public.users ADD CONSTRAINT users_email_key UNIQUE (email);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.users'::regclass AND conname = 'users_pkey') THEN
        ALTER TABLE ONLY public.users ADD CONSTRAINT users_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_accounts'::regclass AND conname = 'wallet_accounts_pkey') THEN
        ALTER TABLE ONLY public.wallet_accounts ADD CONSTRAINT wallet_accounts_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_accounts'::regclass AND conname = 'wallet_accounts_user_id_organization_id_key') THEN
        ALTER TABLE ONLY public.wallet_accounts ADD CONSTRAINT wallet_accounts_user_id_organization_id_key UNIQUE (user_id, organization_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass AND conname = 'wallet_transactions_pkey') THEN
        ALTER TABLE ONLY public.wallet_transactions ADD CONSTRAINT wallet_transactions_pkey PRIMARY KEY (id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass AND conname = 'wallet_transactions_transaction_reference_key') THEN
        ALTER TABLE ONLY public.wallet_transactions ADD CONSTRAINT wallet_transactions_transaction_reference_key UNIQUE (transaction_reference);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallets'::regclass AND conname = 'wallets_pkey') THEN
        ALTER TABLE ONLY public.wallets ADD CONSTRAINT wallets_pkey PRIMARY KEY (user_id);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.workspace_settings'::regclass AND conname = 'workspace_settings_pkey') THEN
        ALTER TABLE ONLY public.workspace_settings ADD CONSTRAINT workspace_settings_pkey PRIMARY KEY (user_id);
    END IF;
END $baseline$;

-- ── Foreign keys (after all tables: profiles and organizations reference each other) ────────────────────
DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.admin_sessions'::regclass AND conname = 'admin_sessions_admin_user_id_fkey') THEN
        ALTER TABLE ONLY public.admin_sessions ADD CONSTRAINT admin_sessions_admin_user_id_fkey FOREIGN KEY (admin_user_id) REFERENCES public.admin_users(id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.api_keys'::regclass AND conname = 'api_keys_organization_id_fkey') THEN
        ALTER TABLE ONLY public.api_keys ADD CONSTRAINT api_keys_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.api_keys'::regclass AND conname = 'api_keys_user_id_fkey') THEN
        ALTER TABLE ONLY public.api_keys ADD CONSTRAINT api_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.audit_logs'::regclass AND conname = 'audit_logs_actor_user_id_fkey') THEN
        ALTER TABLE ONLY public.audit_logs ADD CONSTRAINT audit_logs_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.profiles(user_id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.audit_logs'::regclass AND conname = 'audit_logs_organization_id_fkey') THEN
        ALTER TABLE ONLY public.audit_logs ADD CONSTRAINT audit_logs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass AND conname = 'deployments_listing_id_fkey') THEN
        ALTER TABLE ONLY public.deployments ADD CONSTRAINT deployments_listing_id_fkey FOREIGN KEY (listing_id) REFERENCES public.gpu_listings(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass AND conname = 'deployments_organization_id_fkey') THEN
        ALTER TABLE ONLY public.deployments ADD CONSTRAINT deployments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.deployments'::regclass AND conname = 'deployments_user_id_fkey') THEN
        ALTER TABLE ONLY public.deployments ADD CONSTRAINT deployments_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_sessions'::regclass AND conname = 'fk_notebook_sessions_selected_ssh_key_id') THEN
        ALTER TABLE ONLY public.notebook_sessions ADD CONSTRAINT fk_notebook_sessions_selected_ssh_key_id FOREIGN KEY (selected_ssh_key_id) REFERENCES public.ssh_public_keys(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass AND conname = 'fk_wallet_tx_parent') THEN
        ALTER TABLE ONLY public.wallet_transactions ADD CONSTRAINT fk_wallet_tx_parent FOREIGN KEY (parent_transaction_id) REFERENCES public.wallet_transactions(id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.gpu_listings'::regclass AND conname = 'gpu_listings_provider_id_fkey') THEN
        ALTER TABLE ONLY public.gpu_listings ADD CONSTRAINT gpu_listings_provider_id_fkey FOREIGN KEY (provider_id) REFERENCES public.gpu_providers(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass AND conname = 'inference_requests_api_key_id_fkey') THEN
        ALTER TABLE ONLY public.inference_requests ADD CONSTRAINT inference_requests_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass AND conname = 'inference_requests_deployment_id_fkey') THEN
        ALTER TABLE ONLY public.inference_requests ADD CONSTRAINT inference_requests_deployment_id_fkey FOREIGN KEY (deployment_id) REFERENCES public.deployments(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass AND conname = 'inference_requests_organization_id_fkey') THEN
        ALTER TABLE ONLY public.inference_requests ADD CONSTRAINT inference_requests_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.inference_requests'::regclass AND conname = 'inference_requests_user_id_fkey') THEN
        ALTER TABLE ONLY public.inference_requests ADD CONSTRAINT inference_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_instances'::regclass AND conname = 'notebook_instances_selected_ssh_key_id_fkey') THEN
        ALTER TABLE ONLY public.notebook_instances ADD CONSTRAINT notebook_instances_selected_ssh_key_id_fkey FOREIGN KEY (selected_ssh_key_id) REFERENCES public.ssh_keys(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_sessions'::regclass AND conname = 'notebook_sessions_deployment_id_fkey') THEN
        ALTER TABLE ONLY public.notebook_sessions ADD CONSTRAINT notebook_sessions_deployment_id_fkey FOREIGN KEY (deployment_id) REFERENCES public.deployments(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notebook_sessions'::regclass AND conname = 'notebook_sessions_user_id_fkey') THEN
        ALTER TABLE ONLY public.notebook_sessions ADD CONSTRAINT notebook_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_user_id_fkey') THEN
        ALTER TABLE ONLY public.notifications ADD CONSTRAINT notifications_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.order_reviews'::regclass AND conname = 'order_reviews_order_id_fkey') THEN
        ALTER TABLE ONLY public.order_reviews ADD CONSTRAINT order_reviews_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.order_reviews'::regclass AND conname = 'order_reviews_user_id_fkey') THEN
        ALTER TABLE ONLY public.order_reviews ADD CONSTRAINT order_reviews_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.orders'::regclass AND conname = 'orders_deployment_id_fkey') THEN
        ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_deployment_id_fkey FOREIGN KEY (deployment_id) REFERENCES public.deployments(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.orders'::regclass AND conname = 'orders_organization_id_fkey') THEN
        ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.orders'::regclass AND conname = 'orders_user_id_fkey') THEN
        ALTER TABLE ONLY public.orders ADD CONSTRAINT orders_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organization_members'::regclass AND conname = 'organization_members_organization_id_fkey') THEN
        ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organization_members'::regclass AND conname = 'organization_members_user_id_fkey') THEN
        ALTER TABLE ONLY public.organization_members ADD CONSTRAINT organization_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.organizations'::regclass AND conname = 'organizations_owner_user_id_fkey') THEN
        ALTER TABLE ONLY public.organizations ADD CONSTRAINT organizations_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES public.profiles(user_id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.profiles'::regclass AND conname = 'profiles_organization_id_fkey') THEN
        ALTER TABLE ONLY public.profiles ADD CONSTRAINT profiles_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_gpu_listings'::regclass AND conname = 'saved_gpu_listings_listing_id_fkey') THEN
        ALTER TABLE ONLY public.saved_gpu_listings ADD CONSTRAINT saved_gpu_listings_listing_id_fkey FOREIGN KEY (listing_id) REFERENCES public.gpu_listings(id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_gpu_listings'::regclass AND conname = 'saved_gpu_listings_user_id_fkey') THEN
        ALTER TABLE ONLY public.saved_gpu_listings ADD CONSTRAINT saved_gpu_listings_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.saved_llm_models'::regclass AND conname = 'saved_llm_models_user_id_fkey') THEN
        ALTER TABLE ONLY public.saved_llm_models ADD CONSTRAINT saved_llm_models_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.ssh_public_keys'::regclass AND conname = 'ssh_public_keys_user_id_fkey') THEN
        ALTER TABLE ONLY public.ssh_public_keys ADD CONSTRAINT ssh_public_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.usage_records'::regclass AND conname = 'usage_records_deployment_id_fkey') THEN
        ALTER TABLE ONLY public.usage_records ADD CONSTRAINT usage_records_deployment_id_fkey FOREIGN KEY (deployment_id) REFERENCES public.deployments(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.usage_records'::regclass AND conname = 'usage_records_order_id_fkey') THEN
        ALTER TABLE ONLY public.usage_records ADD CONSTRAINT usage_records_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.usage_records'::regclass AND conname = 'usage_records_organization_id_fkey') THEN
        ALTER TABLE ONLY public.usage_records ADD CONSTRAINT usage_records_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.usage_records'::regclass AND conname = 'usage_records_user_id_fkey') THEN
        ALTER TABLE ONLY public.usage_records ADD CONSTRAINT usage_records_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.user_access_policies'::regclass AND conname = 'user_access_policies_organization_id_fkey') THEN
        ALTER TABLE ONLY public.user_access_policies ADD CONSTRAINT user_access_policies_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.user_access_policies'::regclass AND conname = 'user_access_policies_user_id_fkey') THEN
        ALTER TABLE ONLY public.user_access_policies ADD CONSTRAINT user_access_policies_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE CASCADE;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_accounts'::regclass AND conname = 'wallet_accounts_organization_id_fkey') THEN
        ALTER TABLE ONLY public.wallet_accounts ADD CONSTRAINT wallet_accounts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_accounts'::regclass AND conname = 'wallet_accounts_user_id_fkey') THEN
        ALTER TABLE ONLY public.wallet_accounts ADD CONSTRAINT wallet_accounts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass AND conname = 'wallet_transactions_order_id_fkey') THEN
        ALTER TABLE ONLY public.wallet_transactions ADD CONSTRAINT wallet_transactions_order_id_fkey FOREIGN KEY (order_id) REFERENCES public.orders(id) ON DELETE SET NULL;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass AND conname = 'wallet_transactions_user_id_fkey') THEN
        ALTER TABLE ONLY public.wallet_transactions ADD CONSTRAINT wallet_transactions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(user_id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.wallet_transactions'::regclass AND conname = 'wallet_transactions_wallet_id_fkey') THEN
        ALTER TABLE ONLY public.wallet_transactions ADD CONSTRAINT wallet_transactions_wallet_id_fkey FOREIGN KEY (wallet_id) REFERENCES public.wallet_accounts(id) ON DELETE RESTRICT;
    END IF;
END $baseline$;

-- ── Functions used by triggers and the profile sync (no migration creates them; after the tables they reference) ────
CREATE OR REPLACE FUNCTION public.bump_admin_session_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  new.updated_at := now();
  if new.password_hash is distinct from old.password_hash then
    new.session_version := old.session_version + 1;
    update public.admin_sessions
    set revoked_at = now()
    where admin_user_id = old.id
      and revoked_at is null;
  end if;
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.set_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
  new.updated_at = now();
  return new;
end;
$$;

CREATE OR REPLACE FUNCTION public.sync_customer_profile(p_user_id text, p_full_name text, p_email text, p_username text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$
DECLARE
  v_profile public.profiles%ROWTYPE;
  v_organization_id uuid;
  v_org_name text;
  v_slug_base text;
  v_slug text;
BEGIN
  IF p_user_id IS NULL OR trim(p_user_id) = ''
     OR p_email IS NULL OR trim(p_email) = '' THEN
    RAISE EXCEPTION 'User ID and email are required';
  END IF;

  -- Prevent two simultaneous logins creating duplicate organizations.
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user_id, 0));

  -- Create the profile if new; preserve existing role and status.
  INSERT INTO public.profiles (
    user_id, full_name, email, username, auth_provider
  )
  VALUES (
    p_user_id, p_full_name, p_email, p_username, 'cognito'
  )
  ON CONFLICT (user_id) DO UPDATE SET
    full_name = EXCLUDED.full_name,
    email = EXCLUDED.email,
    username = EXCLUDED.username,
    auth_provider = 'cognito'
  RETURNING * INTO v_profile;

  v_organization_id := v_profile.organization_id;

  -- Reuse an organization already owned by this user if one exists.
  IF v_organization_id IS NULL THEN
    SELECT id INTO v_organization_id
    FROM public.organizations
    WHERE owner_user_id = p_user_id
    LIMIT 1;
  END IF;

  -- Create an organization only when no assignment exists.
  IF v_organization_id IS NULL THEN
    v_org_name := COALESCE(
      NULLIF(trim(p_full_name), ''),
      split_part(p_email, '@', 1)
    ) || '''s Organization';

    v_slug_base := trim(both '-' FROM
      regexp_replace(lower(v_org_name), '[^a-z0-9]+', '-', 'g')
    );

    v_slug := COALESCE(NULLIF(v_slug_base, ''), 'organization')
      || '-' || left(
        regexp_replace(p_user_id, '[^a-zA-Z0-9]', '', 'g'),
        12
      );

    INSERT INTO public.organizations (
      name, slug, billing_email, owner_user_id, status
    )
    VALUES (
      v_org_name, v_slug, p_email, p_user_id, 'active'
    )
    RETURNING id INTO v_organization_id;
  END IF;

  UPDATE public.profiles
  SET organization_id = v_organization_id
  WHERE user_id = p_user_id
  RETURNING * INTO v_profile;

  RETURN jsonb_build_object(
    'user_id', v_profile.user_id,
    'full_name', v_profile.full_name,
    'email', v_profile.email,
    'username', v_profile.username,
    'role', v_profile.role,
    'status', v_profile.status,
    'organization_id', v_profile.organization_id
  );
END;
$$;

-- ── Function privileges ─────────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION public.bump_admin_session_version() FROM PUBLIC;

GRANT ALL ON FUNCTION public.bump_admin_session_version() TO service_role;

GRANT ALL ON FUNCTION public.bump_admin_session_version() TO anon;

GRANT ALL ON FUNCTION public.bump_admin_session_version() TO authenticated;

GRANT ALL ON FUNCTION public.set_updated_at() TO anon;

GRANT ALL ON FUNCTION public.set_updated_at() TO authenticated;

GRANT ALL ON FUNCTION public.set_updated_at() TO service_role;

REVOKE ALL ON FUNCTION public.sync_customer_profile(p_user_id text, p_full_name text, p_email text, p_username text) FROM PUBLIC;

GRANT ALL ON FUNCTION public.sync_customer_profile(p_user_id text, p_full_name text, p_email text, p_username text) TO service_role;

-- ── Indexes ─────────────────────────────────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS admin_sessions_user_active_idx ON public.admin_sessions USING btree (admin_user_id, expires_at) WHERE (revoked_at IS NULL);

CREATE UNIQUE INDEX IF NOT EXISTS admin_users_email_lower_unique ON public.admin_users USING btree (lower(email));

CREATE UNIQUE INDEX IF NOT EXISTS admin_users_one_active_superadmin ON public.admin_users USING btree (role) WHERE ((role = 'superadmin'::text) AND is_active);

CREATE INDEX IF NOT EXISTS deployments_user_created_idx ON public.deployments USING btree (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_access_policies_user ON public.user_access_policies USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_active_lookup ON public.admin_sessions USING btree (admin_user_id, revoked_at) WHERE (revoked_at IS NULL);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin_user_id ON public.admin_sessions USING btree (admin_user_id);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON public.admin_sessions USING btree (expires_at);

CREATE INDEX IF NOT EXISTS idx_admin_users_email_lower ON public.admin_users USING btree (lower(email));

CREATE INDEX IF NOT EXISTS idx_admin_users_role ON public.admin_users USING btree (role);

CREATE INDEX IF NOT EXISTS idx_api_keys_user ON public.api_keys USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_date ON public.audit_logs USING btree (actor_user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_deployments_status ON public.deployments USING btree (status);

CREATE INDEX IF NOT EXISTS idx_deployments_user ON public.deployments USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_gpu_dep_user_id ON public.gpu_deployments USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_gpu_listings_status ON public.gpu_listings USING btree (status);

CREATE INDEX IF NOT EXISTS idx_inference_requests_user_date ON public.inference_requests USING btree (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inferxe_notifications_created ON public.inferxe_notifications USING btree (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_inferxe_notifications_delivery ON public.inferxe_notifications USING btree (delivery_status);

CREATE INDEX IF NOT EXISTS idx_inferxe_notifications_user ON public.inferxe_notifications USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_notebook_sessions_selected_ssh_key_id ON public.notebook_sessions USING btree (selected_ssh_key_id) WHERE (selected_ssh_key_id IS NOT NULL);

CREATE INDEX IF NOT EXISTS idx_notebook_sessions_user_created ON public.notebook_sessions USING btree (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notebooks_user_created ON public.notebook_instances USING btree (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_notebooks_user_status ON public.notebook_instances USING btree (user_id, status);

CREATE INDEX IF NOT EXISTS idx_notifications_created_at ON public.notifications USING btree (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_is_read ON public.notifications USING btree (user_id, is_read);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON public.notifications USING btree (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_notifications_user_id ON public.notifications USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON public.notifications USING btree (user_id, is_read, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_orders_user_date ON public.orders USING btree (user_id, order_date DESC);

CREATE INDEX IF NOT EXISTS idx_org_members_user ON public.organization_members USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_organizations_owner_user_id ON public.organizations USING btree (owner_user_id);

CREATE INDEX IF NOT EXISTS idx_outbox_idempotency_key ON public.notification_outbox USING btree (idempotency_key);

CREATE INDEX IF NOT EXISTS idx_outbox_status ON public.notification_outbox USING btree (status);

CREATE INDEX IF NOT EXISTS idx_profiles_created_at ON public.profiles USING btree (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_profiles_email ON public.profiles USING btree (email);

CREATE INDEX IF NOT EXISTS idx_profiles_last_login_at ON public.profiles USING btree (last_login_at DESC);

CREATE INDEX IF NOT EXISTS idx_profiles_last_seen_at ON public.profiles USING btree (last_seen_at DESC);

CREATE INDEX IF NOT EXISTS idx_profiles_org ON public.profiles USING btree (organization_id);

CREATE INDEX IF NOT EXISTS idx_profiles_role_status ON public.profiles USING btree (role, status);

CREATE INDEX IF NOT EXISTS idx_ssh_keys_user ON public.ssh_public_keys USING btree (user_id);

CREATE INDEX IF NOT EXISTS idx_ssh_keys_user_created ON public.ssh_keys USING btree (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_usage_user_time ON public.usage_records USING btree (user_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_tx_user_date ON public.wallet_transactions USING btree (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_wallet_tx_user_id ON public.wallet_transactions USING btree (user_id);

CREATE INDEX IF NOT EXISTS ix_notebook_instances_selected_ssh_key_id ON public.notebook_instances USING btree (selected_ssh_key_id);

CREATE INDEX IF NOT EXISTS ix_notebook_instances_status ON public.notebook_instances USING btree (status);

CREATE INDEX IF NOT EXISTS ix_notebook_instances_user_id ON public.notebook_instances USING btree (user_id);

CREATE INDEX IF NOT EXISTS ix_ssh_keys_fingerprint ON public.ssh_keys USING btree (fingerprint);

CREATE INDEX IF NOT EXISTS ix_ssh_keys_user_id ON public.ssh_keys USING btree (user_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_api_keys_secret_hash ON public.api_keys USING btree (secret_hash);

CREATE UNIQUE INDEX IF NOT EXISTS uq_deployments_provider_instance ON public.deployments USING btree (provider_id, provider_instance_id) WHERE (provider_instance_id IS NOT NULL);

CREATE UNIQUE INDEX IF NOT EXISTS uq_deployments_user_idempotency_key ON public.deployments USING btree (user_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);

-- ── Triggers ────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE TRIGGER admin_users_update_session_version BEFORE UPDATE ON public.admin_users FOR EACH ROW EXECUTE FUNCTION public.bump_admin_session_version();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.deployments FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.gpu_listings FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.gpu_providers FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.notebook_sessions FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.order_reviews FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.organizations FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.user_access_policies FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

CREATE OR REPLACE TRIGGER set_updated_at BEFORE UPDATE ON public.wallet_accounts FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- ── Row level security ──────────────────────────────────────────────────────────────────────────────────
ALTER TABLE public.admin_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.admin_users ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.deployments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.gpu_deployments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.gpu_inventory ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.gpu_listings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.gpu_maintenance_schedules ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.gpu_providers ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.inference_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.inferxe_notifications ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.notebook_instances ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.notebook_sessions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.notification_outbox ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.order_reviews ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.organization_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.organizations ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.saved_gpu_listings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.saved_llm_models ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.ssh_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.ssh_public_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.usage_records ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.user_access_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.wallet_accounts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.wallet_transactions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workspace_settings ENABLE ROW LEVEL SECURITY;

-- ── Policies ────────────────────────────────────────────────────────────────────────────────────────────
DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'admin_sessions' AND policyname = 'Service role access on admin_sessions') THEN
        CREATE POLICY "Service role access on admin_sessions" ON public.admin_sessions TO service_role USING (true) WITH CHECK (true);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'admin_users' AND policyname = 'Service role access on admin_users') THEN
        CREATE POLICY "Service role access on admin_users" ON public.admin_users TO service_role USING (true) WITH CHECK (true);
    END IF;
END $baseline$;

DO $baseline$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'profiles' AND policyname = 'Service role full access on profiles') THEN
        CREATE POLICY "Service role full access on profiles" ON public.profiles TO service_role USING (true) WITH CHECK (true);
    END IF;
END $baseline$;

-- ── Table privileges ────────────────────────────────────────────────────────────────────────────────────
GRANT ALL ON TABLE public.admin_sessions TO service_role;

GRANT ALL ON TABLE public.admin_users TO service_role;

GRANT ALL ON TABLE public.api_keys TO service_role;

GRANT ALL ON TABLE public.audit_logs TO service_role;

GRANT ALL ON TABLE public.deployments TO service_role;

GRANT ALL ON TABLE public.gpu_deployments TO service_role;

GRANT ALL ON TABLE public.gpu_inventory TO service_role;

GRANT ALL ON TABLE public.gpu_listings TO service_role;

GRANT ALL ON TABLE public.gpu_maintenance_schedules TO service_role;

GRANT ALL ON TABLE public.gpu_providers TO service_role;

GRANT ALL ON TABLE public.inference_requests TO service_role;

GRANT ALL ON TABLE public.inferxe_notifications TO service_role;

GRANT ALL ON TABLE public.notebook_instances TO service_role;

GRANT ALL ON TABLE public.notebook_sessions TO service_role;

GRANT ALL ON TABLE public.notification_outbox TO service_role;

GRANT ALL ON TABLE public.notifications TO service_role;

GRANT ALL ON TABLE public.order_reviews TO service_role;

GRANT ALL ON TABLE public.orders TO service_role;

GRANT ALL ON TABLE public.organization_members TO service_role;

GRANT ALL ON TABLE public.organizations TO service_role;

GRANT ALL ON TABLE public.profiles TO service_role;

GRANT ALL ON TABLE public.saved_gpu_listings TO service_role;

GRANT ALL ON TABLE public.saved_llm_models TO service_role;

GRANT ALL ON TABLE public.ssh_keys TO service_role;

GRANT ALL ON TABLE public.ssh_public_keys TO service_role;

GRANT ALL ON TABLE public.usage_records TO service_role;

GRANT ALL ON TABLE public.user_access_policies TO service_role;

GRANT ALL ON TABLE public.users TO service_role;

GRANT ALL ON TABLE public.wallet_accounts TO service_role;

GRANT ALL ON TABLE public.wallet_transactions TO service_role;

GRANT ALL ON TABLE public.wallets TO service_role;

GRANT ALL ON TABLE public.workspace_settings TO service_role;

-- ── Browser roles: production grants them nothing on these tables ────────────────────────────────────────
DO $baseline$
DECLARE t text;
BEGIN
    FOR t IN SELECT unnest(ARRAY['admin_sessions','admin_users','audit_logs','deployments','gpu_listings','gpu_providers','inferxe_notifications','notebook_sessions','order_reviews','orders','organization_members','organizations','profiles','saved_gpu_listings','saved_llm_models','ssh_public_keys','usage_records','user_access_policies','wallet_accounts','api_keys','gpu_deployments','gpu_inventory','gpu_maintenance_schedules','inference_requests','notebook_instances','notification_outbox','notifications','ssh_keys','users','wallet_transactions','wallets','workspace_settings']) LOOP
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC', t);
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN EXECUTE format('REVOKE ALL ON TABLE public.%I FROM anon', t); END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN EXECUTE format('REVOKE ALL ON TABLE public.%I FROM authenticated', t); END IF;
    END LOOP;
END $baseline$;

COMMIT;
