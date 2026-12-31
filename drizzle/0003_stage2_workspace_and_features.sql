-- MailHarbor Migration 0003: Stage 2 User Profiles, Preferences, Signatures,
-- Contacts, Notification Preferences, 2FA/TOTP, Workspace Invitations, Roles & Mailbox Assignments
-- Run after 0001_initial_schema.sql and 0002_mailbox_login_and_avatars.sql.

-- Expand workspace roles enum with Workspace Administrator ('admin')
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_enum e
    JOIN pg_type t ON e.enumtypid = t.oid
    WHERE t.typname = 'tenant_role' AND e.enumlabel = 'admin'
  ) THEN
    ALTER TYPE tenant_role ADD VALUE 'admin';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'theme_preference') THEN
    CREATE TYPE theme_preference AS ENUM ('light', 'dark', 'system');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'invitation_status') THEN
    CREATE TYPE invitation_status AS ENUM ('pending', 'accepted', 'revoked', 'expired');
  END IF;
END $$;

-- 1. Profile image references (internal application profile pictures only)
CREATE TABLE IF NOT EXISTS profile_images (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  storage_provider TEXT NOT NULL DEFAULT 'database',
  storage_key TEXT NOT NULL,
  image_url TEXT,
  image_data_url TEXT,
  mime_type TEXT NOT NULL DEFAULT 'image/webp',
  width INTEGER NOT NULL DEFAULT 256,
  height INTEGER NOT NULL DEFAULT 256,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS profile_images_tenant_idx ON profile_images(tenant_id);
CREATE INDEX IF NOT EXISTS profile_images_user_idx ON profile_images(user_id);

-- 2. User profiles
CREATE TABLE IF NOT EXISTS user_profiles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  phone_number TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  preferred_language TEXT NOT NULL DEFAULT 'en',
  profile_image_id UUID REFERENCES profile_images(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_profiles_user_uidx ON user_profiles(user_id);
CREATE INDEX IF NOT EXISTS user_profiles_tenant_idx ON user_profiles(tenant_id);

-- 3. Email signatures
CREATE TABLE IF NOT EXISTS email_signatures (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email_account_id UUID REFERENCES email_accounts(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_default_reply BOOLEAN NOT NULL DEFAULT FALSE,
  is_default_forward BOOLEAN NOT NULL DEFAULT FALSE,
  html_content TEXT NOT NULL DEFAULT '',
  text_content TEXT NOT NULL DEFAULT '',
  full_name TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  phone_number TEXT NOT NULL DEFAULT '',
  website TEXT NOT NULL DEFAULT '',
  social_links JSONB NOT NULL DEFAULT '[]'::jsonb,
  logo_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS email_signatures_tenant_user_idx ON email_signatures(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS email_signatures_account_idx ON email_signatures(email_account_id);

-- 4. User preferences
CREATE TABLE IF NOT EXISTS user_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  theme theme_preference NOT NULL DEFAULT 'system',
  preferred_language TEXT NOT NULL DEFAULT 'en',
  timezone TEXT NOT NULL DEFAULT 'UTC',
  date_format TEXT NOT NULL DEFAULT 'MMM D, YYYY',
  time_format TEXT NOT NULL DEFAULT '12h',
  default_mailbox_id UUID REFERENCES email_accounts(id) ON DELETE SET NULL,
  default_signature_id UUID REFERENCES email_signatures(id) ON DELETE SET NULL,
  reply_signature_id UUID REFERENCES email_signatures(id) ON DELETE SET NULL,
  forward_signature_id UUID REFERENCES email_signatures(id) ON DELETE SET NULL,
  auto_insert_signature_new BOOLEAN NOT NULL DEFAULT TRUE,
  auto_insert_signature_reply BOOLEAN NOT NULL DEFAULT TRUE,
  auto_insert_signature_forward BOOLEAN NOT NULL DEFAULT FALSE,
  reading_pane_layout TEXT NOT NULL DEFAULT 'split',
  messages_per_page INTEGER NOT NULL DEFAULT 25,
  compact_mode BOOLEAN NOT NULL DEFAULT FALSE,
  show_snippets BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_preferences_user_uidx ON user_preferences(user_id);
CREATE INDEX IF NOT EXISTS user_preferences_tenant_idx ON user_preferences(tenant_id);

-- 5. Notification preferences
CREATE TABLE IF NOT EXISTS notification_preferences (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mailbox_connected BOOLEAN NOT NULL DEFAULT TRUE,
  mailbox_failed BOOLEAN NOT NULL DEFAULT TRUE,
  security_alerts BOOLEAN NOT NULL DEFAULT TRUE,
  profile_updates BOOLEAN NOT NULL DEFAULT TRUE,
  account_changes BOOLEAN NOT NULL DEFAULT TRUE,
  subscription_changes BOOLEAN NOT NULL DEFAULT TRUE,
  admin_announcements BOOLEAN NOT NULL DEFAULT TRUE,
  include_sensitive_preview BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_preferences_user_uidx ON notification_preferences(user_id);
CREATE INDEX IF NOT EXISTS notification_preferences_tenant_idx ON notification_preferences(tenant_id);

-- 6. Contact groups
CREATE TABLE IF NOT EXISTS contact_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS contact_groups_tenant_user_name_uidx ON contact_groups(tenant_id, user_id, name);
CREATE INDEX IF NOT EXISTS contact_groups_tenant_user_idx ON contact_groups(tenant_id, user_id);

-- 7. Contacts
CREATE TABLE IF NOT EXISTS contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id UUID REFERENCES contact_groups(id) ON DELETE SET NULL,
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  email_address TEXT NOT NULL,
  phone_number TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS contacts_tenant_user_email_uidx ON contacts(tenant_id, user_id, email_address);
CREATE INDEX IF NOT EXISTS contacts_tenant_user_idx ON contacts(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS contacts_favorite_idx ON contacts(tenant_id, user_id, is_favorite);
CREATE INDEX IF NOT EXISTS contacts_group_idx ON contacts(group_id);

-- 8. Two-factor authentication (TOTP secrets encrypted with AES-256-GCM)
CREATE TABLE IF NOT EXISTS two_factor_auth (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  secret_ciphertext TEXT NOT NULL,
  secret_iv TEXT NOT NULL,
  secret_auth_tag TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  verified_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS two_factor_auth_user_uidx ON two_factor_auth(user_id);
CREATE INDEX IF NOT EXISTS two_factor_auth_tenant_idx ON two_factor_auth(tenant_id);

-- 9. Backup recovery codes (SHA-256 hashed only — plaintext never persisted)
CREATE TABLE IF NOT EXISTS recovery_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS recovery_codes_user_hash_uidx ON recovery_codes(user_id, code_hash);
CREATE INDEX IF NOT EXISTS recovery_codes_tenant_user_idx ON recovery_codes(tenant_id, user_id);

-- 10. Workspace invitations
CREATE TABLE IF NOT EXISTS workspace_invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  invited_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role tenant_role NOT NULL DEFAULT 'member',
  token_hash TEXT NOT NULL,
  assigned_mailboxes JSONB NOT NULL DEFAULT '[]'::jsonb,
  status invitation_status NOT NULL DEFAULT 'pending',
  expires_at TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_invitations_token_uidx ON workspace_invitations(token_hash);
CREATE INDEX IF NOT EXISTS workspace_invitations_tenant_status_idx ON workspace_invitations(tenant_id, status);
CREATE INDEX IF NOT EXISTS workspace_invitations_tenant_email_idx ON workspace_invitations(tenant_id, email);

-- 11. Mailbox assignments with granular permissions
CREATE TABLE IF NOT EXISTS mailbox_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email_account_id UUID NOT NULL REFERENCES email_accounts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  assigned_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  can_view BOOLEAN NOT NULL DEFAULT TRUE,
  can_read BOOLEAN NOT NULL DEFAULT TRUE,
  can_send BOOLEAN NOT NULL DEFAULT FALSE,
  can_manage_folders BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS mailbox_assignments_tenant_acc_user_uidx
  ON mailbox_assignments(tenant_id, email_account_id, user_id);
CREATE INDEX IF NOT EXISTS mailbox_assignments_tenant_user_idx ON mailbox_assignments(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS mailbox_assignments_account_idx ON mailbox_assignments(email_account_id);
