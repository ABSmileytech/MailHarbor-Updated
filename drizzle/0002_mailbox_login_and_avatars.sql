-- MailHarbor Migration 0002: Mailbox Direct Login Credentials, Session Scoping & Sender Avatars
-- Run after 0001_initial_schema.sql in Supabase SQL Editor or via Drizzle Kit.

ALTER TABLE email_accounts
  ADD COLUMN IF NOT EXISTS webmail_login_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS webmail_password_hash TEXT,
  ADD COLUMN IF NOT EXISTS avatar_data_url TEXT,
  ADD COLUMN IF NOT EXISTS avatar_mime_type TEXT,
  ADD COLUMN IF NOT EXISTS include_avatar_signature BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE user_sessions
  ADD COLUMN IF NOT EXISTS session_scope TEXT NOT NULL DEFAULT 'user',
  ADD COLUMN IF NOT EXISTS scoped_email_account_id UUID REFERENCES email_accounts(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS email_accounts_email_idx ON email_accounts (email_address);
CREATE INDEX IF NOT EXISTS user_sessions_scoped_mailbox_idx ON user_sessions (scoped_email_account_id)
  WHERE scoped_email_account_id IS NOT NULL;
