import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../src/server/app.ts";
import { resetStoreForTests, store } from "../src/server/db/store.ts";
import { clearPlatformKeyCache } from "../src/server/security/platformAuth.ts";
import { hashToken } from "../src/server/security/crypto.ts";
import { assertFeatureEntitled, getTenantEntitlementAndUsage } from "../src/server/services/entitlement.ts";
import { signPayloadHmac } from "../src/server/services/platformSigning.ts";
import vercelHandler, { restoreRewrittenUrl } from "../api/index.ts";
import type { IncomingMessage } from "node:http";

test("Platform Admin API enforces Ed25519 signatures, replay protection, idempotency, suspension, and usage reporting", async () => {
  resetStoreForTests();
  clearPlatformKeyCache();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const { privateKey: wrongPrivateKey } = await generateKeyPair("EdDSA");
  const publicPem = await exportSPKI(publicKey);

  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = publicPem;
  process.env.PLATFORM_ADMIN_ISSUER = "mailharbor-super-admin";
  process.env.PLATFORM_ADMIN_AUDIENCE = "mailharbor-client-api";

  const app = createApiApp();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function signToken(
    scope: string,
    key = privateKey,
    jti = crypto.randomUUID()
  ) {
    return new SignJWT({ scope })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer("mailharbor-super-admin")
      .setAudience("mailharbor-client-api")
      .setIssuedAt()
      .setExpirationTime("2m")
      .setJti(jti)
      .sign(key);
  }

  try {
    // 1. Health check works without auth and exposes no internals
    const health = await fetch(`${baseUrl}/api/v1/platform/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as {
      status: string;
      service: string;
      apiVersion: string;
      timestamp: string;
      databaseMode?: string;
    };
    assert.equal(healthJson.status, "healthy");
    assert.equal(healthJson.service, "mailharbor");
    assert.equal(healthJson.apiVersion, "v1");
    assert.ok(!Number.isNaN(Date.parse(healthJson.timestamp)));
    assert.equal(healthJson.databaseMode, undefined);

    // 2. Reject invalid signature
    const badJwt = await signToken("platform:*", wrongPrivateKey);
    const rejected = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${badJwt}`,
        "Idempotency-Key": "idemp-bad",
      },
      body: JSON.stringify({ name: "Unauthorized Corp" }),
    });
    assert.equal(rejected.status, 401);

    // 3. Provision tenant with valid Ed25519 signature
    const createJti = crypto.randomUUID();
    const createJwt = await signToken("platform:tenants:write", privateKey, createJti);
    const createdRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${createJwt}`,
        "Idempotency-Key": "idemp-create-1",
      },
      body: JSON.stringify({
        externalTenantId: "ext-acme-01",
        name: "Acme Freight",
        accountType: "business",
      }),
    });
    assert.equal(createdRes.status, 201);
    const created = (await createdRes.json()) as {
      tenant: { id: string; status: string };
    };
    const tenantId = created.tenant.id;

    // 4. Replay of same jti is rejected
    const replayRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${createJwt}`,
        "Idempotency-Key": "idemp-create-1",
      },
      body: JSON.stringify({ name: "Acme Replay" }),
    });
    assert.equal(replayRes.status, 409);

    // 5. Idempotency with fresh jti returns cached 201
    const retryJwt = await signToken("platform:tenants:write");
    const idempRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${retryJwt}`,
        "Idempotency-Key": "idemp-create-1",
      },
      body: JSON.stringify({ name: "Acme Freight" }),
    });
    assert.equal(idempRes.status, 201);
    assert.equal(idempRes.headers.get("x-idempotent-replay"), "true");

    // 6. Upgrade subscription entitlement
    const subJwt = await signToken("platform:subscriptions:write");
    const subRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/${tenantId}/subscription`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${subJwt}`,
          "Idempotency-Key": "idemp-sub-2",
        },
        body: JSON.stringify({
          planType: "growth",
          maxUsers: 5,
          maxMailboxes: 20,
          maxAttachmentSizeMb: 25,
          licenseStatus: "active",
          sourceVersion: 2,
        }),
      }
    );
    assert.equal(subRes.status, 200);
    const subJson = (await subRes.json()) as {
      entitlement: { planType: string; maxMailboxes: number };
    };
    assert.equal(subJson.entitlement.planType, "growth");
    assert.equal(subJson.entitlement.maxMailboxes, 20);

    // 7. Suspend tenant
    const suspendJwt = await signToken("platform:tenants:write");
    const suspendRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/${tenantId}/status`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${suspendJwt}`,
          "Idempotency-Key": "idemp-suspend-1",
        },
        body: JSON.stringify({ status: "suspended", reason: "Billing hold" }),
      }
    );
    assert.equal(suspendRes.status, 200);

    // 8. Usage endpoint reports counts without secrets
    const usageJwt = await signToken("platform:usage:read");
    const usageRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/${tenantId}/usage`,
      { headers: { Authorization: `Bearer ${usageJwt}` } }
    );
    assert.equal(usageRes.status, 200);
    const usageJson = (await usageRes.json()) as {
      tenantStatus: string;
      usage: { maxMailboxes: number };
    };
    assert.equal(usageJson.tenantStatus, "suspended");
    assert.equal(usageJson.usage.maxMailboxes, 20);
  } finally {
    delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
    server.close();
  }
});

test("Mailcore Control contract enforces bodyHash, X-Idempotency-Key, X-Platform-Key-Id, idempotent provisioning, usage push, and HMAC licence validation", async () => {
  resetStoreForTests();
  clearPlatformKeyCache();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = await exportSPKI(publicKey);
  delete process.env.PLATFORM_ADMIN_ISSUER;
  delete process.env.PLATFORM_ADMIN_AUDIENCE;
  process.env.PLATFORM_API_KEY_ID = "pk_mailcore_test";
  process.env.ENTITLEMENT_SIGNING_SECRET = "test-entitlement-hmac-secret-32b";

  const app = createApiApp();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function signMailcoreJwt(rawBody: string, overrideHash?: string) {
    const bodyHash =
      overrideHash ??
      crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
    return new SignJWT({ bodyHash })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer("mailcore-super-admin")
      .setAudience("mailharbor-platform-api")
      .setIssuedAt()
      .setExpirationTime("2m")
      .setJti(crypto.randomUUID())
      .sign(privateKey);
  }

  try {
    // 1. Health check reports healthy
    const health = await fetch(`${baseUrl}/api/v1/platform/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { status: string; apiVersion: string };
    assert.equal(healthJson.status, "healthy");
    assert.equal(healthJson.apiVersion, "v1");

    // 2. Reject tampered bodyHash
    const body1 = JSON.stringify({
      tenantId: "tnt_01hxyz",
      organizationName: "Acme Corp",
      primaryDomain: "acme.com",
      contactEmail: "owner@acme.com",
    });
    const badHashJwt = await signMailcoreJwt(body1, "0".repeat(64));
    const tamperRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${badHashJwt}`,
        "X-Idempotency-Key": crypto.randomUUID(),
        "X-Platform-Key-Id": "pk_mailcore_test",
      },
      body: body1,
    });
    assert.equal(tamperRes.status, 401);

    // 3. Reject mismatched X-Platform-Key-Id
    const validJwt1 = await signMailcoreJwt(body1);
    const badKeyIdRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${validJwt1}`,
        "X-Idempotency-Key": crypto.randomUUID(),
        "X-Platform-Key-Id": "wrong_key_id",
      },
      body: body1,
    });
    assert.equal(badKeyIdRes.status, 401);

    // 4. Provision tenant using Mailcore Control payload
    const idempKey = crypto.randomUUID();
    const provRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await signMailcoreJwt(body1)}`,
        "X-Idempotency-Key": idempKey,
        "X-Platform-Key-Id": "pk_mailcore_test",
      },
      body: body1,
    });
    assert.equal(provRes.status, 201);
    const provJson = (await provRes.json()) as {
      idempotent: boolean;
      tenant: { tenantId: string; status: string };
      licence: { licenceKey: string; signature: string; status: string; expiresAt: string | null };
      entitlement: {
        planCode: string;
        maxUsers: number;
        maxPrimaryMailboxes: number;
        maxConnectedAccounts: number;
        maxTotalMailboxes: number;
        version: number;
        signature: string;
      };
    };
    assert.equal(provJson.idempotent, false);
    assert.equal(provJson.tenant.tenantId, "tnt_01hxyz");
    assert.equal(provJson.entitlement.planCode, "free");
    assert.equal(provJson.entitlement.maxTotalMailboxes, 4);
    assert.equal(provJson.entitlement.version, 1);
    assert.ok(provJson.licence.licenceKey.startsWith("MC-"));
    assert.ok(provJson.licence.signature);
    assert.ok(provJson.entitlement.signature);

    // 5. Repeat provisioning with a new idempotency key returns idempotent: true
    const repeatRes = await fetch(`${baseUrl}/api/v1/platform/tenants`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await signMailcoreJwt(body1)}`,
        "X-Idempotency-Key": crypto.randomUUID(),
        "X-Platform-Key-Id": "pk_mailcore_test",
      },
      body: body1,
    });
    assert.equal(repeatRes.status, 200);
    const repeatJson = (await repeatRes.json()) as { idempotent: boolean };
    assert.equal(repeatJson.idempotent, true);

    // 6. GET tenant by external Mailcore tenantId
    const getRes = await fetch(`${baseUrl}/api/v1/platform/tenants/tnt_01hxyz`, {
      headers: {
        Authorization: `Bearer ${await signMailcoreJwt("")}`,
        "X-Platform-Key-Id": "pk_mailcore_test",
      },
    });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as {
      subscription: { planCode: string };
      licence: { licenceKey: string };
    };
    assert.equal(getJson.subscription.planCode, "free");
    assert.equal(getJson.licence.licenceKey, provJson.licence.licenceKey);

    // 7. PUT subscription with planCode only auto-increments version
    const subBody = JSON.stringify({ planCode: "starter", status: "active" });
    const subRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_01hxyz/subscription`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await signMailcoreJwt(subBody)}`,
          "X-Idempotency-Key": crypto.randomUUID(),
          "X-Platform-Key-Id": "pk_mailcore_test",
        },
        body: subBody,
      }
    );
    assert.equal(subRes.status, 200);
    const subJson = (await subRes.json()) as {
      entitlement: { version: number; planCode: string; signature: string };
    };
    assert.equal(subJson.entitlement.planCode, "starter");
    assert.equal(subJson.entitlement.version, 2);
    assert.ok(subJson.entitlement.signature);

    // 8. POST aggregate usage push
    const usageBody = JSON.stringify({
      userCount: 1,
      primaryMailboxCount: 1,
      connectedMailboxCount: 2,
      storageUsedMb: 412,
    });
    const usageRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_01hxyz/usage`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await signMailcoreJwt(usageBody)}`,
          "X-Idempotency-Key": crypto.randomUUID(),
          "X-Platform-Key-Id": "pk_mailcore_test",
        },
        body: usageBody,
      }
    );
    assert.equal(usageRes.status, 200);
    const usageJson = (await usageRes.json()) as { ok: boolean; tenantId: string; lastSyncedAt: string };
    assert.equal(usageJson.ok, true);
    assert.equal(usageJson.tenantId, "tnt_01hxyz");
    assert.ok(usageJson.lastSyncedAt);

    // 9. Validate licence HMAC signature
    const valBody = JSON.stringify({
      licenceKey: provJson.licence.licenceKey,
      tenantId: "tnt_01hxyz",
      status: provJson.licence.status,
      expiresAt: provJson.licence.expiresAt,
      signature: provJson.licence.signature,
    });
    const valRes = await fetch(`${baseUrl}/api/v1/platform/licences/validate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await signMailcoreJwt(valBody)}`,
        "X-Idempotency-Key": crypto.randomUUID(),
        "X-Platform-Key-Id": "pk_mailcore_test",
      },
      body: valBody,
    });
    assert.equal(valRes.status, 200);
    const valJson = (await valRes.json()) as {
      valid: boolean;
      status: string;
      signatureVerified: boolean;
      tenantId: string;
    };
    assert.equal(valJson.valid, true);
    assert.equal(valJson.signatureVerified, true);
    assert.equal(valJson.status, "active");
    assert.equal(valJson.tenantId, "tnt_01hxyz");

    // 10. PATCH suspend tenant by external ID
    const statusBody = JSON.stringify({ status: "suspended", reason: "Security hold" });
    const statusRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_01hxyz/status`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${await signMailcoreJwt(statusBody)}`,
          "X-Idempotency-Key": crypto.randomUUID(),
          "X-Platform-Key-Id": "pk_mailcore_test",
        },
        body: statusBody,
      }
    );
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as { tenant: { tenantId: string; status: string } };
    assert.equal(statusJson.tenant.tenantId, "tnt_01hxyz");
    assert.equal(statusJson.tenant.status, "suspended");
  } finally {
    delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
    delete process.env.PLATFORM_API_KEY_ID;
    delete process.env.ENTITLEMENT_SIGNING_SECRET;
    server.close();
  }
});

test("Platform API strictly verifies missing auth, cookies, exp, issuer, audience, keyId, method, path, scope, unknown tenants, stale conflicts, and mailbox preservation", async () => {
  resetStoreForTests();
  clearPlatformKeyCache();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  const { privateKey: wrongPrivateKey } = await generateKeyPair("EdDSA");
  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = await exportSPKI(publicKey);
  process.env.PLATFORM_ADMIN_ISSUER = "mailcore-super-admin";
  process.env.PLATFORM_ADMIN_AUDIENCE = "mailharbor-platform-api";
  process.env.PLATFORM_API_KEY_ID = "pk_strict_01";
  process.env.ENTITLEMENT_SIGNING_SECRET = "strict-entitlement-hmac-secret-32b";

  const app = createApiApp();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function buildJwt(opts: {
    key?: CryptoKey;
    issuer?: string;
    audience?: string;
    kid?: string | null;
    scope?: string;
    exp?: number | string | null;
    iat?: number;
    jti?: string;
    method?: string;
    path?: string;
    body?: string;
    bodyHash?: string;
  }) {
    const claims: Record<string, unknown> = {};
    if (opts.scope !== undefined) claims.scope = opts.scope;
    if (opts.method !== undefined) claims.method = opts.method;
    if (opts.path !== undefined) claims.path = opts.path;
    if (opts.bodyHash !== undefined) {
      claims.bodyHash = opts.bodyHash;
    } else if (opts.body !== undefined) {
      claims.bodyHash = crypto
        .createHash("sha256")
        .update(opts.body, "utf8")
        .digest("hex");
    }

    const header: { alg: string; kid?: string } = { alg: "EdDSA" };
    if (opts.kid !== null) {
      header.kid = opts.kid ?? "pk_strict_01";
    }

    const jwt = new SignJWT(claims)
      .setProtectedHeader(header)
      .setIssuer(opts.issuer ?? "mailcore-super-admin")
      .setAudience(opts.audience ?? "mailharbor-platform-api")
      .setIssuedAt(opts.iat ?? Math.floor(Date.now() / 1000))
      .setJti(opts.jti ?? crypto.randomUUID());

    if (opts.exp !== null) {
      jwt.setExpirationTime(opts.exp ?? "2m");
    }

    return jwt.sign(opts.key ?? privateKey);
  }

  try {
    // 1. Missing auth returns 401
    const noAuth = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`);
    assert.equal(noAuth.status, 401);
    assert.equal(((await noAuth.json()) as { code: string }).code, "MISSING_PLATFORM_TOKEN");

    // 2. Customer session cookie is rejected as platform auth
    const cookieOnly = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Cookie: "mh_session=fake-customer-session-token" },
    });
    assert.equal(cookieOnly.status, 401);
    assert.equal(((await cookieOnly.json()) as { code: string }).code, "MISSING_PLATFORM_TOKEN");

    // 3. Invalid signature returns 401
    const badSig = await buildJwt({ key: wrongPrivateKey });
    const badSigRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${badSig}`, "X-Platform-Key-Id": "pk_strict_01" },
    });
    assert.equal(badSigRes.status, 401);
    assert.equal(((await badSigRes.json()) as { code: string }).code, "INVALID_PLATFORM_SIGNATURE");

    // 4. Expired JWT returns 401
    const nowSec = Math.floor(Date.now() / 1000);
    const expiredJwt = await buildJwt({ iat: nowSec - 900, exp: nowSec - 600 });
    const expiredRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${expiredJwt}`, "X-Platform-Key-Id": "pk_strict_01" },
    });
    assert.equal(expiredRes.status, 401);

    // 5. Missing exp claim returns 401 MISSING_EXP
    const noExpJwt = await buildJwt({ exp: null });
    const noExpRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${noExpJwt}`, "X-Platform-Key-Id": "pk_strict_01" },
    });
    assert.equal(noExpRes.status, 401);
    assert.equal(((await noExpRes.json()) as { code: string }).code, "MISSING_EXP");

    // 6. Wrong issuer and wrong audience return 401
    const wrongIssJwt = await buildJwt({ issuer: "evil-issuer" });
    const wrongIssRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${wrongIssJwt}`, "X-Platform-Key-Id": "pk_strict_01" },
    });
    assert.equal(wrongIssRes.status, 401);

    const wrongAudJwt = await buildJwt({ audience: "wrong-audience" });
    const wrongAudRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${wrongAudJwt}`, "X-Platform-Key-Id": "pk_strict_01" },
    });
    assert.equal(wrongAudRes.status, 401);

    // 7. Missing key ID (neither X-Platform-Key-Id nor JWT kid) returns 401
    const noKidJwt = await buildJwt({ kid: null });
    const noKidRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${noKidJwt}` },
    });
    assert.equal(noKidRes.status, 401);
    assert.equal(((await noKidRes.json()) as { code: string }).code, "MISSING_PLATFORM_KEY_ID");

    // 8. Mismatched JWT kid returns 401
    const badKidJwt = await buildJwt({ kid: "wrong_kid" });
    const badKidRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${badKidJwt}` },
    });
    assert.equal(badKidRes.status, 401);
    assert.equal(((await badKidRes.json()) as { code: string }).code, "INVALID_PLATFORM_KEY_ID");

    // 9. Wrong HTTP method claim returns 401 METHOD_MISMATCH
    const wrongMethodJwt = await buildJwt({
      method: "POST",
      path: "/api/v1/platform/tenants/unknown-id",
    });
    const wrongMethodRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${wrongMethodJwt}` },
    });
    assert.equal(wrongMethodRes.status, 401);
    assert.equal(((await wrongMethodRes.json()) as { code: string }).code, "METHOD_MISMATCH");

    // 10. Wrong exact request path claim returns 401 PATH_MISMATCH
    const wrongPathJwt = await buildJwt({
      method: "GET",
      path: "/api/v1/platform/tenants/other-tenant",
    });
    const wrongPathRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id`, {
      headers: { Authorization: `Bearer ${wrongPathJwt}` },
    });
    assert.equal(wrongPathRes.status, 401);
    assert.equal(((await wrongPathRes.json()) as { code: string }).code, "PATH_MISMATCH");

    // 11. Insufficient scope returns 403
    const readOnlyJwt = await buildJwt({
      scope: "platform:tenants:read",
      method: "PATCH",
      path: "/api/v1/platform/tenants/unknown-id/status",
    });
    const badScopeRes = await fetch(`${baseUrl}/api/v1/platform/tenants/unknown-id/status`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${readOnlyJwt}`,
        "X-Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({ status: "suspended" }),
    });
    assert.equal(badScopeRes.status, 403);
    assert.equal(((await badScopeRes.json()) as { code: string }).code, "INSUFFICIENT_SCOPE");

    // 12. Unknown tenant IDs return 404 across all tenant endpoints
    const unknownPaths: Array<{ method: string; path: string; body?: string; scope: string }> = [
      { method: "GET", path: "/api/v1/platform/tenants/no-such-tenant", scope: "platform:tenants:read" },
      {
        method: "PATCH",
        path: "/api/v1/platform/tenants/no-such-tenant/status",
        body: JSON.stringify({ status: "suspended" }),
        scope: "platform:tenants:write",
      },
      {
        method: "PUT",
        path: "/api/v1/platform/tenants/no-such-tenant/subscription",
        body: JSON.stringify({ planCode: "starter", status: "active" }),
        scope: "platform:subscriptions:write",
      },
      { method: "GET", path: "/api/v1/platform/tenants/no-such-tenant/usage", scope: "platform:usage:read" },
      {
        method: "POST",
        path: "/api/v1/platform/tenants/no-such-tenant/usage",
        body: JSON.stringify({ userCount: 1 }),
        scope: "platform:usage:write",
      },
    ];
    for (const item of unknownPaths) {
      const token = await buildJwt({
        scope: item.scope,
        method: item.method,
        path: item.path,
        body: item.body ?? "",
      });
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      if (item.body !== undefined) {
        headers["Content-Type"] = "application/json";
        headers["X-Idempotency-Key"] = crypto.randomUUID();
      }
      const res = await fetch(`${baseUrl}${item.path}`, {
        method: item.method,
        headers,
        body: item.body,
      });
      assert.equal(res.status, 404, `Expected 404 for ${item.method} ${item.path}`);
    }

    // 13. Seed a tenant with a user + connected mailbox to verify data preservation on suspension
    const tenant = await store.createTenant({
      externalTenantId: "tnt_preserve_01",
      name: "Preserve Corp",
      slug: "preserve-corp",
      accountType: "business",
      status: "active",
    });
    const user = await store.createUser({
      email: "owner@preserve.example",
      fullName: "Preserve Owner",
      passwordHash: "hashed-pw",
      status: "active",
      emailVerifiedAt: new Date(),
    });
    await store.createMembership({
      tenantId: tenant.id,
      userId: user.id,
      role: "owner",
      isPrimary: true,
    });
    await store.createEmailAccountWithCredentials(
      {
        tenantId: tenant.id,
        ownerUserId: user.id,
        emailAddress: "sales@preserve.example",
        displayName: "Sales",
        isPrimary: true,
        providerLabel: "Custom",
        imapHost: "imap.preserve.example",
        imapPort: 993,
        imapEncryption: "ssl_tls",
        imapUsername: "sales@preserve.example",
        smtpHost: "smtp.preserve.example",
        smtpPort: 465,
        smtpEncryption: "ssl_tls",
        smtpUsername: "sales@preserve.example",
        status: "connected",
        webmailLoginEnabled: false,
        webmailPasswordHash: null,
        avatarDataUrl: null,
        avatarMimeType: null,
        includeAvatarSignature: false,
        lastError: null,
        lastSyncedAt: null,
      },
      {
        imapCiphertext: "c1",
        imapIv: "iv1",
        imapAuthTag: "tag1",
        smtpCiphertext: "c2",
        smtpIv: "iv2",
        smtpAuthTag: "tag2",
        keyVersion: 1,
      }
    );

    // Update subscription to v3 with valid HMAC signature
    const subPayloadCore = { tenantId: "tnt_preserve_01", planCode: "professional", version: 3 };
    const subBody = JSON.stringify({
      planCode: "professional",
      status: "active",
      sourceVersion: 3,
      entitlement: subPayloadCore,
      signature: signPayloadHmac(subPayloadCore),
    });
    const subJwt = await buildJwt({
      method: "PUT",
      path: "/api/v1/platform/tenants/tnt_preserve_01/subscription",
      body: subBody,
      scope: "platform:subscriptions:write",
    });
    const subOk = await fetch(`${baseUrl}/api/v1/platform/tenants/tnt_preserve_01/subscription`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${subJwt}`,
        "X-Idempotency-Key": crypto.randomUUID(),
      },
      body: subBody,
    });
    assert.equal(subOk.status, 200);

    // Stale subscription version conflict (v2 < v3) returns 409 and records jti against replay
    const staleSubBody = JSON.stringify({
      planCode: "free",
      status: "active",
      sourceVersion: 2,
    });
    const staleSubJti = crypto.randomUUID();
    const staleSubJwt = await buildJwt({
      jti: staleSubJti,
      method: "PUT",
      path: "/api/v1/platform/tenants/tnt_preserve_01/subscription",
      body: staleSubBody,
      scope: "platform:subscriptions:write",
    });
    const staleSubRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_preserve_01/subscription`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staleSubJwt}`,
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        body: staleSubBody,
      }
    );
    assert.equal(staleSubRes.status, 409);
    assert.equal(((await staleSubRes.json()) as { code: string }).code, "STALE_VERSION");

    // Replaying the rejected stale jti returns 409 REPLAY_DETECTED
    const replayStaleRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_preserve_01/subscription`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staleSubJwt}`,
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        body: staleSubBody,
      }
    );
    assert.equal(replayStaleRes.status, 409);
    assert.equal(((await replayStaleRes.json()) as { code: string }).code, "REPLAY_DETECTED");

    // Out-of-order status update (stale timestamp and stale sourceVersion) returns 409
    const oldStatusBody = JSON.stringify({
      status: "suspended",
      effectiveAt: "2020-01-01T00:00:00.000Z",
    });
    const oldStatusJwt = await buildJwt({
      method: "PATCH",
      path: "/api/v1/platform/tenants/tnt_preserve_01/status",
      body: oldStatusBody,
      scope: "platform:tenants:write",
    });
    const oldStatusRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_preserve_01/status`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${oldStatusJwt}`,
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        body: oldStatusBody,
      }
    );
    assert.equal(oldStatusRes.status, 409);
    assert.equal(((await oldStatusRes.json()) as { code: string }).code, "STALE_STATUS_UPDATE");

    // Suspend tenant — mailboxes MUST remain preserved
    const suspendBody = JSON.stringify({ status: "suspended", reason: "Billing review" });
    const suspendJwt = await buildJwt({
      method: "PATCH",
      path: "/api/v1/platform/tenants/tnt_preserve_01/status",
      body: suspendBody,
      scope: "platform:tenants:write",
    });
    const suspendRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_preserve_01/status`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${suspendJwt}`,
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        body: suspendBody,
      }
    );
    assert.equal(suspendRes.status, 200);
    const mailboxesAfterSuspend = await store.listEmailAccounts(tenant.id);
    assert.equal(mailboxesAfterSuspend.length, 1);

    // Licence validation reports suspended / invalid while suspended
    const getSuspendedJwt = await buildJwt({
      method: "GET",
      path: "/api/v1/platform/tenants/tnt_preserve_01",
      body: "",
      scope: "platform:tenants:read",
    });
    const getSuspended = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_preserve_01`,
      { headers: { Authorization: `Bearer ${getSuspendedJwt}` } }
    );
    const getSuspendedJson = (await getSuspended.json()) as {
      licence: { licenceKey: string; signature: string };
    };
    const valSuspBody = JSON.stringify({
      licenceKey: getSuspendedJson.licence.licenceKey,
      tenantId: "tnt_preserve_01",
      signature: getSuspendedJson.licence.signature,
    });
    const valSuspJwt = await buildJwt({
      method: "POST",
      path: "/api/v1/platform/licences/validate",
      body: valSuspBody,
      scope: "platform:tenants:read",
    });
    const valSuspRes = await fetch(`${baseUrl}/api/v1/platform/licences/validate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${valSuspJwt}`,
        "X-Idempotency-Key": crypto.randomUUID(),
      },
      body: valSuspBody,
    });
    assert.equal(valSuspRes.status, 200);
    const valSuspJson = (await valSuspRes.json()) as { valid: boolean; status: string };
    assert.equal(valSuspJson.valid, false);
    assert.equal(valSuspJson.status, "suspended");

    // Reactivate tenant — mailboxes still intact
    const reactivateBody = JSON.stringify({ status: "active" });
    const reactivateJwt = await buildJwt({
      method: "PATCH",
      path: "/api/v1/platform/tenants/tnt_preserve_01/status",
      body: reactivateBody,
      scope: "platform:tenants:write",
    });
    const reactivateRes = await fetch(
      `${baseUrl}/api/v1/platform/tenants/tnt_preserve_01/status`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${reactivateJwt}`,
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        body: reactivateBody,
      }
    );
    assert.equal(reactivateRes.status, 200);
    const mailboxesAfterReactivate = await store.listEmailAccounts(tenant.id);
    assert.equal(mailboxesAfterReactivate.length, 1);

    // Unknown tenant licence validation without signature returns valid: false, status: not_found
    const unknownValBody = JSON.stringify({
      licenceKey: "MC-AAAA-BBBB-CCCC-DDDD",
      tenantId: "tnt_does_not_exist",
    });
    const unknownValJwt = await buildJwt({
      method: "POST",
      path: "/api/v1/platform/licences/validate",
      body: unknownValBody,
      scope: "platform:tenants:read",
    });
    const unknownValRes = await fetch(`${baseUrl}/api/v1/platform/licences/validate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${unknownValJwt}`,
        "X-Idempotency-Key": crypto.randomUUID(),
      },
      body: unknownValBody,
    });
    assert.equal(unknownValRes.status, 200);
    const unknownValJson = (await unknownValRes.json()) as { valid: boolean; status: string };
    assert.equal(unknownValJson.valid, false);
    assert.equal(unknownValJson.status, "not_found");
  } finally {
    delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
    delete process.env.PLATFORM_ADMIN_ISSUER;
    delete process.env.PLATFORM_ADMIN_AUDIENCE;
    delete process.env.PLATFORM_API_KEY_ID;
    delete process.env.ENTITLEMENT_SIGNING_SECRET;
    server.close();
  }
});

test("Vercel serverless entry point restores rewritten /api/v1/platform/* URLs and forwards to Express", async () => {
  const req1 = {
    url: "/api/index?__mh_path=v1/platform/tenants/tnt_1/usage&window=30d",
    headers: {},
  } as unknown as IncomingMessage;
  restoreRewrittenUrl(req1);
  assert.equal(req1.url, "/api/v1/platform/tenants/tnt_1/usage?window=30d");

  const req2 = {
    url: "/api/index",
    headers: { "x-vercel-original-url": "/api/v1/platform/health?check=1" },
  } as unknown as IncomingMessage;
  restoreRewrittenUrl(req2);
  assert.equal(req2.url, "/api/v1/platform/health?check=1");

  const traversalReq = {
    url: "/api/index?__mh_path=../../etc/passwd",
    headers: {},
  } as unknown as IncomingMessage;
  restoreRewrittenUrl(traversalReq);
  assert.equal(traversalReq.url, "/api/index");

  // Full HTTP roundtrip through the exported Vercel handler with rewritten URL
  const http = await import("node:http");
  const server = http.createServer((req, res) => vercelHandler(req, res));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/index?__mh_path=v1/platform/health`);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { status: string; service: string; apiVersion: string };
    assert.equal(json.status, "healthy");
    assert.equal(json.service, "mailharbor");
    assert.equal(json.apiVersion, "v1");

    // Wrong HTTP method on known platform endpoints returns 405 with Allow header (not 404)
    const checks: Array<{ path: string; method: string; allow: string }> = [
      { path: "v1/platform/tenants", method: "DELETE", allow: "GET, POST" },
      { path: "v1/platform/licences/validate", method: "GET", allow: "POST" },
      { path: "v1/platform/health", method: "POST", allow: "GET" },
      { path: "v1/platform/tenants/tnt_1/status", method: "GET", allow: "PATCH" },
      { path: "v1/platform/tenants/tnt_1/subscription", method: "GET", allow: "PUT" },
      { path: "v1/platform/tenants/tnt_1/usage", method: "DELETE", allow: "GET, POST" },
    ];
    for (const check of checks) {
      const r = await fetch(`http://127.0.0.1:${port}/api/index?__mh_path=${check.path}`, {
        method: check.method,
      });
      assert.equal(r.status, 405, `Expected 405 for ${check.method} /api/${check.path}`);
      assert.equal(r.headers.get("allow"), check.allow);
      const body = (await r.json()) as { code: string; allowedMethods: string[] };
      assert.equal(body.code, "METHOD_NOT_ALLOWED");
    }
  } finally {
    server.close();
  }
});

test("Subscription sync accepts Supabase offset timestamps, status/version/limit aliases, nested entitlement fields, and Enterprise null limits", async () => {
  resetStoreForTests();
  clearPlatformKeyCache();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = await exportSPKI(publicKey);
  process.env.PLATFORM_ADMIN_ISSUER = "mailcore-super-admin";
  process.env.PLATFORM_ADMIN_AUDIENCE = "mailharbor-platform-api";
  process.env.PLATFORM_API_KEY_ID = "pk_sync_test";
  process.env.ENTITLEMENT_SIGNING_SECRET = "sync-test-hmac-secret-32-bytes-ok";

  const app = createApiApp();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function signPut(path: string, rawBody: string) {
    const bodyHash = crypto
      .createHash("sha256")
      .update(rawBody, "utf8")
      .digest("hex");
    return new SignJWT({
      method: "PUT",
      path,
      bodyHash,
      scope: "platform:subscriptions:write",
    })
      .setProtectedHeader({ alg: "EdDSA", kid: "pk_sync_test" })
      .setIssuer("mailcore-super-admin")
      .setAudience("mailharbor-platform-api")
      .setIssuedAt()
      .setExpirationTime("2m")
      .setJti(crypto.randomUUID())
      .sign(privateKey);
  }

  async function putSub(tenantParam: string, payload: Record<string, unknown>) {
    const path = `/api/v1/platform/tenants/${tenantParam}/subscription`;
    const body = JSON.stringify(payload);
    return fetch(`${baseUrl}${path}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${await signPut(path, body)}`,
        "X-Idempotency-Key": crypto.randomUUID(),
        "X-Platform-Key-Id": "pk_sync_test",
      },
      body,
    });
  }

  try {
    // 1. Unknown tenant returns 404 with actionable TENANT_NOT_FOUND code
    const missingRes = await putSub("tnt_unlinked_999", {
      planCode: "starter",
      status: "active",
    });
    assert.equal(missingRes.status, 404);
    assert.equal(((await missingRes.json()) as { code: string }).code, "TENANT_NOT_FOUND");

    // Seed tenant linked via externalTenantId
    await store.createTenant({
      externalTenantId: "tnt_sync_01",
      name: "Sync Test Corp",
      slug: "sync-test-corp",
      accountType: "business",
      status: "active",
    });

    // 2. Offset timestamp (+00:00), empty gracePeriodEndsAt, `version` alias, `maxTotalMailboxes`, `pro` -> `professional`, `trialing` -> `active`
    const res1 = await putSub("tnt_sync_01", {
      planCode: "pro",
      status: "trialing",
      version: 2,
      maxTotalMailboxes: 30,
      expiresAt: "2027-12-31T23:59:59+00:00",
      gracePeriodEndsAt: "",
    });
    assert.equal(res1.status, 200);
    const json1 = (await res1.json()) as {
      subscription: { planCode: string; status: string; version: number; maxMailboxes: number; expiresAt: string | null };
    };
    assert.equal(json1.subscription.planCode, "professional");
    assert.equal(json1.subscription.status, "active");
    assert.equal(json1.subscription.version, 2);
    assert.equal(json1.subscription.maxMailboxes, 30);
    assert.equal(json1.subscription.expiresAt, "2027-12-31T23:59:59.000Z");

    // 3. Nested entitlement-only planCode, `business_pro` -> `professional`, `past_due` -> `grace_period`, primary + connected limits
    const res2 = await putSub("tnt_sync_01", {
      entitlement: {
        planCode: "business_pro",
        status: "past_due",
        version: 3,
        maxUsers: 12,
      },
      maxPrimaryMailboxes: 4,
      maxConnectedAccounts: 11,
    });
    assert.equal(res2.status, 200);
    const json2 = (await res2.json()) as {
      subscription: { planCode: string; status: string; version: number; maxUsers: number; maxMailboxes: number };
    };
    assert.equal(json2.subscription.planCode, "professional");
    assert.equal(json2.subscription.status, "grace_period");
    assert.equal(json2.subscription.version, 3);
    assert.equal(json2.subscription.maxUsers, 12);
    assert.equal(json2.subscription.maxMailboxes, 15);

    // 4. Enterprise with null unlimited limits + `cancelled` -> `expired`
    const res3 = await putSub("tnt_sync_01", {
      planCode: "enterprise",
      status: "cancelled",
      version: 4,
      maxUsers: null,
      maxMailboxes: null,
      maxPrimaryMailboxes: null,
      maxConnectedAccounts: null,
      expiresAt: "",
    });
    assert.equal(res3.status, 200);
    const json3 = (await res3.json()) as {
      subscription: { planCode: string; status: string; version: number; maxUsers: number; maxMailboxes: number; expiresAt: string | null };
    };
    assert.equal(json3.subscription.planCode, "enterprise");
    assert.equal(json3.subscription.status, "expired");
    assert.equal(json3.subscription.version, 4);
    assert.equal(json3.subscription.maxUsers, 10000);
    assert.equal(json3.subscription.maxMailboxes, 10000);
    assert.equal(json3.subscription.expiresAt, null);

    // 5. Enterprise with only maxPrimaryMailboxes/maxConnectedAccounts set to null still maps to 10000
    const res4 = await putSub("tnt_sync_01", {
      planCode: "enterprise",
      status: "active",
      version: 5,
      maxPrimaryMailboxes: null,
      maxConnectedAccounts: null,
    });
    assert.equal(res4.status, 200);
    const json4 = (await res4.json()) as {
      subscription: { maxMailboxes: number; status: string; version: number };
    };
    assert.equal(json4.subscription.maxMailboxes, 10000);
    assert.equal(json4.subscription.status, "active");
    assert.equal(json4.subscription.version, 5);
  } finally {
    delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
    delete process.env.PLATFORM_ADMIN_ISSUER;
    delete process.env.PLATFORM_ADMIN_AUDIENCE;
    delete process.env.PLATFORM_API_KEY_ID;
    delete process.env.ENTITLEMENT_SIGNING_SECRET;
    server.close();
  }
});

test("Licence event sync, MC-3D60-3387-04B8-F3B3 revocation, mismatch rejection, reconciliation, customer activation (1:1), and independent sync", async () => {
  resetStoreForTests();
  clearPlatformKeyCache();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = await exportSPKI(publicKey);
  process.env.PLATFORM_ADMIN_ISSUER = "mailcore-super-admin";
  process.env.PLATFORM_ADMIN_AUDIENCE = "mailharbor-platform-api";
  process.env.PLATFORM_API_KEY_ID = "pk_licence_test";
  process.env.ENTITLEMENT_SIGNING_SECRET = "licence-test-hmac-secret-32-bytes";

  const app = createApiApp();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function signReq(method: string, path: string, rawBody: string, scope: string) {
    const bodyHash = crypto.createHash("sha256").update(rawBody, "utf8").digest("hex");
    return new SignJWT({ method, path, bodyHash, scope })
      .setProtectedHeader({ alg: "EdDSA", kid: "pk_licence_test" })
      .setIssuer("mailcore-super-admin")
      .setAudience("mailharbor-platform-api")
      .setIssuedAt()
      .setExpirationTime("2m")
      .setJti(crypto.randomUUID())
      .sign(privateKey);
  }

  async function platformCall(
    method: string,
    path: string,
    scope: string,
    payload?: Record<string, unknown>
  ) {
    const rawBody = payload !== undefined ? JSON.stringify(payload) : "";
    const headers: Record<string, string> = {
      Authorization: `Bearer ${await signReq(method, path, rawBody, scope)}`,
      "X-Platform-Key-Id": "pk_licence_test",
    };
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["X-Idempotency-Key"] = crypto.randomUUID();
    }
    return fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: payload !== undefined ? rawBody : undefined,
    });
  }

  async function createCustomerSession(tenantId: string, email: string) {
    const user = await store.createUser({
      email,
      fullName: `Owner ${email}`,
      passwordHash: "hashed-pw",
      status: "active",
      emailVerifiedAt: new Date(),
    });
    await store.createMembership({
      tenantId,
      userId: user.id,
      role: "owner",
      isPrimary: true,
    });
    const rawToken = crypto.randomBytes(24).toString("hex");
    await store.createSession({
      userId: user.id,
      tenantId,
      tokenHash: hashToken(rawToken),
      sessionScope: "user",
      scopedEmailAccountId: null,
      ipAddress: "127.0.0.1",
      userAgent: "test-agent",
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    return { user, token: rawToken };
  }

  try {
    // Scenario 1: Provision tenant tnt_3b474cfc-8d9 and verify canonical vs internal IDs
    const provRes = await platformCall("POST", "/api/v1/platform/tenants", "platform:tenants:write", {
      tenantId: "tnt_3b474cfc-8d9",
      organizationName: "Harbor Logistics",
      primaryDomain: "harborlogistics.example",
      contactEmail: "admin@harborlogistics.example",
    });
    assert.equal(provRes.status, 201);
    const provJson = (await provRes.json()) as {
      tenant: { tenantId: string; id: string; externalTenantId: string };
    };
    assert.equal(provJson.tenant.tenantId, "tnt_3b474cfc-8d9");
    assert.equal(provJson.tenant.externalTenantId, "tnt_3b474cfc-8d9");
    const internalId = provJson.tenant.id;
    assert.notEqual(internalId, "tnt_3b474cfc-8d9");

    // Seed a mailbox so we verify mailboxes stay preserved on revocation
    const tenantASession = await createCustomerSession(internalId, "owner-a@harborlogistics.example");
    await store.createEmailAccountWithCredentials(
      {
        tenantId: internalId,
        ownerUserId: tenantASession.user.id,
        emailAddress: "ops@harborlogistics.example",
        displayName: "Ops",
        isPrimary: true,
        providerLabel: "Custom",
        imapHost: "imap.harborlogistics.example",
        imapPort: 993,
        imapEncryption: "ssl_tls",
        imapUsername: "ops@harborlogistics.example",
        smtpHost: "smtp.harborlogistics.example",
        smtpPort: 465,
        smtpEncryption: "ssl_tls",
        smtpUsername: "ops@harborlogistics.example",
        status: "connected",
        webmailLoginEnabled: false,
        webmailPasswordHash: null,
        avatarDataUrl: null,
        avatarMimeType: null,
        includeAvatarSignature: false,
        lastError: null,
        lastSyncedAt: null,
      },
      {
        imapCiphertext: "c1",
        imapIv: "iv1",
        imapAuthTag: "tag1",
        smtpCiphertext: "c2",
        smtpIv: "iv2",
        smtpAuthTag: "tag2",
        keyVersion: 1,
      }
    );

    // Also create a second tenant B for cross-tenant mismatch & 1:1 activation tests
    const provBRes = await platformCall("POST", "/api/v1/platform/tenants", "platform:tenants:write", {
      tenantId: "tnt_other_002",
      organizationName: "Other Workspace",
      primaryDomain: "other.example",
      contactEmail: "admin@other.example",
    });
    assert.equal(provBRes.status, 201);
    const provBJson = (await provBRes.json()) as { tenant: { id: string } };
    const tenantBSession = await createCustomerSession(provBJson.tenant.id, "owner-b@other.example");

    // Scenario 2: Unassigned licence.created event saved for customer key activation
    const unassignedKey = "MC-1111-2222-3333-4444";
    const createUnassignedRes = await platformCall(
      "POST",
      "/api/v1/platform/events",
      "platform:subscriptions:write",
      {
        eventId: "evt_unassigned_001",
        eventType: "licence.created",
        licenceKey: unassignedKey,
        licenceId: "lic_unassigned_001",
        planCode: "growth",
        status: "active",
        maxUsers: 8,
        maxMailboxes: 25,
        version: 1,
      }
    );
    assert.equal(createUnassignedRes.status, 201);
    const unassignedJson = (await createUnassignedRes.json()) as {
      tenantId: string | null;
      licence: { licenceKey: string; status: string };
    };
    assert.equal(unassignedJson.tenantId, null);
    assert.equal(unassignedJson.licence.licenceKey, unassignedKey);
    assert.equal(unassignedJson.licence.status, "active");

    // Customer B activates the unassigned licence key (1 licence -> 1 tenant)
    const activateBRes = await fetch(`${baseUrl}/api/workspace/licence/activate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tenantBSession.token}`,
      },
      body: JSON.stringify({ licenceKey: unassignedKey.toLowerCase() }),
    });
    assert.equal(activateBRes.status, 200);
    const activateBJson = (await activateBRes.json()) as {
      ok: boolean;
      licence: { licenceKey: string; planType: string };
      entitlement: { planType: string; maxMailboxes: number };
    };
    assert.equal(activateBJson.ok, true);
    assert.equal(activateBJson.licence.licenceKey, unassignedKey);
    assert.equal(activateBJson.entitlement.planType, "growth");
    assert.equal(activateBJson.entitlement.maxMailboxes, 25);

    // Tenant A tries to activate the SAME key -> rejected with 409 LICENCE_ALREADY_ASSIGNED
    const doubleActivateRes = await fetch(`${baseUrl}/api/workspace/licence/activate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${tenantASession.token}`,
      },
      body: JSON.stringify({ licenceKey: unassignedKey }),
    });
    assert.equal(doubleActivateRes.status, 409);
    assert.equal(
      ((await doubleActivateRes.json()) as { code: string }).code,
      "LICENCE_ALREADY_ASSIGNED"
    );

    // Scenario 3: Assign & modify MC-3D60-3387-04B8-F3B3 on tnt_3b474cfc-8d9 via event + single-licence PUT
    const targetKey = "MC-3D60-3387-04B8-F3B3";
    const assignRes = await platformCall(
      "POST",
      "/api/v1/platform/events",
      "platform:subscriptions:write",
      {
        eventId: "evt_assign_001",
        eventType: "licence.assigned",
        tenantId: "tnt_3b474cfc-8d9",
        licenceKey: targetKey,
        licenceId: "lic_3d60",
        planCode: "professional",
        status: "active",
        maxUsers: 10,
        maxMailboxes: 40,
        version: 2,
      }
    );
    assert.equal(assignRes.status, 200);
    const assignJson = (await assignRes.json()) as {
      tenantId: string;
      internalTenantId: string;
      licence: { licenceKey: string; status: string; planType: string };
      entitlement: { planCode: string; effectiveStatus: string; version: number };
    };
    assert.equal(assignJson.tenantId, "tnt_3b474cfc-8d9");
    assert.equal(assignJson.internalTenantId, internalId);
    assert.equal(assignJson.licence.licenceKey, targetKey);
    assert.equal(assignJson.entitlement.planCode, "professional");
    assert.equal(assignJson.entitlement.effectiveStatus, "active");

    // Duplicate eventId returns 200 idempotent replay without mutating state
    const dupEventRes = await platformCall(
      "POST",
      "/api/v1/platform/events",
      "platform:subscriptions:write",
      {
        eventId: "evt_assign_001",
        eventType: "licence.assigned",
        tenantId: "tnt_3b474cfc-8d9",
        licenceKey: targetKey,
        planCode: "free",
        version: 99,
      }
    );
    assert.equal(dupEventRes.status, 200);
    assert.equal(dupEventRes.headers.get("x-idempotent-replay"), "true");
    const dupEventJson = (await dupEventRes.json()) as {
      idempotent: boolean;
      entitlement: { planCode: string; version: number };
    };
    assert.equal(dupEventJson.idempotent, true);
    assert.equal(dupEventJson.entitlement.planCode, "professional");
    assert.equal(dupEventJson.entitlement.version, 2);

    // Single-licence GET & PUT
    const putLicRes = await platformCall(
      "PUT",
      "/api/v1/platform/tenants/tnt_3b474cfc-8d9/licence",
      "platform:subscriptions:write",
      {
        licenceKey: targetKey,
        licenceId: "lic_3d60",
        planCode: "enterprise",
        status: "active",
        maxUsers: 50,
        maxMailboxes: 100,
        version: 3,
      }
    );
    assert.equal(putLicRes.status, 200);
    const getLicRes = await platformCall(
      "GET",
      "/api/v1/platform/tenants/tnt_3b474cfc-8d9/licence",
      "platform:tenants:read"
    );
    assert.equal(getLicRes.status, 200);
    const getLicJson = (await getLicRes.json()) as {
      tenantId: string;
      licence: { licenceKey: string; planType: string; maxMailboxes: number };
    };
    assert.equal(getLicJson.tenantId, "tnt_3b474cfc-8d9");
    assert.equal(getLicJson.licence.licenceKey, targetKey);
    assert.equal(getLicJson.licence.planType, "enterprise");
    assert.equal(getLicJson.licence.maxMailboxes, 100);

    // Scenario 4: Revoke MC-3D60-3387-04B8-F3B3 via licence.status_updated
    const revokeRes = await platformCall(
      "POST",
      "/api/v1/platform/licences/events",
      "platform:subscriptions:write",
      {
        eventId: "evt_revoke_3d60",
        eventType: "licence.status_updated",
        tenantId: "tnt_3b474cfc-8d9",
        licenceKey: targetKey,
        licenceId: "lic_3d60",
        status: "revoked",
        revocationReason: "Licence revoked by platform administrator",
        version: 4,
      }
    );
    assert.equal(revokeRes.status, 200);
    const revokeJson = (await revokeRes.json()) as {
      licence: { status: string; revocationReason: string };
      entitlement: { licenseStatus: string; effectiveStatus: string; version: number };
    };
    assert.equal(revokeJson.licence.status, "revoked");
    assert.equal(revokeJson.licence.revocationReason, "Licence revoked by platform administrator");
    assert.equal(revokeJson.entitlement.licenseStatus, "revoked");
    assert.equal(revokeJson.entitlement.effectiveStatus, "revoked");

    // Verify entitlement enforcement blocks features with LICENSE_REVOKED & mailboxes remain preserved
    const { entitlement: entAfterRevoke } = await getTenantEntitlementAndUsage(internalId);
    assert.equal(entAfterRevoke.effectiveStatus, "revoked");
    await assert.rejects(
      () => assertFeatureEntitled(internalId, "custom_signatures"),
      (err: unknown) =>
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code: string }).code === "LICENSE_REVOKED"
    );
    const mailboxesAfterRevoke = await store.listEmailAccounts(internalId);
    assert.equal(mailboxesAfterRevoke.length, 1);

    // Validate revoked key returns valid: false, status: "revoked"
    const valRevokedRes = await platformCall(
      "POST",
      "/api/v1/platform/licences/validate",
      "platform:tenants:read",
      {
        licenceKey: targetKey,
        tenantId: "tnt_3b474cfc-8d9",
      }
    );
    assert.equal(valRevokedRes.status, 200);
    const valRevokedJson = (await valRevokedRes.json()) as { valid: boolean; status: string };
    assert.equal(valRevokedJson.valid, false);
    assert.equal(valRevokedJson.status, "revoked");

    // Scenario 8: Tenant mismatch rejected (409 on event + tenant_mismatch on validate) without mutating bound tenant
    const mismatchEventRes = await platformCall(
      "POST",
      "/api/v1/platform/events",
      "platform:subscriptions:write",
      {
        eventId: "evt_mismatch_001",
        eventType: "licence.assigned",
        tenantId: "tnt_other_002",
        licenceKey: targetKey,
        status: "active",
        version: 5,
      }
    );
    assert.equal(mismatchEventRes.status, 409);
    assert.equal(
      ((await mismatchEventRes.json()) as { code: string }).code,
      "LICENCE_TENANT_MISMATCH"
    );

    const valMismatchRes = await platformCall(
      "POST",
      "/api/v1/platform/licences/validate",
      "platform:tenants:read",
      {
        licenceKey: targetKey,
        tenantId: "tnt_unknown_999",
      }
    );
    assert.equal(valMismatchRes.status, 200);
    const valMismatchJson = (await valMismatchRes.json()) as { valid: boolean; status: string };
    assert.equal(valMismatchJson.valid, false);
    assert.equal(valMismatchJson.status, "tenant_mismatch");

    // Scenario 9: Reconciliation restores drifted local state with forceReconcile: true & independent results
    const reconcileRes = await platformCall(
      "POST",
      "/api/v1/platform/tenants/tnt_3b474cfc-8d9/reconcile",
      "platform:subscriptions:write",
      {
        forceReconcile: true,
        tenant: { status: "active" },
        licence: {
          licenceKey: targetKey,
          licenceId: "lic_3d60",
          planCode: "starter",
          status: "active",
          maxUsers: 3,
          maxMailboxes: 10,
          version: 2, // intentionally lower than local version 4 to prove forceReconcile works
        },
      }
    );
    assert.equal(reconcileRes.status, 200);
    const reconcileJson = (await reconcileRes.json()) as {
      ok: boolean;
      tenantSync: { ok: boolean; status: string };
      licenceSync: { ok: boolean; status: string; planType: string; version: number };
      entitlement: { planCode: string; effectiveStatus: string; version: number };
    };
    assert.equal(reconcileJson.ok, true);
    assert.equal(reconcileJson.tenantSync.ok, true);
    assert.equal(reconcileJson.licenceSync.ok, true);
    assert.equal(reconcileJson.licenceSync.planType, "starter");
    assert.equal(reconcileJson.entitlement.effectiveStatus, "active");
    assert.equal(reconcileJson.entitlement.planCode, "starter");

    // Scenario 5 & 6: Workspace manual sync returns independent tenantSync and licenceSync status
    const syncRes = await fetch(`${baseUrl}/api/workspace/licence/sync`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tenantASession.token}` },
    });
    assert.equal(syncRes.status, 200);
    const syncJson = (await syncRes.json()) as {
      tenantSync: { ok: boolean; status: string };
      licenceSync: { ok: boolean; status: string; licenceKey: string | null };
    };
    assert.equal(syncJson.tenantSync.ok, true);
    assert.equal(syncJson.licenceSync.ok, true);
    assert.equal(syncJson.licenceSync.licenceKey, targetKey);

    // Feature-flag object map accepted on PUT /subscription (preserves baseline plan features)
    const objFeaturesRes = await platformCall(
      "PUT",
      "/api/v1/platform/tenants/tnt_3b474cfc-8d9/subscription",
      "platform:subscriptions:write",
      {
        planCode: "starter",
        status: "active",
        version: 10,
        features: {
          custom_branding: true,
          two_factor_authentication: false,
        },
      }
    );
    assert.equal(objFeaturesRes.status, 200);
    const objFeaturesJson = (await objFeaturesRes.json()) as {
      entitlement: { features: string[] };
    };
    assert.ok(objFeaturesJson.entitlement.features.includes("imap_smtp"));
    assert.ok(objFeaturesJson.entitlement.features.includes("custom_branding"));
    assert.ok(!objFeaturesJson.entitlement.features.includes("two_factor_authentication"));

    // Invalid features type still returns 400 and identifies the field path in `error`
    const badFeaturesRes = await platformCall(
      "PUT",
      "/api/v1/platform/tenants/tnt_3b474cfc-8d9/subscription",
      "platform:subscriptions:write",
      {
        planCode: "starter",
        status: "active",
        features: 123,
      }
    );
    assert.equal(badFeaturesRes.status, 400);
    const badFeaturesJson = (await badFeaturesRes.json()) as { error: string; code: string };
    assert.equal(badFeaturesJson.code, "VALIDATION_ERROR");
    assert.ok(badFeaturesJson.error.startsWith("features:"));

    // Wrong HTTP methods on newly added platform routes return 405 with Allow header
    const newMethodChecks: Array<{ path: string; method: string; allow: string }> = [
      { path: "/api/v1/platform/tenants/tnt_1/licence", method: "DELETE", allow: "GET, PUT" },
      { path: "/api/v1/platform/tenants/tnt_1/reconcile", method: "GET", allow: "POST" },
      { path: "/api/v1/platform/events", method: "GET", allow: "POST" },
      { path: "/api/v1/platform/licences/events", method: "GET", allow: "POST" },
    ];
    for (const check of newMethodChecks) {
      const r = await fetch(`${baseUrl}${check.path}`, { method: check.method });
      assert.equal(r.status, 405, `Expected 405 for ${check.method} ${check.path}`);
      assert.equal(r.headers.get("allow"), check.allow);
    }
  } finally {
    delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
    delete process.env.PLATFORM_ADMIN_ISSUER;
    delete process.env.PLATFORM_ADMIN_AUDIENCE;
    delete process.env.PLATFORM_API_KEY_ID;
    delete process.env.ENTITLEMENT_SIGNING_SECRET;
    server.close();
  }
});

test("GET /api/v1/platform/tenants enforces auth/scope and supports paginated auto-discovery with search and status filters", async () => {
  resetStoreForTests();
  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = await exportSPKI(publicKey);
  process.env.PLATFORM_ADMIN_ISSUER = "mailcore-super-admin";
  process.env.PLATFORM_ADMIN_AUDIENCE = "mailharbor-platform-api";
  process.env.PLATFORM_API_KEY_ID = "pk_list_test";
  process.env.ENTITLEMENT_SIGNING_SECRET = "list-secret-key-0123456789";

  const app = createApiApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function callPlatform(
    method: string,
    pathWithQuery: string,
    scope: string,
    body?: Record<string, unknown>
  ) {
    const rawBody = body ? JSON.stringify(body) : "";
    const pathname = pathWithQuery.split("?")[0];
    const token = await new SignJWT({
      scope,
      method,
      path: pathname,
      bodyHash: crypto.createHash("sha256").update(rawBody).digest("hex"),
    })
      .setProtectedHeader({ alg: "EdDSA", kid: "pk_list_test" })
      .setIssuer("mailcore-super-admin")
      .setAudience("mailharbor-platform-api")
      .setIssuedAt()
      .setExpirationTime("2m")
      .setJti(crypto.randomUUID())
      .sign(privateKey);

    return fetch(`${baseUrl}${pathWithQuery}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Platform-Key-Id": "pk_list_test",
        ...(body
          ? {
              "Content-Type": "application/json",
              "X-Idempotency-Key": crypto.randomUUID(),
            }
          : {}),
      },
      body: body ? rawBody : undefined,
    });
  }

  try {
    // 1. Unauthenticated request is rejected with 401
    const unauth = await fetch(`${baseUrl}/api/v1/platform/tenants`);
    assert.equal(unauth.status, 401);

    // 2. Wrong scope is rejected with 403
    const forbidden = await callPlatform(
      "GET",
      "/api/v1/platform/tenants",
      "platform:usage:read"
    );
    assert.equal(forbidden.status, 403);

    // 3. Provision two tenants and suspend one
    const t1 = await callPlatform(
      "POST",
      "/api/v1/platform/tenants",
      "platform:tenants:write",
      { tenantId: "tnt_alpha_01", organizationName: "Alpha Logistics" }
    );
    assert.equal(t1.status, 201);

    const t2 = await callPlatform(
      "POST",
      "/api/v1/platform/tenants",
      "platform:tenants:write",
      { tenantId: "tnt_beta_02", organizationName: "Beta Ventures" }
    );
    assert.equal(t2.status, 201);

    const suspendRes = await callPlatform(
      "PATCH",
      "/api/v1/platform/tenants/tnt_beta_02/status",
      "platform:tenants:write",
      { status: "suspended", reason: "Overdue invoice" }
    );
    assert.equal(suspendRes.status, 200);

    // 4. List all tenants with pagination
    const listAll = await callPlatform(
      "GET",
      "/api/v1/platform/tenants?limit=1&offset=0",
      "platform:tenants:read"
    );
    assert.equal(listAll.status, 200);
    const listJson = (await listAll.json()) as {
      tenants: Array<{
        tenantId: string;
        internalTenantId: string;
        name: string;
        status: string;
        subscription: { planCode: string };
        entitlement: { signature: string };
      }>;
      total: number;
      pagination: { total: number; limit: number; offset: number; hasMore: boolean };
    };
    assert.equal(listJson.total, 2);
    assert.equal(listJson.tenants.length, 1);
    assert.equal(listJson.pagination.hasMore, true);
    assert.ok(listJson.tenants[0].internalTenantId);
    assert.ok(listJson.tenants[0].entitlement.signature);
    assert.equal("passwordHash" in (listJson.tenants[0] as Record<string, unknown>), false);

    // 5. Filter by search and status
    const filtered = await callPlatform(
      "GET",
      "/api/v1/platform/tenants?search=Alpha&status=active",
      "platform:tenants:read"
    );
    assert.equal(filtered.status, 200);
    const filteredJson = (await filtered.json()) as {
      tenants: Array<{ tenantId: string; name: string }>;
      total: number;
    };
    assert.equal(filteredJson.total, 1);
    assert.equal(filteredJson.tenants[0].tenantId, "tnt_alpha_01");
    assert.equal(filteredJson.tenants[0].name, "Alpha Logistics");

    const suspendedOnly = await callPlatform(
      "GET",
      "/api/v1/platform/tenants?status=suspended",
      "platform:tenants:read"
    );
    assert.equal(suspendedOnly.status, 200);
    const suspendedJson = (await suspendedOnly.json()) as {
      tenants: Array<{ tenantId: string }>;
      total: number;
    };
    assert.equal(suspendedJson.total, 1);
    assert.equal(suspendedJson.tenants[0].tenantId, "tnt_beta_02");
  } finally {
    delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
    delete process.env.PLATFORM_ADMIN_ISSUER;
    delete process.env.PLATFORM_ADMIN_AUDIENCE;
    delete process.env.PLATFORM_API_KEY_ID;
    delete process.env.ENTITLEMENT_SIGNING_SECRET;
    server.close();
  }
});
