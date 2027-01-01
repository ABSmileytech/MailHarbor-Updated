# MailHarbor Deployment Guide (Vercel Frontend + Google Cloud Run Backend + Supabase)

This architecture keeps your **IMAP/SMTP connections fast and reliable** on Google Cloud Run while serving the **React SPA globally** on Vercel, backed by **Supabase PostgreSQL**.

```
Browser  ──►  Vercel (React/Vite SPA)
                  │  VITE_API_BASE_URL (HTTPS + Bearer + strict CORS)
                  ▼
            Google Cloud Run (Express + ImapFlow + Nodemailer)
                  │
                  ├──► Supabase PostgreSQL (DATABASE_URL)
                  ├──► External Mail Servers (IMAP 993 / SMTP 465 or 587)
                  ▲
Separate Super Admin Portal ──► /api/v1/platform/* (Ed25519 Signed JWT)
```

---

## 1. Supabase PostgreSQL Setup

1. Open **Supabase Dashboard** → **Project Settings** → **Database** → **Connection string**.
2. Select the **Session Pooler** URI (port `5432`, IPv4-compatible for Cloud Run):
   ```
   postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres
   ```
3. Open Supabase **SQL Editor** and run migrations in order:
   - `drizzle/0001_initial_schema.sql`
   - `drizzle/0002_mailbox_login_and_avatars.sql`
   - `drizzle/0003_stage2_workspace_and_features.sql`
   - `drizzle/0004_licence_sync_and_activation.sql`
   *(Or run `npm run db:push` locally with `DATABASE_URL` set.)*
4. Confirm all Stage 1, Stage 2, and licence-sync tables were created (25 tables total, including `profile_images`, `user_profiles`, `email_signatures`, `user_preferences`, `notification_preferences`, `contact_groups`, `contacts`, `two_factor_auth`, `recovery_codes`, `workspace_invitations`, `mailbox_assignments`, and `tenant_licences`).

---

## 2. Generate Required Secrets

Run these locally:

```bash
# 1. AES-256-GCM mailbox credential encryption key (back this up!)
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"

# 2. Server session secret
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 3. Ed25519 key pair for the separate Super Admin portal
node -e "const {generateKeyPairSync}=require('crypto');const k=generateKeyPairSync('ed25519',{publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}});console.log('--- PUBLIC (Cloud Run) ---\n'+k.publicKey);console.log('--- PRIVATE (Super Admin ONLY) ---\n'+k.privateKey);"
```

---

## 3. Deploy Backend to Google Cloud Run

The repository includes a production `Dockerfile` and `.dockerignore` configured with `API_ONLY=true` and port `8080`.

```bash
gcloud run deploy mailharbor-api \
  --source . \
  --region europe-west1 \
  --allow-unauthenticated \
  --port 8080 \
  --timeout 120 \
  --set-env-vars "NODE_ENV=production,API_ONLY=true,ALLOW_PRIVATE_MAIL_HOSTS=false,PLATFORM_ADMIN_ISSUER=mailharbor-super-admin,PLATFORM_ADMIN_AUDIENCE=mailharbor-client-api,DEFAULT_FREE_MAX_USERS=1,DEFAULT_FREE_MAX_MAILBOXES=4,MAX_ATTACHMENT_SIZE_MB=15,MAX_TOTAL_ATTACHMENTS_MB=25"
```

Then set sensitive secrets (recommended via **Google Secret Manager** or Cloud Run **Variables & Secrets** tab):
- `DATABASE_URL` — Supabase Session Pooler URI
- `CREDENTIAL_ENCRYPTION_KEY` — Base64 32-byte key from Step 2
- `SESSION_SECRET` — Hex string from Step 2
- `PLATFORM_ADMIN_PUBLIC_KEY_PEM` — Ed25519 **public** key from Step 2
- `ALLOWED_ORIGINS` — Your Vercel frontend origin(s), e.g. `https://mailharbor.vercel.app` (no trailing slash)
- `APP_URL` — Your Vercel frontend URL
- **Outbound email for signup 6-digit confirmation codes** (choose one):
  - **Resend (recommended):** `RESEND_API_KEY` and `EMAIL_FROM` (e.g. `MailHarbor <no-reply@yourdomain.com>`)
  - **SMTP:** `SMTP_HOST`, `SMTP_PORT` (`587` or `465`), `SMTP_SECURE` (`false` for 587 / `true` for 465), `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`
- **Optional internal profile picture storage (Cloudinary)**:
  - `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`
  - If omitted, resized 256×256 WebP profile pictures (EXIF stripped) are stored safely in PostgreSQL (`profile_images`) and served exclusively via authenticated, tenant-scoped endpoints. Profile pictures are strictly internal and never attached to outgoing emails.

Copy the deployed Cloud Run URL (e.g. `https://mailharbor-api-xxxx-ew.a.run.app`).

Test health:
```bash
curl https://mailharbor-api-xxxx-ew.a.run.app/api/health
curl https://mailharbor-api-xxxx-ew.a.run.app/api/v1/platform/health
```
Confirm `"databaseMode": "postgresql"`.

---

## 4. Deploy Frontend to Vercel

1. Import this repository in **Vercel**. It will auto-detect `vercel.json` (`buildCommand: npm run build`, `outputDirectory: dist`).
2. Add **one** environment variable in Vercel (**Settings → Environment Variables**):
   - `VITE_API_BASE_URL` = `https://mailharbor-api-xxxx-ew.a.run.app` *(no trailing slash and no `/api` suffix)*
3. **Redeploy** the Vercel project so Vite bakes `VITE_API_BASE_URL` into the built bundle (if skipped, login/sign-up calls hit Vercel and return `404`).
4. Confirm your live Vercel URL (e.g. `https://mailharbor.vercel.app`) is listed in Cloud Run's `ALLOWED_ORIGINS`.

> Do **not** add `DATABASE_URL`, `CREDENTIAL_ENCRYPTION_KEY`, `SESSION_SECRET`, `RESEND_API_KEY`, or `PLATFORM_ADMIN_PUBLIC_KEY_PEM` to Vercel. Only `VITE_API_BASE_URL` belongs on the frontend.

---

## 5. Connect the Separate Super Admin Portal

In your separate Super Admin application's backend:
- `CLIENT_API_BASE_URL` = `https://mailharbor-api-xxxx-ew.a.run.app/api/v1/platform`
- Store the Ed25519 **private** key from Step 2 as a server-side secret.
- Sign `EdDSA` JWTs with `iss: "mailharbor-super-admin"`, `aud: "mailharbor-client-api"`, unique `jti`, `iat`, `exp`, and required `scope`.
- Include `Idempotency-Key` header on all `POST`, `PUT`, `PATCH`, and `DELETE` calls.

See `docs/PLATFORM_API.md` for full endpoint contracts.

---

## Option B: All-in-One Testing on Vercel + Supabase (No Cloud Run Required)

The repository includes `api/index.ts` and `vercel.json` rewrites routing `/api/*` directly to the Express app as a Vercel Node.js serverless function.

1. **Leave `VITE_API_BASE_URL` empty (or delete it)** in Vercel so requests stay same-origin (`/api/*`).
2. Add these server-side environment variables in **Vercel → Settings → Environment Variables**:
   - `NODE_ENV` = `production`
   - `DATABASE_URL` = Supabase **Session Pooler** URI (or **Transaction Pooler** port `6543`)
   - `CREDENTIAL_ENCRYPTION_KEY` = Base64 32-byte key from Step 2
   - `SESSION_SECRET` = Hex string from Step 2
   - `APP_URL` = `https://mailharbor.vercel.app`
   - `ALLOWED_ORIGINS` = `https://mailharbor.vercel.app`
   - `ALLOW_PRIVATE_MAIL_HOSTS` = `false`
   - `PLATFORM_ADMIN_PUBLIC_KEY_PEM` = Ed25519 **public** key (if using the Super Admin portal)
   - `RESEND_API_KEY` + `EMAIL_FROM` (recommended for 6-digit signup confirmation codes)
3. **Redeploy** Vercel and visit `https://mailharbor.vercel.app/api/health`. Confirm:
   - `"runtime": "vercel-serverless"`
   - `"databaseMode": "postgresql"`

> **Vercel Serverless limits:** Incoming request payloads are capped at **4.5 MB** (attachment limit automatically defaults to **4 MB** on Vercel), and IMAP connections are not pooled across cold serverless instances. For production webmail speed and 15–25 MB attachments, switch back to Cloud Run by setting `VITE_API_BASE_URL` to your Cloud Run URL.
