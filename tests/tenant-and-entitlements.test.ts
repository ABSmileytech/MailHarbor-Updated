import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import { createApiApp } from "../src/server/app.ts";
import { resetStoreForTests } from "../src/server/db/store.ts";
import { resetRateLimitsForTests } from "../src/server/security/rateLimit.ts";
import {
  computeEffectiveLicenseStatus,
  defaultGraceEndDate,
} from "../src/server/services/entitlement.ts";

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  resetStoreForTests();
  resetRateLimitsForTests();
  const app = createApiApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test("Strict tenant isolation prevents Tenant A from accessing Tenant B mailboxes or drafts", async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    // Register Tenant A
    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Alice Owner",
        email: "alice@tenanta.example",
        password: "PasswordA123",
        accountType: "business",
        workspaceName: "Tenant A Corp",
      }),
    });
    assert.equal(regA.status, 201);
    const dataA = (await regA.json()) as { sessionToken: string };

    // Register Tenant B
    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Bob Owner",
        email: "bob@tenantb.example",
        password: "PasswordB123",
        accountType: "business",
        workspaceName: "Tenant B Corp",
      }),
    });
    assert.equal(regB.status, 201);
    const dataB = (await regB.json()) as { sessionToken: string };

    // Tenant A connects a mailbox (skip live socket test against external host; use public IP)
    const mbRes = await fetch(`${baseUrl}/api/mailboxes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${dataA.sessionToken}`,
      },
      body: JSON.stringify({
        emailAddress: "info@tenanta.example",
        displayName: "Info A",
        imapHost: "93.184.216.34",
        imapPort: 993,
        imapEncryption: "ssl_tls",
        imapUsername: "info@tenanta.example",
        imapPassword: "secret-password-a",
        smtpHost: "93.184.216.34",
        smtpPort: 465,
        smtpEncryption: "ssl_tls",
        smtpUsername: "info@tenanta.example",
        smtpPassword: "secret-password-a",
        skipLiveTest: true,
      }),
    });
    assert.equal(mbRes.status, 201);
    const mbJson = (await mbRes.json()) as {
      mailbox: { id: string } & Record<string, unknown>;
    };

    // Passwords must never be returned to the frontend
    assert.equal("imapPassword" in mbJson.mailbox, false);
    assert.equal("smtpPassword" in mbJson.mailbox, false);
    assert.equal("imapCiphertext" in mbJson.mailbox, false);

    // Tenant B attempts to read Tenant A's mailbox folders & delete it
    const bList = await fetch(`${baseUrl}/api/mailboxes`, {
      headers: { Authorization: `Bearer ${dataB.sessionToken}` },
    });
    const bListJson = (await bList.json()) as { mailboxes: unknown[] };
    assert.equal(bListJson.mailboxes.length, 0);

    const bDelete = await fetch(
      `${baseUrl}/api/mailboxes/${mbJson.mailbox.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${dataB.sessionToken}` },
      }
    );
    assert.equal(bDelete.status, 404);
  } finally {
    server.close();
  }
});

test("Free tier enforces 4-mailbox limit (1 primary + 3 additional business accounts)", async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Carol Owner",
        email: "carol@company.example",
        password: "PasswordC123",
        accountType: "business",
        workspaceName: "Carol Co",
      }),
    });
    const { sessionToken } = (await reg.json()) as { sessionToken: string };

    const addresses = [
      "carol@company.example",
      "info@company.example",
      "support@company.example",
      "accounts@company.example",
    ];

    for (const addr of addresses) {
      const res = await fetch(`${baseUrl}/api/mailboxes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`,
        },
        body: JSON.stringify({
          emailAddress: addr,
          imapHost: "93.184.216.34",
          imapPort: 993,
          imapEncryption: "ssl_tls",
          imapUsername: addr,
          imapPassword: "pw",
          smtpHost: "93.184.216.34",
          smtpPort: 465,
          smtpEncryption: "ssl_tls",
          smtpUsername: addr,
          smtpPassword: "pw",
          skipLiveTest: true,
        }),
      });
      assert.equal(res.status, 201, `Expected ${addr} to succeed`);
    }

    // 5th mailbox must be rejected with MAILBOX_LIMIT_REACHED
    const blocked = await fetch(`${baseUrl}/api/mailboxes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        emailAddress: "sales@company.example",
        imapHost: "93.184.216.34",
        imapPort: 993,
        imapEncryption: "ssl_tls",
        imapUsername: "sales@company.example",
        imapPassword: "pw",
        smtpHost: "93.184.216.34",
        smtpPort: 465,
        smtpEncryption: "ssl_tls",
        smtpUsername: "sales@company.example",
        smtpPassword: "pw",
        skipLiveTest: true,
      }),
    });
    assert.equal(blocked.status, 403);
    const err = (await blocked.json()) as { code: string };
    assert.equal(err.code, "MAILBOX_LIMIT_REACHED");
  } finally {
    server.close();
  }
});

test("Entitlement grace period preserves service during temporary admin API outage", () => {
  const past = new Date(Date.now() - 60_000);
  const futureGrace = defaultGraceEndDate();
  const status = computeEffectiveLicenseStatus(
    {
      id: "e1",
      tenantId: "t1",
      planType: "free",
      maxUsers: 1,
      maxMailboxes: 4,
      maxAttachmentSizeMb: 15,
      features: [],
      licenseStatus: "active",
      sourceVersion: 1,
      verifiedAt: past,
      expiresAt: past,
      gracePeriodEndsAt: futureGrace,
      externalTenantId: null,
      licenceId: null,
      licenceKey: null,
      startsAt: null,
      renewedAt: null,
      revokedAt: null,
      revocationReason: null,
      lastSyncStatus: "never",
      lastSyncError: null,
      lastSyncedAt: null,
      lastEventId: null,
      lastEventType: null,
      authoritativeSource: "local_default",
      updatedAt: past,
    },
    "active"
  );
  assert.equal(status, "grace_period");
});
