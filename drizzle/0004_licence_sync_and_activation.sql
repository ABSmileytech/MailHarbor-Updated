-- MailHarbor Migration 0004: Authoritative Licence Records, Event Idempotency,
-- Canonical Tenant Sync Metadata & 1-Licence-Per-Tenant Activation
-- Run after 0001_initial_schema.sql, 0002_mailbox_login_and_avatars.sql, and 0003_stage2_workspace_and_features.sql.
-- Safe and idempotent to re-run on Supabase PostgreSQL.

-- 1. Extend subscription_entitlements with authoritative licence & sync metadata
ALTER TABLE subscription_entitlements
  ADD COLUMN IF NOT EXISTS external_tenant_id TEXT,
  ADD COLUMN IF NOT EXISTS licence_id TEXT,
  ADD COLUMN IF NOT EXISTS licence_key TEXT,
  ADD COLUMN IF NOT EXISTS starts_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS renewed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revocation_reason TEXT,
  ADD COLUMN IF NOT EXISTS last_sync_status TEXT NOT NULL DEFAULT 'never',
  ADD COLUMN IF NOT EXISTS last_sync_error TEXT,
  ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_event_id TEXT,
  ADD COLUMN IF NOT EXISTS last_event_type TEXT,
  ADD COLUMN IF NOT EXISTS authoritative_source TEXT NOT NULL DEFAULT 'local_default';

CREATE UNIQUE INDEX IF NOT EXISTS subscription_entitlements_licence_key_uidx
  ON subscription_entitlements(licence_key)
  WHERE licence_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS subscription_entitlements_external_tenant_idx
  ON subscription_entitlements(external_tenant_id);

-- 2. Extend platform_integration_events with event-level idempotency columns
ALTER TABLE platform_integration_events
  ADD COLUMN IF NOT EXISTS event_id TEXT,
  ADD COLUMN IF NOT EXISTS event_type TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS platform_events_event_id_uidx
  ON platform_integration_events(event_id)
  WHERE event_id IS NOT NULL;

-- 3. Authoritative Mailcore licence records (1 licence activates at most 1 tenant)
CREATE TABLE IF NOT EXISTS tenant_licences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  licence_key TEXT NOT NULL,
  licence_id TEXT,
  tenant_id UUID REFERENCES tenants(id) ON DELETE SET NULL,
  external_tenant_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  plan_type TEXT NOT NULL DEFAULT 'free',
  max_users INTEGER NOT NULL DEFAULT 1,
  max_mailboxes INTEGER NOT NULL DEFAULT 4,
  max_primary_mailboxes INTEGER,
  max_connected_accounts INTEGER,
  max_attachment_size_mb INTEGER NOT NULL DEFAULT 15,
  features JSONB NOT NULL DEFAULT '[]'::jsonb,
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  renewed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  revocation_reason TEXT,
  source_version INTEGER NOT NULL DEFAULT 1,
  signature TEXT,
  last_event_id TEXT,
  last_event_type TEXT,
  last_sync_status TEXT NOT NULL DEFAULT 'synced',
  last_sync_error TEXT,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS tenant_licences_licence_key_uidx
  ON tenant_licences(licence_key);

CREATE UNIQUE INDEX IF NOT EXISTS tenant_licences_licence_id_uidx
  ON tenant_licences(licence_id)
  WHERE licence_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS tenant_licences_tenant_uidx
  ON tenant_licences(tenant_id)
  WHERE tenant_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS tenant_licences_external_tenant_idx
  ON tenant_licences(external_tenant_id);

CREATE INDEX IF NOT EXISTS tenant_licences_status_idx
  ON tenant_licences(status);
