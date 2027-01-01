import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { exportSPKI, generateKeyPair, jwtVerify, SignJWT } from "jose";
import sharp from "sharp";
import { createApiApp } from "../src/server/app.ts";
import { resetStoreForTests } from "../src/server/db/store.ts";
import { resetRateLimitsForTests } from "../src/server/security/rateLimit.ts";
import { clearPlatformKeyCache } from "../src/server/security/platformAuth.ts";
import { generateTotpCode } from "../src/server/services/totp.ts";
import { formatMboxEntry } from "../src/server/services/imapService.ts";
import { fetchMailcorePlans } from "../src/server/services/mailcoreClient.ts";

interface TestEnv {
  server: Server;
  baseUrl: string;
  upgradePlan: (
    tenantId: string,
    planType: string,
    limits: { maxUsers: number; maxMailboxes: number; sourceVersion: number }
  ) => Promise<Response>;
  cleanup: () => void;
}

async function startStage2Server(): Promise<TestEnv> {
  resetStoreForTests();
  resetRateLimitsForTests();
  clearPlatformKeyCache();

  const { publicKey, privateKey } = await generateKeyPair("EdDSA");
  process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM = await exportSPKI(publicKey);
  process.env.PLATFORM_ADMIN_ISSUER = "mailharbor-super-admin";
  process.env.PLATFORM_ADMIN_AUDIENCE = "mailharbor-client-api";

  const app = createApiApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  async function upgradePlan(
    tenantId: string,
    planType: string,
    limits: { maxUsers: number; maxMailboxes: number; sourceVersion: number }
  ) {
    const jwt = await new SignJWT({ scope: "platform:subscriptions:write" })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer("mailharbor-super-admin")
      .setAudience("mailharbor-client-api")
      .setIssuedAt()
      .setExpirationTime("2m")
      .setJti(crypto.randomUUID())
      .sign(privateKey);

    return fetch(`${baseUrl}/api/v1/platform/tenants/${tenantId}/subscription`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${jwt}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify({
        planType,
        maxUsers: limits.maxUsers,
        maxMailboxes: limits.maxMailboxes,
        maxAttachmentSizeMb: 25,
        licenseStatus: "active",
        sourceVersion: limits.sourceVersion,
      }),
    });
  }

  return {
    server,
    baseUrl,
    upgradePlan,
    cleanup: () => {
      delete process.env.PLATFORM_ADMIN_PUBLIC_KEY_PEM;
      server.close();
    },
  };
}

async function registerWorkspace(
  baseUrl: string,
  email: string,
  fullName: string,
  workspaceName: string
) {
  const res = await fetch(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      fullName,
      email,
      password: "Password123A",
      accountType: "business",
      workspaceName,
    }),
  });
  assert.equal(res.status, 201);
  return (await res.json()) as {
    sessionToken: string;
    user: { id: string; email: string };
    tenant: { id: string; name: string };
  };
}

async function connectMailbox(
  baseUrl: string,
  token: string,
  emailAddress: string
) {
  const res = await fetch(`${baseUrl}/api/mailboxes`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      emailAddress,
      displayName: emailAddress,
      imapHost: "93.184.216.34",
      imapPort: 993,
      imapEncryption: "ssl_tls",
      imapUsername: `secret-imap-${emailAddress}`,
      imapPassword: "super-secret-imap-password",
      smtpHost: "93.184.216.34",
      smtpPort: 465,
      smtpEncryption: "ssl_tls",
      smtpUsername: `secret-smtp-${emailAddress}`,
      smtpPassword: "super-secret-smtp-password",
      skipLiveTest: true,
    }),
  });
  assert.equal(res.status, 201);
  return (await res.json()) as { mailbox: { id: string; emailAddress: string } };
}

test("Profile management & internal avatar upload enforce validation and strict tenant isolation", async () => {
  const env = await startStage2Server();
  try {
    const ownerA = await registerWorkspace(
      env.baseUrl,
      "alice@profa.example",
      "Alice Alpha",
      "Alpha Ltd"
    );
    const ownerB = await registerWorkspace(
      env.baseUrl,
      "bob@profb.example",
      "Bob Beta",
      "Beta Ltd"
    );

    // Update profile fields
    const patchRes = await fetch(`${env.baseUrl}/api/profile`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${ownerA.sessionToken}`,
      },
      body: JSON.stringify({
        firstName: "Alice",
        lastName: "Johnson",
        displayName: "Alice J.",
        contactEmail: "alice.personal@example.org",
        phoneNumber: "+2348000000001",
        timezone: "Africa/Lagos",
        preferredLanguage: "en",
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchJson = (await patchRes.json()) as {
      profile: { displayName: string; timezone: string; contactEmail: string };
    };
    assert.equal(patchJson.profile.displayName, "Alice J.");
    assert.equal(patchJson.profile.timezone, "Africa/Lagos");
    assert.equal(patchJson.profile.contactEmail, "alice.personal@example.org");

    // Upload valid PNG avatar -> resized to WebP
    const pngBuffer = await sharp({
      create: {
        width: 400,
        height: 400,
        channels: 4,
        background: { r: 20, g: 120, b: 220, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const validForm = new FormData();
    validForm.append(
      "avatar",
      new Blob([new Uint8Array(pngBuffer)], { type: "image/png" }),
      "avatar.png"
    );
    const uploadRes = await fetch(`${env.baseUrl}/api/profile/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerA.sessionToken}` },
      body: validForm,
    });
    assert.equal(uploadRes.status, 200);
    const uploadJson = (await uploadRes.json()) as {
      profile: { hasAvatar: boolean; avatarUrl: string };
    };
    assert.equal(uploadJson.profile.hasAvatar, true);

    // Authenticated self fetch returns WebP bytes
    const selfAvatar = await fetch(`${env.baseUrl}/api/profile/avatar`, {
      headers: { Authorization: `Bearer ${ownerA.sessionToken}` },
    });
    assert.equal(selfAvatar.status, 200);
    assert.equal(selfAvatar.headers.get("content-type"), "image/webp");
    const webpMeta = await sharp(Buffer.from(await selfAvatar.arrayBuffer())).metadata();
    assert.equal(webpMeta.width, 256);
    assert.equal(webpMeta.height, 256);

    // Unauthenticated avatar fetch rejected
    const unauth = await fetch(
      `${env.baseUrl}/api/profile/avatar/${ownerA.user.id}`
    );
    assert.equal(unauth.status, 401);

    // Cross-tenant avatar fetch returns 404
    const crossTenant = await fetch(
      `${env.baseUrl}/api/profile/avatar/${ownerA.user.id}`,
      { headers: { Authorization: `Bearer ${ownerB.sessionToken}` } }
    );
    assert.equal(crossTenant.status, 404);

    // Invalid file bytes disguised as PNG are rejected
    const badForm = new FormData();
    badForm.append(
      "avatar",
      new Blob(["<script>alert(1)</script>"], { type: "image/png" }),
      "fake.png"
    );
    const badUpload = await fetch(`${env.baseUrl}/api/profile/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ownerA.sessionToken}` },
      body: badForm,
    });
    assert.equal(badUpload.status >= 400 && badUpload.status < 500, true);
  } finally {
    env.cleanup();
  }
});

test("Signatures sanitize HTML and enforce multiple_signatures entitlement with downgrade preservation", async () => {
  const env = await startStage2Server();
  try {
    const owner = await registerWorkspace(
      env.baseUrl,
      "sig@company.example",
      "Sig Owner",
      "Sig Co"
    );

    // First signature allowed on Free; malicious HTML stripped
    const s1 = await fetch(`${env.baseUrl}/api/signatures`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        name: "Primary",
        htmlContent:
          '<p>Best regards, <strong>Sig</strong></p><script>alert(1)</script><a href="javascript:evil()" onclick="steal()">Link</a>',
        isDefault: true,
      }),
    });
    assert.equal(s1.status, 201);
    const s1Json = (await s1.json()) as { signature: { id: string; htmlContent: string } };
    assert.equal(s1Json.signature.htmlContent.includes("<script"), false);
    assert.equal(s1Json.signature.htmlContent.includes("javascript:"), false);
    assert.equal(s1Json.signature.htmlContent.includes("onclick"), false);
    assert.equal(s1Json.signature.htmlContent.includes("<strong>Sig</strong>"), true);

    // Second signature blocked on Free
    const blocked = await fetch(`${env.baseUrl}/api/signatures`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        name: "Secondary",
        fullName: "Sig Owner",
        company: "Sig Co",
        useStructuredFields: true,
      }),
    });
    assert.equal(blocked.status, 403);
    const blockedErr = (await blocked.json()) as { code: string };
    assert.equal(blockedErr.code, "FEATURE_NOT_ENTITLED");

    // Upgrade to Starter -> second signature succeeds
    const up = await env.upgradePlan(owner.tenant.id, "starter", {
      maxUsers: 1,
      maxMailboxes: 5,
      sourceVersion: 2,
    });
    assert.equal(up.status, 200);

    const s2 = await fetch(`${env.baseUrl}/api/signatures`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        name: "Support Reply",
        fullName: "Sig Support",
        jobTitle: "Customer Success",
        company: "Sig Co",
        useStructuredFields: true,
        isDefaultReply: true,
      }),
    });
    assert.equal(s2.status, 201);

    // Downgrade back to Free -> both existing signatures remain preserved
    const down = await env.upgradePlan(owner.tenant.id, "free", {
      maxUsers: 1,
      maxMailboxes: 4,
      sourceVersion: 3,
    });
    assert.equal(down.status, 200);

    const listRes = await fetch(`${env.baseUrl}/api/signatures`, {
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { signatures: unknown[] };
    assert.equal(listJson.signatures.length, 2);
  } finally {
    env.cleanup();
  }
});

test("Contacts CRUD, suggestions, CSV import preview/commit, and preferences persistence", async () => {
  const env = await startStage2Server();
  try {
    const owner = await registerWorkspace(
      env.baseUrl,
      "contacts@company.example",
      "Con Owner",
      "Con Co"
    );

    // Default notification preferences hide sensitive previews
    const notifPrefs = await fetch(`${env.baseUrl}/api/preferences/notifications`, {
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(notifPrefs.status, 200);
    const notifJson = (await notifPrefs.json()) as {
      notificationPreferences: { includeSensitivePreview: boolean };
    };
    assert.equal(notifJson.notificationPreferences.includeSensitivePreview, false);

    // Update theme preference
    const prefUpdate = await fetch(`${env.baseUrl}/api/preferences`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ theme: "dark", dateFormat: "DD/MM/YYYY" }),
    });
    assert.equal(prefUpdate.status, 200);
    const prefJson = (await prefUpdate.json()) as {
      preferences: { theme: string; dateFormat: string };
    };
    assert.equal(prefJson.preferences.theme, "dark");
    assert.equal(prefJson.preferences.dateFormat, "DD/MM/YYYY");

    // Create group and contact
    const grpRes = await fetch(`${env.baseUrl}/api/contacts/groups`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ name: "VIP Clients" }),
    });
    assert.equal(grpRes.status, 201);
    const grpJson = (await grpRes.json()) as { group: { id: string } };

    const cRes = await fetch(`${env.baseUrl}/api/contacts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        firstName: "Jane",
        lastName: "Doe",
        emailAddress: "jane@client.example",
        company: "Client Corp",
        groupId: grpJson.group.id,
        isFavorite: true,
      }),
    });
    assert.equal(cRes.status, 201);

    // Suggestions autocomplete returns contact
    const sugRes = await fetch(`${env.baseUrl}/api/contacts/suggestions?q=jane`, {
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(sugRes.status, 200);
    const sugJson = (await sugRes.json()) as { suggestions: { email: string }[] };
    assert.equal(sugJson.suggestions.length, 1);
    assert.equal(sugJson.suggestions[0].email, "jane@client.example");

    // CSV template download works
    const tplRes = await fetch(`${env.baseUrl}/api/contacts/import/template`, {
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(tplRes.status, 200);
    const tplText = await tplRes.text();
    assert.equal(tplText.includes("email"), true);

    // CSV import gated on Free
    const csvText = [
      "first_name,last_name,email,company",
      "Jane,Duplicate,jane@client.example,Client Corp",
      "Mark,Valid,mark@partner.example,Partner Inc",
      "Bad,Email,not-an-email,Bad Co",
      "Mark,DupInFile,mark@partner.example,Partner Inc",
    ].join("\n");

    const freePreview = await fetch(`${env.baseUrl}/api/contacts/import/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ csvText }),
    });
    assert.equal(freePreview.status, 403);

    // Upgrade to Starter -> preview detects valid/duplicate/invalid
    await env.upgradePlan(owner.tenant.id, "starter", {
      maxUsers: 1,
      maxMailboxes: 5,
      sourceVersion: 2,
    });

    const previewRes = await fetch(`${env.baseUrl}/api/contacts/import/preview`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ csvText }),
    });
    assert.equal(previewRes.status, 200);
    const previewJson = (await previewRes.json()) as {
      preview: {
        validCount: number;
        duplicateCount: number;
        invalidCount: number;
        rows: Array<{
          valid: boolean;
          duplicateReason: "existing" | "in_file" | null;
          firstName: string;
          lastName: string;
          email: string;
        }>;
      };
    };
    assert.equal(previewJson.preview.validCount, 1);
    assert.equal(previewJson.preview.duplicateCount, 2);
    assert.equal(previewJson.preview.invalidCount, 1);

    // Commit valid non-duplicate row
    const validRows = previewJson.preview.rows.filter(
      (r) => r.valid && !r.duplicateReason
    );
    const commitRes = await fetch(`${env.baseUrl}/api/contacts/import/commit`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ rows: validRows, skipDuplicates: true }),
    });
    assert.equal(commitRes.status, 200);
    const commitJson = (await commitRes.json()) as { importedCount: number };
    assert.equal(commitJson.importedCount, 1);
  } finally {
    env.cleanup();
  }
});

test("TOTP 2FA works on Free and all tiers, challenges login, accepts single-use recovery code, and allows disable", async () => {
  const env = await startStage2Server();
  try {
    const owner = await registerWorkspace(
      env.baseUrl,
      "sec@company.example",
      "Sec Owner",
      "Sec Co"
    );

    // Available immediately on Free tier (returns QR code + manual authentication key)
    const setupRes = await fetch(`${env.baseUrl}/api/2fa/setup`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(setupRes.status, 200);
    const setupJson = (await setupRes.json()) as {
      secret: string;
      qrCodeDataUrl: string;
      otpAuthUri: string;
    };
    assert.equal(setupJson.qrCodeDataUrl.startsWith("data:image/png;base64,"), true);
    assert.equal(setupJson.otpAuthUri.startsWith("otpauth://totp/"), true);

    const enableRes = await fetch(`${env.baseUrl}/api/2fa/enable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ code: generateTotpCode(setupJson.secret) }),
    });
    assert.equal(enableRes.status, 200);
    const enableJson = (await enableRes.json()) as { recoveryCodes: string[] };
    assert.equal(enableJson.recoveryCodes.length, 10);

    // Login triggers 2FA challenge
    const loginRes = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "sec@company.example",
        password: "Password123A",
      }),
    });
    assert.equal(loginRes.status, 200);
    const loginJson = (await loginRes.json()) as {
      requiresTwoFactor: boolean;
      challengeToken: string;
    };
    assert.equal(loginJson.requiresTwoFactor, true);
    assert.ok(loginJson.challengeToken);

    // Complete login with recovery code
    const recovery = enableJson.recoveryCodes[0];
    const verifyRecovery = await fetch(`${env.baseUrl}/api/auth/login/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeToken: loginJson.challengeToken,
        code: recovery,
      }),
    });
    assert.equal(verifyRecovery.status, 200);
    const verifiedJson = (await verifyRecovery.json()) as { sessionToken: string };
    assert.ok(verifiedJson.sessionToken);

    // Reusing the same recovery code on a new challenge fails
    const login2 = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "sec@company.example",
        password: "Password123A",
      }),
    });
    const login2Json = (await login2.json()) as { challengeToken: string };
    const reuse = await fetch(`${env.baseUrl}/api/auth/login/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeToken: login2Json.challengeToken,
        code: recovery,
      }),
    });
    assert.equal(reuse.status, 401);

    // Valid TOTP succeeds with a fresh login challenge (previous challenge was single-use)
    const login3 = await fetch(`${env.baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "sec@company.example",
        password: "Password123A",
      }),
    });
    const login3Json = (await login3.json()) as { challengeToken: string };
    const validTotpLogin = await fetch(`${env.baseUrl}/api/auth/login/2fa`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        challengeToken: login3Json.challengeToken,
        code: generateTotpCode(setupJson.secret),
      }),
    });
    assert.equal(validTotpLogin.status, 200);

    // Downgrade to Free -> user can still disable 2FA with step-up password + TOTP
    await env.upgradePlan(owner.tenant.id, "free", {
      maxUsers: 1,
      maxMailboxes: 4,
      sourceVersion: 3,
    });

    const disableWrongPw = await fetch(`${env.baseUrl}/api/2fa/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        password: "WrongPassword1",
        code: generateTotpCode(setupJson.secret),
      }),
    });
    assert.equal(disableWrongPw.status, 401);

    const disableOk = await fetch(`${env.baseUrl}/api/2fa/disable`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        password: "Password123A",
        code: generateTotpCode(setupJson.secret),
      }),
    });
    assert.equal(disableOk.status, 200);
  } finally {
    env.cleanup();
  }
});

test("Business workspace invitations, RBAC, mailbox assignments, and credential masking", async () => {
  const env = await startStage2Server();
  try {
    const owner = await registerWorkspace(
      env.baseUrl,
      "boss@biz.example",
      "Biz Owner",
      "Biz Corp"
    );

    const mbInfo = await connectMailbox(env.baseUrl, owner.sessionToken, "info@biz.example");
    await connectMailbox(env.baseUrl, owner.sessionToken, "accounts@biz.example");

    // Invitations gated on Free
    const freeInvite = await fetch(`${env.baseUrl}/api/workspace/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ email: "member@biz.example", role: "member" }),
    });
    assert.equal(freeInvite.status, 403);

    // Upgrade to Professional (3 users, 10 mailboxes)
    await env.upgradePlan(owner.tenant.id, "professional", {
      maxUsers: 3,
      maxMailboxes: 10,
      sourceVersion: 2,
    });

    // Invite member with only info@biz.example assigned (canView + canRead, NO canSend)
    const invRes = await fetch(`${env.baseUrl}/api/workspace/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        email: "member@biz.example",
        role: "member",
        assignedMailboxes: [
          {
            emailAccountId: mbInfo.mailbox.id,
            canView: true,
            canRead: true,
            canSend: false,
            canManageFolders: false,
          },
        ],
      }),
    });
    assert.equal(invRes.status, 201);
    const invJson = (await invRes.json()) as {
      invitation: { id: string };
      inviteToken: string;
    };

    // Inspect invitation
    const inspectRes = await fetch(`${env.baseUrl}/api/auth/invitations/inspect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: invJson.inviteToken }),
    });
    assert.equal(inspectRes.status, 200);
    const inspectJson = (await inspectRes.json()) as {
      invitation: { email: string; role: string; workspaceName: string };
    };
    assert.equal(inspectJson.invitation.email, "member@biz.example");
    assert.equal(inspectJson.invitation.role, "member");
    assert.equal(inspectJson.invitation.workspaceName, "Biz Corp");

    // Accept invitation
    const acceptRes = await fetch(`${env.baseUrl}/api/auth/invitations/accept`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: invJson.inviteToken,
        fullName: "Team Member",
        password: "MemberPass123",
      }),
    });
    assert.equal(acceptRes.status, 201);
    const member = (await acceptRes.json()) as {
      sessionToken: string;
      user: { id: string; role: string };
    };
    assert.equal(member.user.role, "member");

    // Member sees only assigned mailbox with IMAP/SMTP host & username masked
    const mbList = await fetch(`${env.baseUrl}/api/mailboxes`, {
      headers: { Authorization: `Bearer ${member.sessionToken}` },
    });
    assert.equal(mbList.status, 200);
    const mbListJson = (await mbList.json()) as {
      mailboxes: Array<{
        id: string;
        emailAddress: string;
        imapHost: string;
        imapUsername: string;
        smtpHost: string;
        smtpUsername: string;
      }>;
    };
    assert.equal(mbListJson.mailboxes.length, 1);
    assert.equal(mbListJson.mailboxes[0].emailAddress, "info@biz.example");
    assert.equal(mbListJson.mailboxes[0].imapHost, "");
    assert.equal(mbListJson.mailboxes[0].imapUsername, "");
    assert.equal(mbListJson.mailboxes[0].smtpHost, "");
    assert.equal(mbListJson.mailboxes[0].smtpUsername, "");

    // Member blocked from admin endpoints and connecting mailboxes
    assert.equal(
      (
        await fetch(`${env.baseUrl}/api/workspace/members`, {
          headers: { Authorization: `Bearer ${member.sessionToken}` },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${env.baseUrl}/api/workspace/invitations`, {
          headers: { Authorization: `Bearer ${member.sessionToken}` },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${env.baseUrl}/api/workspace/assignments`, {
          headers: { Authorization: `Bearer ${member.sessionToken}` },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${env.baseUrl}/api/workspace/members/${member.user.id}/role`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${member.sessionToken}`,
          },
          body: JSON.stringify({ role: "admin" }),
        })
      ).status,
      403
    );
    assert.equal(
      (
        await fetch(`${env.baseUrl}/api/mailboxes`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${member.sessionToken}`,
          },
          body: JSON.stringify({ emailAddress: "rogue@biz.example" }),
        })
      ).status,
      403
    );

    // Member without canSend cannot create draft for assigned mailbox
    const draftBlocked = await fetch(`${env.baseUrl}/api/drafts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${member.sessionToken}`,
      },
      body: JSON.stringify({
        emailAccountId: mbInfo.mailbox.id,
        toAddresses: ["x@y.example"],
        subject: "Unauthorized send",
        bodyText: "Should be blocked",
      }),
    });
    assert.equal(draftBlocked.status, 403);

    // Revoke another invitation frees seat
    const inv2 = await fetch(`${env.baseUrl}/api/workspace/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ email: "second@biz.example", role: "member" }),
    });
    assert.equal(inv2.status, 201);
    const inv2Json = (await inv2.json()) as { invitation: { id: string } };

    // 4th seat blocked (owner + member + pending second = 3/3)
    const seatBlocked = await fetch(`${env.baseUrl}/api/workspace/invitations`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ email: "third@biz.example", role: "member" }),
    });
    assert.equal(seatBlocked.status, 403);
    assert.equal(((await seatBlocked.json()) as { code: string }).code, "USER_LIMIT_REACHED");

    // Revoke pending invite -> succeeds
    const revokeRes = await fetch(
      `${env.baseUrl}/api/workspace/invitations/${inv2Json.invitation.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.sessionToken}` },
      }
    );
    assert.equal(revokeRes.status, 200);

    // Remove member -> member's session immediately invalidated
    const removeRes = await fetch(
      `${env.baseUrl}/api/workspace/members/${member.user.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${owner.sessionToken}` },
      }
    );
    assert.equal(removeRes.status, 200);

    const afterRemoval = await fetch(`${env.baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${member.sessionToken}` },
    });
    assert.equal(afterRemoval.status, 401);
  } finally {
    env.cleanup();
  }
});

test("Contacts CSV export neutralizes formulas, mbox formatter escapes From lines, and plans sync/change endpoints enforce configuration", async () => {
  const env = await startStage2Server();
  try {
    const owner = await registerWorkspace(
      env.baseUrl,
      "export@company.example",
      "Export Owner",
      "Export Co"
    );

    const addRes = await fetch(`${env.baseUrl}/api/contacts`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({
        firstName: "=CMD('calc')",
        lastName: "Tester",
        emailAddress: "csv-test@example.com",
        company: "Acme, Inc.",
        notes: "Quoted \"note\"",
        isFavorite: true,
      }),
    });
    assert.equal(addRes.status, 201);

    const exportRes = await fetch(`${env.baseUrl}/api/contacts/export`, {
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(exportRes.status, 200);
    assert.ok((exportRes.headers.get("content-type") || "").includes("text/csv"));
    assert.equal(exportRes.headers.get("x-content-type-options"), "nosniff");
    const csv = await exportRes.text();
    assert.ok(csv.startsWith("first_name,last_name,email,phone,company,job_title,notes,group,favorite"));
    assert.ok(csv.includes("\"'=CMD('calc')\""));
    assert.ok(csv.includes("\"csv-test@example.com\""));
    assert.ok(csv.includes("\"Quoted \"\"note\"\"\""));

    // Verify mboxrd formatting & CRLF header sanitization
    const mbox = formatMboxEntry(
      "Subject: Hello\n\nFrom the desk of Ada\n>From earlier\nLine 3",
      "ada@example.com\r\nBcc: evil@example.com",
      "2027-01-01T12:00:00.000Z"
    );
    const firstLine = mbox.split("\r\n")[0];
    assert.ok(firstLine.startsWith("From ada@example.comBcc:evil@example.com "));
    assert.ok(mbox.includes("\r\n>From the desk of Ada\r\n"));
    assert.ok(mbox.includes("\r\n>>From earlier\r\n"));

    // Plans endpoint returns sorted catalog with sync metadata
    const plansRes = await fetch(`${env.baseUrl}/api/workspace/plans`, {
      headers: { Authorization: `Bearer ${owner.sessionToken}` },
    });
    assert.equal(plansRes.status, 200);
    const plansJson = (await plansRes.json()) as {
      plans: Array<{ planType: string }>;
      source: string;
    };
    assert.ok(plansJson.plans.length >= 4);
    assert.equal(plansJson.plans[0].planType, "free");

    // Plan change fails clearly when Mailcore pull API is not configured (never fakes unpaid upgrade)
    const changeRes = await fetch(`${env.baseUrl}/api/workspace/plans/change`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${owner.sessionToken}`,
      },
      body: JSON.stringify({ targetPlan: "starter" }),
    });
    assert.equal(changeRes.status, 409);
    const changeJson = (await changeRes.json()) as { code: string; action: string };
    assert.equal(changeJson.code, "MAILCORE_NOT_CONFIGURED");
    assert.equal(changeJson.action, "upgrade");
  } finally {
    env.cleanup();
  }
});

test("Outbound Mailcore signing auto-detects Ed25519 (EdDSA), RSA (RS256), and EC P-256 (ES256) keys and rejects public keys", async () => {
  const prevUrl = process.env.MAILCORE_API_BASE_URL;
  const prevKey = process.env.MAILHARBOR_PRIVATE_KEY_PEM;

  const keyCases = [
    {
      label: "ed25519-pkcs8",
      alg: "EdDSA",
      pair: crypto.generateKeyPairSync("ed25519"),
      format: "pkcs8" as const,
      quoteAndEscape: true,
    },
    {
      label: "rsa-pkcs8",
      alg: "RS256",
      pair: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }),
      format: "pkcs8" as const,
      quoteAndEscape: false,
    },
    {
      label: "rsa-pkcs1",
      alg: "RS256",
      pair: crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }),
      format: "pkcs1" as const,
      quoteAndEscape: false,
    },
    {
      label: "ec-p256-sec1",
      alg: "ES256",
      pair: crypto.generateKeyPairSync("ec", { namedCurve: "P-256" }),
      format: "sec1" as const,
      quoteAndEscape: true,
    },
  ];

  let activePublicKey: crypto.KeyObject | null = null;
  let activeExpectedAlg = "";

  const mockMailcore = createServer(async (req, res) => {
    try {
      const authHeader = req.headers.authorization || "";
      assert.ok(authHeader.startsWith("Bearer "));
      const token = authHeader.slice(7);
      assert.ok(activePublicKey);
      const verified = await jwtVerify(token, activePublicKey, {
        algorithms: [activeExpectedAlg],
      });
      assert.equal(verified.protectedHeader.alg, activeExpectedAlg);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          plans: [
            { planType: "free", name: "Free", priceMonthlyNgn: 0, maxMailboxes: 4, maxUsers: 1 },
            { planType: "starter", name: "Starter", priceMonthlyNgn: 15000, maxMailboxes: 10, maxUsers: 3 },
          ],
        })
      );
    } catch (err) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : "bad token" }));
    }
  });

  await new Promise<void>((resolve) => mockMailcore.listen(0, "127.0.0.1", resolve));
  const addr = mockMailcore.address();
  assert.ok(addr && typeof addr === "object");
  process.env.MAILCORE_API_BASE_URL = `http://127.0.0.1:${addr.port}/api/v1/platform`;

  try {
    for (const tc of keyCases) {
      activePublicKey = tc.pair.publicKey;
      activeExpectedAlg = tc.alg;
      let pem = tc.pair.privateKey.export({ type: tc.format, format: "pem" }).toString();
      if (tc.quoteAndEscape) {
        pem = `"${pem.replace(/\n/g, "\\n")}"`;
      }
      process.env.MAILHARBOR_PRIVATE_KEY_PEM = pem;
      const result = await fetchMailcorePlans();
      assert.equal(result.ok, true, `Expected ${tc.label} to succeed: ${result.error || ""}`);
      assert.equal(result.plans?.length, 2);
    }

    // Accidental public key in MAILHARBOR_PRIVATE_KEY_PEM gives a clear message
    process.env.MAILHARBOR_PRIVATE_KEY_PEM = keyCases[0].pair.publicKey
      .export({ type: "spki", format: "pem" })
      .toString();
    const pubErr = await fetchMailcorePlans();
    assert.equal(pubErr.ok, false);
    assert.match(pubErr.error || "", /public key/i);
  } finally {
    await new Promise<void>((resolve) => mockMailcore.close(() => resolve()));
    if (prevUrl === undefined) delete process.env.MAILCORE_API_BASE_URL;
    else process.env.MAILCORE_API_BASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.MAILHARBOR_PRIVATE_KEY_PEM;
    else process.env.MAILHARBOR_PRIVATE_KEY_PEM = prevKey;
  }
});

test("fetchMailcorePlans normalizes nested snake_case arrays, object maps, and reports non-JSON or unrecognized responses clearly", async () => {
  const prevUrl = process.env.MAILCORE_API_BASE_URL;
  const prevKey = process.env.MAILHARBOR_PRIVATE_KEY_PEM;
  const pair = crypto.generateKeyPairSync("ed25519");
  process.env.MAILHARBOR_PRIVATE_KEY_PEM = pair.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();

  let responder: () => { status: number; contentType: string; body: string } = () => ({
    status: 200,
    contentType: "application/json",
    body: "{}",
  });

  const mockMailcore = createServer((_req, res) => {
    const out = responder();
    res.writeHead(out.status, { "Content-Type": out.contentType });
    res.end(out.body);
  });

  await new Promise<void>((resolve) => mockMailcore.listen(0, "127.0.0.1", resolve));
  const addr = mockMailcore.address();
  assert.ok(addr && typeof addr === "object");
  process.env.MAILCORE_API_BASE_URL = `http://127.0.0.1:${addr.port}/api/v1/platform`;

  try {
    // 1. Nested data.plans with snake_case fields & limits object
    responder = () => ({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          plans: [
            {
              plan_code: "starter",
              display_name: "Starter Plan",
              price_monthly_ngn: 20000,
              currency_code: "NGN",
              billing_interval: "month",
              limits: { max_mailboxes: 12, max_users: 4 },
              features: { two_factor_authentication: true },
            },
          ],
        },
      }),
    });
    const snakeRes = await fetchMailcorePlans();
    assert.equal(snakeRes.ok, true);
    assert.equal(snakeRes.plans?.[0].planType, "starter");
    assert.equal(snakeRes.plans?.[0].name, "Starter Plan");
    assert.equal(snakeRes.plans?.[0].priceMonthlyNgn, 20000);
    assert.equal(snakeRes.plans?.[0].maxMailboxes, 12);
    assert.equal(snakeRes.plans?.[0].maxUsers, 4);

    // 2. Keyed object map { plans: { free: {...}, pro: {...} } }
    responder = () => ({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        plans: {
          free: { name: "Free", price: 0, max_mailboxes: 4, max_users: 1 },
          pro: { name: "Pro", price: 45000, currency: "NGN", max_mailboxes: 25, max_users: 10 },
        },
      }),
    });
    const mapRes = await fetchMailcorePlans();
    assert.equal(mapRes.ok, true);
    assert.equal(mapRes.plans?.length, 2);
    assert.equal(mapRes.plans?.[0].planType, "free");
    assert.equal(mapRes.plans?.[1].priceMonthlyNgn, 45000);

    // 3. Non-JSON HTML fallback reports clear hint
    responder = () => ({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: "<!doctype html><html><body>SPA</body></html>",
    });
    const htmlRes = await fetchMailcorePlans();
    assert.equal(htmlRes.ok, false);
    assert.match(htmlRes.error || "", /non-JSON/i);

    // 4. Unrecognized JSON wrapper reports top-level key names
    responder = () => ({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ customCatalog: { foo: "bar" } }),
    });
    const unknownRes = await fetchMailcorePlans();
    assert.equal(unknownRes.ok, false);
    assert.match(unknownRes.error || "", /customCatalog/);
  } finally {
    await new Promise<void>((resolve) => mockMailcore.close(() => resolve()));
    if (prevUrl === undefined) delete process.env.MAILCORE_API_BASE_URL;
    else process.env.MAILCORE_API_BASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.MAILHARBOR_PRIVATE_KEY_PEM;
    else process.env.MAILHARBOR_PRIVATE_KEY_PEM = prevKey;
  }
});
