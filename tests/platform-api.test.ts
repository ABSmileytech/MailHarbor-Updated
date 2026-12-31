import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { createApiApp } from "../src/server/app.ts";
import { resetStoreForTests } from "../src/server/db/store.ts";
import { clearPlatformKeyCache } from "../src/server/security/platformAuth.ts";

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
    // 1. Health check works without auth
    const health = await fetch(`${baseUrl}/api/v1/platform/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as { apiVersion: string };
    assert.equal(healthJson.apiVersion, "v1");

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
