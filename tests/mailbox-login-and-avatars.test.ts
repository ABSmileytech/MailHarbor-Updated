import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import type { Server } from "node:http";
import { createApiApp } from "../src/server/app.ts";
import { resetStoreForTests } from "../src/server/db/store.ts";
import { resetRateLimitsForTests } from "../src/server/security/rateLimit.ts";

// Minimal valid 1x1 PNG buffer
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function startMockSmtpServer(): Promise<{
  server: net.Server;
  port: number;
  receivedData: string[];
}> {
  const receivedData: string[] = [];
  const server = net.createServer((socket) => {
    let inData = false;
    let buffer = "";
    socket.write("220 mock.smtp.local ESMTP Ready\r\n");

    socket.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (inData) {
        buffer += text;
        if (buffer.includes("\r\n.\r\n")) {
          receivedData.push(buffer);
          buffer = "";
          inData = false;
          socket.write("250 2.0.0 OK queued\r\n");
        }
        return;
      }

      const lines = text.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-mock.smtp.local\r\n250 AUTH PLAIN LOGIN\r\n");
        } else if (upper.startsWith("AUTH PLAIN")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          socket.write("250 2.1.5 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  return { server, port, receivedData };
}

async function startTestServer(): Promise<{ server: Server; baseUrl: string }> {
  resetStoreForTests();
  resetRateLimitsForTests();
  const app = createApiApp();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address() as { port: number };
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test("Direct mailbox login enforces strict mailbox scope, workspaceSlug disambiguation, and instant revocation", async () => {
  const { server, baseUrl } = await startTestServer();
  try {
    // 1. Register Org A
    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Org A Admin",
        email: "admin@orga.example",
        password: "PasswordA123",
        accountType: "business",
        workspaceName: "Org A",
      }),
    });
    assert.equal(regA.status, 201);
    const orgA = (await regA.json()) as {
      sessionToken: string;
      tenant: { slug: string };
    };

    // Connect mailbox A (login enabled) and mailbox B (no login)
    const connectMb = async (
      token: string,
      emailAddress: string,
      displayName: string,
      loginEnabled: boolean,
      webmailPassword?: string
    ) => {
      const res = await fetch(`${baseUrl}/api/mailboxes`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          emailAddress,
          displayName,
          imapHost: "93.184.216.34",
          imapPort: 993,
          imapEncryption: "ssl_tls",
          imapUsername: emailAddress,
          imapPassword: "imap-secret-password",
          smtpHost: "93.184.216.34",
          smtpPort: 465,
          smtpEncryption: "ssl_tls",
          smtpUsername: emailAddress,
          smtpPassword: "smtp-secret-password",
          webmailLoginEnabled: loginEnabled,
          webmailPassword,
          skipLiveTest: true,
        }),
      });
      assert.equal(res.status, 201);
      return (await res.json()) as {
        mailbox: { id: string; webmailLoginEnabled: boolean; hasWebmailPassword: boolean } & Record<string, unknown>;
      };
    };

    const mbA = await connectMb(
      orgA.sessionToken,
      "support@shared.example",
      "Org A Support",
      true,
      "StaffPass1!"
    );
    const mbB = await connectMb(
      orgA.sessionToken,
      "finance@orga.example",
      "Org A Finance",
      false
    );

    // Ensure hash is never exposed
    assert.equal("webmailPasswordHash" in mbA.mailbox, false);
    assert.equal(mbA.mailbox.webmailLoginEnabled, true);
    assert.equal(mbA.mailbox.hasWebmailPassword, true);

    // 2. Direct mailbox login succeeds with mailbox-scoped session
    const mbLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "support@shared.example",
        password: "StaffPass1!",
        loginAs: "mailbox",
      }),
    });
    assert.equal(mbLogin.status, 200);
    const staffSession = (await mbLogin.json()) as {
      sessionToken: string;
      sessionScope: string;
      scopedMailboxId: string;
    };
    assert.equal(staffSession.sessionScope, "mailbox");
    assert.equal(staffSession.scopedMailboxId, mbA.mailbox.id);

    const staffHeaders = {
      Authorization: `Bearer ${staffSession.sessionToken}`,
      "Content-Type": "application/json",
    };

    // Can list ONLY mailbox A
    const listRes = await fetch(`${baseUrl}/api/mailboxes`, {
      headers: staffHeaders,
    });
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as { mailboxes: Array<{ id: string }> };
    assert.equal(listJson.mailboxes.length, 1);
    assert.equal(listJson.mailboxes[0].id, mbA.mailbox.id);

    // Can update own displayName
    const patchSelf = await fetch(`${baseUrl}/api/mailboxes/${mbA.mailbox.id}`, {
      method: "PATCH",
      headers: staffHeaders,
      body: JSON.stringify({
        displayName: "Org A Helpdesk",
        includeAvatarSignature: false,
      }),
    });
    assert.equal(patchSelf.status, 200);
    const patchSelfJson = (await patchSelf.json()) as {
      mailbox: { displayName: string; includeAvatarSignature: boolean };
    };
    assert.equal(patchSelfJson.mailbox.displayName, "Org A Helpdesk");
    assert.equal(patchSelfJson.mailbox.includeAvatarSignature, false);

    // Blocked (403) from mailbox B, connect, delete, workspace overview, and org sessions
    const bMessages = await fetch(`${baseUrl}/api/messages/${mbB.mailbox.id}`, {
      headers: staffHeaders,
    });
    assert.equal(bMessages.status, 403);

    const bDraft = await fetch(`${baseUrl}/api/drafts`, {
      method: "POST",
      headers: staffHeaders,
      body: JSON.stringify({
        emailAccountId: mbB.mailbox.id,
        toAddresses: ["x@y.example"],
        subject: "Unauthorized",
      }),
    });
    assert.equal(bDraft.status, 403);

    const connectAttempt = await fetch(`${baseUrl}/api/mailboxes`, {
      method: "POST",
      headers: staffHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(connectAttempt.status, 403);

    const deleteAttempt = await fetch(`${baseUrl}/api/mailboxes/${mbA.mailbox.id}`, {
      method: "DELETE",
      headers: staffHeaders,
    });
    assert.equal(deleteAttempt.status, 403);

    const overviewAttempt = await fetch(`${baseUrl}/api/workspace/overview`, {
      headers: staffHeaders,
    });
    assert.equal(overviewAttempt.status, 403);

    const sessionsAttempt = await fetch(`${baseUrl}/api/auth/sessions`, {
      headers: staffHeaders,
    });
    assert.equal(sessionsAttempt.status, 403);

    // 3. Register Org B with the same mailbox email to verify workspaceSlug disambiguation
    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Org B Admin",
        email: "admin@orgb.example",
        password: "PasswordB123",
        accountType: "business",
        workspaceName: "Org B",
      }),
    });
    assert.equal(regB.status, 201);
    const orgB = (await regB.json()) as {
      sessionToken: string;
      tenant: { slug: string };
    };
    const mbOrgB = await connectMb(
      orgB.sessionToken,
      "support@shared.example",
      "Org B Support",
      true,
      "OrgBPass2!"
    );

    // Ambiguous without workspaceSlug -> 409
    const ambiguous = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "support@shared.example",
        password: "OrgBPass2!",
        loginAs: "mailbox",
      }),
    });
    assert.equal(ambiguous.status, 409);

    // Succeeds with workspaceSlug
    const disambiguated = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "support@shared.example",
        password: "OrgBPass2!",
        loginAs: "mailbox",
        workspaceSlug: orgB.tenant.slug,
      }),
    });
    assert.equal(disambiguated.status, 200);
    const orgBStaff = (await disambiguated.json()) as { scopedMailboxId: string };
    assert.equal(orgBStaff.scopedMailboxId, mbOrgB.mailbox.id);

    // 4. Rotating password immediately revokes Org A's active mailbox session
    const rotate = await fetch(`${baseUrl}/api/mailboxes/${mbA.mailbox.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${orgA.sessionToken}`,
      },
      body: JSON.stringify({ webmailPassword: "NewStaffPass9!" }),
    });
    assert.equal(rotate.status, 200);

    const afterRotate = await fetch(`${baseUrl}/api/mailboxes`, {
      headers: staffHeaders,
    });
    assert.equal(afterRotate.status, 401);

    // Re-login with new password succeeds, then disabling login revokes it again
    const relogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "support@shared.example",
        password: "NewStaffPass9!",
        loginAs: "mailbox",
        workspaceSlug: orgA.tenant.slug,
      }),
    });
    assert.equal(relogin.status, 200);
    const reloginJson = (await relogin.json()) as { sessionToken: string };

    const disable = await fetch(`${baseUrl}/api/mailboxes/${mbA.mailbox.id}`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${orgA.sessionToken}`,
      },
      body: JSON.stringify({ webmailLoginEnabled: false }),
    });
    assert.equal(disable.status, 200);

    const afterDisable = await fetch(`${baseUrl}/api/mailboxes`, {
      headers: { Authorization: `Bearer ${reloginJson.sessionToken}` },
    });
    assert.equal(afterDisable.status, 401);
  } finally {
    server.close();
  }
});

test("Avatar upload validates image magic bytes, serves public image safely, and embeds inline CID signature in sent mail", async () => {
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";
  const smtp = await startMockSmtpServer();
  const { server, baseUrl } = await startTestServer();
  const prevAppUrl = process.env.APP_URL;
  const prevVercelProdUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL;
  const prevVercelUrl = process.env.VERCEL_URL;

  try {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Elena Sender",
        email: "elena@brand.example",
        password: "PasswordE123",
        accountType: "business",
        workspaceName: "Brand Co",
      }),
    });
    assert.equal(reg.status, 201);
    const { sessionToken } = (await reg.json()) as { sessionToken: string };

    const mbRes = await fetch(`${baseUrl}/api/mailboxes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`,
      },
      body: JSON.stringify({
        emailAddress: "elena@brand.example",
        displayName: "Elena Brand",
        imapHost: "127.0.0.1",
        imapPort: 143,
        imapEncryption: "none",
        imapUsername: "elena@brand.example",
        imapPassword: "pw",
        smtpHost: "127.0.0.1",
        smtpPort: smtp.port,
        smtpEncryption: "none",
        smtpUsername: "elena@brand.example",
        smtpPassword: "pw",
        includeAvatarSignature: true,
        skipLiveTest: true,
      }),
    });
    assert.equal(mbRes.status, 201);
    const { mailbox } = (await mbRes.json()) as { mailbox: { id: string } };

    // 1. Reject fake SVG/HTML masquerading as PNG
    const badForm = new FormData();
    badForm.append(
      "avatar",
      new Blob(["<svg onload=alert(1)></svg>"], { type: "image/png" }),
      "evil.png"
    );
    const badRes = await fetch(`${baseUrl}/api/mailboxes/${mailbox.id}/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: badForm,
    });
    assert.equal(badRes.status, 400);
    const badJson = (await badRes.json()) as { code: string };
    assert.equal(badJson.code, "INVALID_IMAGE_FORMAT");

    // 2. Accept valid PNG bytes
    const goodForm = new FormData();
    goodForm.append(
      "avatar",
      new Blob([TINY_PNG], { type: "image/png" }),
      "avatar.png"
    );
    const goodRes = await fetch(`${baseUrl}/api/mailboxes/${mailbox.id}/avatar`, {
      method: "POST",
      headers: { Authorization: `Bearer ${sessionToken}` },
      body: goodForm,
    });
    assert.equal(goodRes.status, 200);
    const goodJson = (await goodRes.json()) as {
      mailbox: { avatarUrl: string };
    };
    assert.equal(goodJson.mailbox.avatarUrl, `/api/public/avatars/${mailbox.id}`);

    // 3. Public avatar endpoint returns PNG bytes with nosniff
    const pubRes = await fetch(`${baseUrl}${goodJson.mailbox.avatarUrl}`);
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.headers.get("content-type"), "image/png");
    assert.equal(pubRes.headers.get("x-content-type-options"), "nosniff");
    const pubBuf = Buffer.from(await pubRes.arrayBuffer());
    assert.equal(pubBuf.equals(TINY_PNG), true);

    // 4a. Without public APP_URL: falls back to filename-less inline CID (never a file attachment)
    delete process.env.APP_URL;
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    delete process.env.VERCEL_URL;

    const sendForm = new FormData();
    sendForm.append("to", JSON.stringify(["recipient@partner.example"]));
    sendForm.append("subject", "Hello with Avatar");
    sendForm.append("html", "<p>Hi there!</p>");
    sendForm.append("text", "Hi there!");

    const sendRes = await fetch(
      `${baseUrl}/api/messages/${mailbox.id}/send`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` },
        body: sendForm,
      }
    );
    assert.equal(sendRes.status, 200);
    assert.equal(smtp.receivedData.length, 1);
    const rawEmailFallback = smtp.receivedData[0];
    assert.match(rawEmailFallback, /cid:sender-avatar-/);
    assert.match(rawEmailFallback, /Elena Brand/);
    assert.match(rawEmailFallback, /Content-Disposition:\s*inline/i);
    assert.doesNotMatch(rawEmailFallback, /avatar\.png/i);

    // 4b. With public HTTPS APP_URL (e.g. Vercel): embeds direct HTTPS <img> with zero MIME attachment
    process.env.APP_URL = "https://mailharbor.vercel.app";
    const sendForm2 = new FormData();
    sendForm2.append("to", JSON.stringify(["recipient@partner.example"]));
    sendForm2.append("subject", "Hello with Hosted Avatar");
    sendForm2.append("html", "<p>Hi again!</p>");
    sendForm2.append("text", "Hi again!");

    const sendRes2 = await fetch(
      `${baseUrl}/api/messages/${mailbox.id}/send`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` },
        body: sendForm2,
      }
    );
    assert.equal(sendRes2.status, 200);
    assert.equal(smtp.receivedData.length, 2);
    const rawEmailHosted = smtp.receivedData[1];
    assert.match(
      rawEmailHosted,
      new RegExp(`https://mailharbor\\.vercel\\.app/api/public/avatars/${mailbox.id}`)
    );
    assert.doesNotMatch(rawEmailHosted, /Content-Disposition:\s*attachment/i);
    assert.doesNotMatch(rawEmailHosted, /cid:sender-avatar-/);
    assert.doesNotMatch(rawEmailHosted, /avatar\.png/i);

    // 4c. Email-like displayName (e.g. autofilled Gmail address) is stripped from From header & signature
    const patchRes = await fetch(
      `${baseUrl}/api/mailboxes/${mailbox.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${sessionToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ displayName: "autofilled@gmail.com" }),
      }
    );
    assert.equal(patchRes.status, 200);

    const sendForm3 = new FormData();
    sendForm3.append("to", JSON.stringify(["recipient@partner.example"]));
    sendForm3.append("subject", "Clean From Header");
    sendForm3.append("html", "<p>Clean sender test</p>");
    sendForm3.append("text", "Clean sender test");

    const sendRes3 = await fetch(
      `${baseUrl}/api/messages/${mailbox.id}/send`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` },
        body: sendForm3,
      }
    );
    assert.equal(sendRes3.status, 200);
    assert.equal(smtp.receivedData.length, 3);
    const rawEmailClean = smtp.receivedData[2];
    assert.match(rawEmailClean, /^From:\s*elena@brand\.example\r?$/m);
    assert.doesNotMatch(rawEmailClean, /autofilled@gmail\.com/i);
  } finally {
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    if (prevVercelProdUrl === undefined) delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    else process.env.VERCEL_PROJECT_PRODUCTION_URL = prevVercelProdUrl;
    if (prevVercelUrl === undefined) delete process.env.VERCEL_URL;
    else process.env.VERCEL_URL = prevVercelUrl;
    delete process.env.ALLOW_PRIVATE_MAIL_HOSTS;
    smtp.server.close();
    server.close();
  }
});
