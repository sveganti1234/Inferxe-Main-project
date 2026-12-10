-- ==============================================================================
-- Inferxe Priority 4: Database-Backed Permission Management & Enforcement
-- Migration File: database/migrations/005_admin_permissions.sql
--
-- Purpose:
--   1. Create `public.admin_permissions` table to store canonical platform permission definitions.
--   2. Create `public.admin_role_permissions` join table linking roles to permissions.
--   3. Seed canonical permissions across 10 core Inferxe modules:
--        - Dashboard overview
--        - User management
--        - Admin account management
--        - Role management
--        - Permission management
--        - Audit logs
--        - Activity monitoring
--        - API Keys
--        - SSH Keys
--        - Notebook Management
--        (plus GPU Infrastructure and FinOps & Billing telemetry views)
--   4. Assign ALL permissions to `superadmin`.
--   5. Assign ONLY operational console permissions to `admin` (no governance permissions).
--   6. Enforce Row Level Security (RLS) and REVOKE all access from anon / authenticated;
--      strictly restrict access to backend `service_role`.
--
-- Safety:
--   - Fully idempotent (safe to run multiple times without data duplication or disruption).
--   - Does NOT modify existing admin_users, admin_sessions, profiles, or customers.
--   - Preserves Argon2id password hashes, session versioning, and single-superadmin index.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Create `public.admin_permissions` table
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_permissions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    category TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now())
);

-- Index on category for quick filtering
CREATE INDEX IF NOT EXISTS idx_admin_permissions_category
    ON public.admin_permissions (category);

-- ------------------------------------------------------------------------------
-- 2. Create `public.admin_role_permissions` table
--    Enforces platform role integrity: strictly 'superadmin' and 'admin'
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.admin_role_permissions (
    role TEXT NOT NULL CHECK (role IN ('superadmin', 'admin')),
    permission_id TEXT NOT NULL REFERENCES public.admin_permissions(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT timezone('utc'::text, now()),
    PRIMARY KEY (role, permission_id)
);

CREATE INDEX IF NOT EXISTS idx_admin_role_permissions_role
    ON public.admin_role_permissions (role);

CREATE INDEX IF NOT EXISTS idx_admin_role_permissions_permission
    ON public.admin_role_permissions (permission_id);

-- ------------------------------------------------------------------------------
-- 3. Row Level Security & Grant Permissions
--    Default Deny for anon/authenticated; backend service_role only
-- ------------------------------------------------------------------------------
REVOKE ALL ON TABLE public.admin_permissions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.admin_permissions TO service_role;

ALTER TABLE public.admin_permissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role access on admin_permissions" ON public.admin_permissions;
CREATE POLICY "Service role access on admin_permissions"
    ON public.admin_permissions
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

REVOKE ALL ON TABLE public.admin_role_permissions FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.admin_role_permissions TO service_role;

ALTER TABLE public.admin_role_permissions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role access on admin_role_permissions" ON public.admin_role_permissions;
CREATE POLICY "Service role access on admin_role_permissions"
    ON public.admin_role_permissions
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- ------------------------------------------------------------------------------
-- 4. Seed Canonical Permissions (21 Canonical Permissions across 10 Core Modules)
-- ------------------------------------------------------------------------------
INSERT INTO public.admin_permissions (id, name, description, category)
VALUES
    -- 1. Dashboard Overview
    ('dashboard:view', 'View Dashboard Overview', 'Access platform overview dashboards, system health summaries, and operational analytics.', 'Dashboard'),

    -- 2. User Management (Customer & Workspaces)
    ('users:view', 'View User Directory', 'Browse enterprise tenant directory, customer accounts, access policies, and workspace metadata.', 'User Management'),
    ('users:manage', 'Manage User Accounts & Policies', 'Invite, provision, suspend, reactivate customer accounts, and configure spending or model access policies.', 'User Management'),

    -- 3. Admin Account Management (Super Admin only)
    ('admin:accounts:view', 'View Platform Administrators', 'Inspect @inferxe.com administrator roster, active statuses, session versions, and account metadata.', 'Admin Management'),
    ('admin:accounts:manage', 'Manage Administrator Accounts', 'Provision, rotate credentials, activate, suspend, or delete platform administrator accounts.', 'Admin Management'),

    -- 4. Role Management (Super Admin only)
    ('admin:roles:view', 'View RBAC Role Directory', 'Inspect platform roles (superadmin, admin) and their assigned permission mappings.', 'Role Management'),
    ('admin:roles:manage', 'Manage Platform Roles', 'Govern platform role definitions, immutability rules, and role constraints.', 'Role Management'),

    -- 5. Permission Management (Super Admin only)
    ('admin:permissions:view', 'View Platform Permissions', 'Inspect granular platform permissions matrix, role assignments, and impact analysis.', 'Permission Management'),
    ('admin:permissions:manage', 'Govern Platform Permissions', 'Manage canonical platform permission definitions and authorization bindings.', 'Permission Management'),

    -- 6. Audit Logs (Super Admin only)
    ('audit:logs:view', 'Access Security Audit Logs', 'Read-only access to immutable security audit trails, credential rotation events, and administrative actions.', 'Audit & Security'),

    -- 7. Activity Monitoring (Super Admin only)
    ('activity:monitoring:view', 'View Activity & Sessions', 'Inspect administrator authentication history, active database sessions, and real-time security events.', 'Audit & Security'),

    -- 8. API Keys
    ('api:keys:view', 'Inspect Platform API Keys', 'View active API tokens, developer gateway usage metrics, rate limit tiers, and token lifetimes.', 'API & Networking'),
    ('api:keys:manage', 'Revoke API Credentials', 'Immediately revoke compromised or leaked API keys across developer workspaces.', 'API & Networking'),

    -- 9. SSH Keys
    ('ssh:keys:view', 'Inspect SSH Public Keys', 'View registered SSH public keys, fingerprints, and cluster bastion access bindings.', 'Security & Access'),
    ('ssh:keys:manage', 'Manage & Revoke SSH Keys', 'Revoke expired or compromised SSH public keys from cluster access gates.', 'Security & Access'),

    -- 10. Notebook Management
    ('notebooks:view', 'Inspect Notebook Sessions', 'View active Jupyter notebook instances, GPU pod allocations, and session runtimes.', 'Workloads & Compute'),
    ('notebooks:manage', 'Manage Notebook Allocations', 'Terminate, restart, or reconfigure notebook compute allocations and storage mounts.', 'Workloads & Compute'),

    -- Supporting GPU Infrastructure & FinOps telemetry
    ('infra:nodes:view', 'View GPU Fleet & Topology', 'Inspect sovereign GPU clusters, node health states, NVLink connectivity, and fabric health.', 'GPU Infrastructure'),
    ('infra:workloads:view', 'Inspect Model Workloads', 'View active LLM training pods, batch inference queues, and compute allocations.', 'GPU Infrastructure'),
    ('infra:telemetry:view', 'Real-Time Hardware Telemetry', 'Access low-level thermal curves, power draw, RoCE packet loss, and sensor telemetry.', 'GPU Infrastructure'),
    ('billing:invoices:view', 'View Billing & Settlements', 'Inspect customer billing statements, consumption logs, and financial settlement ledgers.', 'FinOps & Billing')
ON CONFLICT (id) DO UPDATE SET
    name = EXCLUDED.name,
    description = EXCLUDED.description,
    category = EXCLUDED.category;

-- ------------------------------------------------------------------------------
-- 5. Assign Permissions to Roles
--    - superadmin: All 21 permissions (Full Platform Governance)
--    - admin: 10 operational permissions ONLY (Operational Console Access)
-- ------------------------------------------------------------------------------

-- Assign ALL permissions to superadmin
INSERT INTO public.admin_role_permissions (role, permission_id)
SELECT 'superadmin', id
FROM public.admin_permissions
ON CONFLICT (role, permission_id) DO NOTHING;

-- Assign ONLY operational permissions to standard admin
INSERT INTO public.admin_role_permissions (role, permission_id)
VALUES
    ('admin', 'dashboard:view'),
    ('admin', 'users:view'),
    ('admin', 'users:manage'),
    ('admin', 'api:keys:view'),
    ('admin', 'ssh:keys:view'),
    ('admin', 'notebooks:view'),
    ('admin', 'infra:nodes:view'),
    ('admin', 'infra:workloads:view'),
    ('admin', 'infra:telemetry:view'),
    ('admin', 'billing:invoices:view')
ON CONFLICT (role, permission_id) DO NOTHING;

COMMIT;

-- ------------------------------------------------------------------------------
-- Verification Query (Run manually in Supabase SQL editor):
--   SELECT r.role, count(rp.permission_id) as total_permissions
--   FROM (VALUES ('superadmin'), ('admin')) as r(role)
--   LEFT JOIN public.admin_role_permissions rp ON r.role = rp.role
--   GROUP BY r.role;
-- Expected output:
--   superadmin: 21 permissions
--   admin:      10 permissions
-- ------------------------------------------------------------------------------
