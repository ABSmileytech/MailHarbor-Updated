# MailHarbor Vercel and independent Supabase configuration

MailHarbor is deployed as its own Vercel project and uses only its own Supabase PostgreSQL project. Its `DATABASE_URL` must never be the Mailcore Control connection string. MailHarbor does not query the Super Admin database. Platform administration and subscription updates are received through authenticated HTTPS endpoints under `/api/v1/platform`.

Customer authentication remains local to MailHarbor. Administrator authentication remains local to Mailcore Control. Do not share session cookies, user tokens, service-role keys or database credentials.

Set the Vercel Root Directory to this repository, Build Command to `npm run build`, and Output Directory to `dist`. Configure `DATABASE_URL`, `SESSION_SECRET`, `CREDENTIAL_ENCRYPTION_KEY`, `PLATFORM_ADMIN_PUBLIC_KEY_PEM`, `PLATFORM_ADMIN_ISSUER`, `PLATFORM_ADMIN_AUDIENCE` and `ALLOWED_ORIGINS` as server environment variables. Never use the `VITE_` prefix for secrets.

Use a stable 32-byte credential encryption key. Losing or changing it without a key-rotation process can prevent decryption of existing mailbox credentials. Configure the matching Mailcore Control public key and exact issuer/audience values.

Vercel functions do not provide a permanent process for IMAP IDLE or always-on mailbox polling. Use a separate worker runtime for continuous synchronisation if that feature is required.

The current registration route creates MailHarbor tenant/customer records locally but does not yet enqueue and deliver a durable provisioning event to Mailcore Control. This integration gap must be closed with an outbox and retry/reconciliation worker before production provisioning is considered complete.
