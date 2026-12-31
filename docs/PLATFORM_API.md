# MailHarbor Administrative Integration API Contract (`v1`)

Base prefix: **`/api/v1/platform`**

This versioned service-to-service API allows the **separate Super Admin application** to provision tenants, synchronize signed subscription plans and entitlements, suspend/reactivate workspaces, and read usage reports without exposing customer mailbox passwords or email contents.

---

## 1. Authentication & Security Requirements

All endpoints except `GET /api/v1/platform/health` require an **asymmetric signed JWT** in the `Authorization` header:

```http
Authorization: Bearer <signed-jwt>
Idempotency-Key: <unique-uuid-for-mutating-requests>
```

### Supported Signing Algorithms
- `EdDSA` (Ed25519 — **recommended**)
- `RS256`
- `ES256`

Configure the client app with the Super Admin's public key PEM in `PLATFORM_ADMIN_PUBLIC_KEY_PEM`. The client never stores the private key.

### Required JWT Claims
| Claim | Description |
| :--- | :--- |
| `iss` | Must match `PLATFORM_ADMIN_ISSUER` (default: `mailharbor-super-admin`) |
| `aud` | Must match `PLATFORM_ADMIN_AUDIENCE` (default: `mailharbor-client-api`) |
| `iat` | Issued-at epoch seconds; validated within `±PLATFORM_CLOCK_SKEW_SECONDS` (default 300s) |
| `exp` | Expiration epoch seconds |
| `jti` | Globally unique request token ID (single-use replay protection) |
| `scope` | Space-delimited scopes (or `scopes` string array) |

### Scopes
- `platform:tenants:read` — read tenant metadata
- `platform:tenants:write` — provision tenants and update tenant status
- `platform:subscriptions:write` — synchronize signed subscription plans and entitlements
- `platform:usage:read` — read mailbox and user counts
- `platform:*` — full administrative integration access

### Replay & Idempotency Protection
- Reusing a `jti` returns `409 Conflict` (`REPLAY_DETECTED`).
- All `POST`, `PUT`, `PATCH`, and `DELETE` calls require an `Idempotency-Key` header. Retrying with the same key returns the cached response with header `X-Idempotent-Replay: true`.

---

## 2. Outage & Grace Period Policy

- Verified entitlements are cached in PostgreSQL (`subscription_entitlements`).
- If the Super Admin service becomes temporarily unavailable, customers **are not** automatically suspended.
- Expired entitlements remain usable until `gracePeriodEndsAt` (default: 7 days beyond expiry or last verification).

---

## 3. Endpoints

### 3.1 `GET /api/v1/platform/health`
Unauthenticated minimal liveness check.

**Response `200 OK`**
```json
{
  "service": "mailharbor-client-api",
  "apiVersion": "v1",
  "status": "ok",
  "databaseMode": "postgresql",
  "timestamp": "2026-12-31T09:00:00.000Z"
}
```

### 3.2 `POST /api/v1/platform/tenants`
Required scope: `platform:tenants:write`  
Required header: `Idempotency-Key`

**Request Body**
```json
{
  "externalTenantId": "org_01JABC",
  "name": "Acme Logistics Ltd",
  "accountType": "business",
  "plan": {
    "planType": "free",
    "maxUsers": 1,
    "maxMailboxes": 4,
    "maxAttachmentSizeMb": 15,
    "expiresAt": null
  }
}
```

**Response `201 Created`**
```json
{
  "tenant": {
    "id": "uuid",
    "externalTenantId": "org_01JABC",
    "name": "Acme Logistics Ltd",
    "slug": "acme-logistics-ltd-ab12c",
    "accountType": "business",
    "status": "active",
    "createdAt": "2026-12-31T09:00:00.000Z"
  },
  "entitlement": {
    "planType": "free",
    "maxUsers": 1,
    "maxMailboxes": 4,
    "maxAttachmentSizeMb": 15,
    "licenseStatus": "active",
    "effectiveStatus": "active",
    "sourceVersion": 1,
    "verifiedAt": "2026-12-31T09:00:00.000Z",
    "expiresAt": null,
    "gracePeriodEndsAt": "2027-01-07T09:00:00.000Z"
  },
  "usage": {
    "usersCount": 0,
    "maxUsers": 1,
    "mailboxesCount": 0,
    "primaryMailboxesCount": 0,
    "additionalMailboxesCount": 0,
    "maxMailboxes": 4,
    "remainingMailboxes": 4,
    "draftsCount": 0
  }
}
```

### 3.3 `GET /api/v1/platform/tenants/{tenantId}`
Required scope: `platform:tenants:read`

Returns tenant metadata, cached entitlement, and usage summary. **Never returns mailbox passwords, encrypted credentials, or email message bodies.**

### 3.4 `PATCH /api/v1/platform/tenants/{tenantId}/status`
Required scope: `platform:tenants:write`  
Required header: `Idempotency-Key`

**Request Body**
```json
{
  "status": "suspended",
  "reason": "Account suspended by billing administration."
}
```
Valid `status` values: `active`, `suspended`, `grace_period`, `deactivated`.  
Setting `suspended` or `deactivated` immediately revokes all active sessions for the tenant.

### 3.5 `PUT /api/v1/platform/tenants/{tenantId}/subscription`
Required scope: `platform:subscriptions:write`  
Required header: `Idempotency-Key`

**Request Body**
```json
{
  "planType": "business_pro",
  "maxUsers": 10,
  "maxMailboxes": 40,
  "maxAttachmentSizeMb": 25,
  "features": ["imap_smtp", "folders", "compose", "reply_forward", "attachments", "search", "multi_mailbox"],
  "licenseStatus": "active",
  "sourceVersion": 2,
  "expiresAt": "2027-12-31T23:59:59.000Z",
  "gracePeriodEndsAt": "2028-01-07T23:59:59.000Z"
}
```
Stale updates (`sourceVersion < currentVersion`) are rejected with `409 Conflict` (`STALE_VERSION`).

### 3.6 `GET /api/v1/platform/tenants/{tenantId}/usage`
Required scope: `platform:usage:read`

**Response `200 OK`**
```json
{
  "tenantId": "uuid",
  "tenantStatus": "active",
  "planType": "free",
  "licenseEffectiveStatus": "active",
  "usage": {
    "usersCount": 1,
    "maxUsers": 1,
    "mailboxesCount": 3,
    "primaryMailboxesCount": 1,
    "additionalMailboxesCount": 2,
    "maxMailboxes": 4,
    "remainingMailboxes": 1,
    "draftsCount": 1
  },
  "measuredAt": "2026-12-31T09:05:00.000Z"
}
```

---

## 4. Standard Error Responses

| HTTP | Code | Meaning |
| :--- | :--- | :--- |
| `400` | `MISSING_IDEMPOTENCY_KEY` | Required `Idempotency-Key` header omitted on mutating request |
| `400` | `VALIDATION_ERROR` | Payload failed schema validation |
| `401` | `INVALID_PLATFORM_SIGNATURE` | Signature verification failed, wrong issuer/audience, or expired JWT |
| `401` | `TIMESTAMP_OUT_OF_WINDOW` | `iat` exceeds clock skew window |
| `403` | `INSUFFICIENT_SCOPE` | JWT lacks required permission scope |
| `404` | `NOT_FOUND` | Tenant not found |
| `409` | `REPLAY_DETECTED` | Duplicate `jti` token replay rejected |
| `409` | `STALE_VERSION` | Older `sourceVersion` entitlement update ignored |
| `503` | `PLATFORM_AUTH_NOT_CONFIGURED` | `PLATFORM_ADMIN_PUBLIC_KEY_PEM` not configured on client |

---

## 5. Stage 2 Entitlement Features & Plan Catalog Defaults

When creating a tenant or calling `PUT /api/v1/platform/tenants/{tenantId}/subscription`, if `features` is omitted from the request payload, MailHarbor automatically populates features from the matching `PLAN_CATALOG` tier below.

### Plan Catalog Defaults
| `planType` | Monthly Price | Default `maxUsers` | Default `maxMailboxes` | Included Stage 2 Capabilities |
| :--- | :--- | :--- | :--- | :--- |
| `free` | ₦0 | `1` | `4` *(env: `DEFAULT_FREE_MAX_MAILBOXES`)* | Profile management, single signature, contacts management, advanced preferences & dark mode |
| `starter` | ₦2,500 / mo | `1` | `5` | Free + multiple signatures, CSV contact import, two-factor authentication (TOTP) |
| `professional` | ₦5,000 / mo | `3` | `10` | Starter + business workspace, multiple users, mailbox assignment & permissions, advanced audit logs |
| `business` | ₦15,000 / mo | `10` | `25` | Professional + multiple workspaces, priority support, custom branding |
| `enterprise` | Custom | Custom (`null`) | Custom (`null`) | Business + dedicated deployment options |

### Recognized Feature Identifiers (`EntitlementFeature`)
- **Core / Free**: `imap_smtp`, `folders`, `compose`, `reply_forward`, `attachments`, `search`, `multi_mailbox`, `profile_management`, `custom_signatures`, `contacts_management`, `advanced_preferences`
- **Starter+**: `contact_import`, `multiple_signatures`, `two_factor_authentication`
- **Professional+**: `business_workspace`, `multiple_users`, `mailbox_assignment`, `advanced_audit_logs`
- **Business+**: `multiple_workspaces`, `priority_support`, `custom_branding`
- **Enterprise**: `dedicated_deployment`

### Downgrade & Data Preservation Policy
- Downgrading a workspace's plan **never deletes** existing signatures, contacts, or 2FA settings.
- Users who already enabled TOTP 2FA can continue verifying at login and disabling 2FA (with password + code step-up verification) even after a downgrade.
- Adding new resources above the downgraded tier's entitlement (e.g., creating additional signatures beyond 1, importing CSV contacts, or inviting new team members) is blocked with `403` (`FEATURE_NOT_ENTITLED` or `USER_LIMIT_REACHED`).

