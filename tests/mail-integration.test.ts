import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { once } from "node:events";
import type { Server } from "node:http";
import { createApiApp } from "../src/server/app.ts";
import { resetStoreForTests } from "../src/server/db/store.ts";
import { resetRateLimitsForTests } from "../src/server/security/rateLimit.ts";

/**
 * Starts a minimal in-process RFC 5321 mock SMTP server on loopback
 * solely for verifying real Nodemailer SMTP auth and message delivery in tests.
 */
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

test("Full auth lifecycle (register, verify email, password reset, login) and mock SMTP send", async () => {
  resetStoreForTests();
  resetRateLimitsForTests();
  process.env.ALLOW_PRIVATE_MAIL_HOSTS = "true";

  const smtp = await startMockSmtpServer();
  process.env.SMTP_HOST = "127.0.0.1";
  process.env.SMTP_PORT = String(smtp.port);
  process.env.SMTP_SECURE = "false";
  process.env.SMTP_USER = "noreply@mailharbor.local";
  process.env.SMTP_PASS = "mock-pass";
  process.env.EMAIL_FROM = "MailHarbor <noreply@mailharbor.local>";

  const app = createApiApp();
  const server: Server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 0. Health check
    const health = await fetch(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);

    // 1. Register (sends 6-digit confirmation code via platform SMTP)
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fullName: "Dana Engineer",
        email: "dana@example.org",
        password: "InitialPassword1",
        accountType: "individual",
      }),
    });
    assert.equal(reg.status, 201);
    const regJson = (await reg.json()) as {
      sessionToken: string;
      verificationEmailSent: boolean;
      verificationCodePreview: string;
    };
    assert.equal(regJson.verificationEmailSent, true);
    assert.match(regJson.verificationCodePreview, /^\d{6}$/);
    assert.equal(smtp.receivedData.length, 1);
    assert.match(
      smtp.receivedData[0],
      new RegExp(regJson.verificationCodePreview)
    );

    // 2a. Wrong 6-digit code is rejected
    const badVer = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "dana@example.org",
        code: regJson.verificationCodePreview === "000000" ? "111111" : "000000",
      }),
    });
    assert.equal(badVer.status, 400);

    // 2b. Verify email with 6-digit confirmation code
    const ver = await fetch(`${baseUrl}/api/auth/verify-email`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "dana@example.org",
        code: regJson.verificationCodePreview,
      }),
    });
    assert.equal(ver.status, 200);
    const verJson = (await ver.json()) as { user: { status: string } };
    assert.equal(verJson.user.status, "active");

    // 3. Forgot & Reset Password
    const forgot = await fetch(`${baseUrl}/api/auth/forgot-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "dana@example.org" }),
    });
    const forgotJson = (await forgot.json()) as { resetTokenPreview: string };
    assert.ok(forgotJson.resetTokenPreview);

    const reset = await fetch(`${baseUrl}/api/auth/reset-password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: forgotJson.resetTokenPreview,
        password: "UpdatedPassword9",
      }),
    });
    assert.equal(reset.status, 200);

    // 4. Sign in with new password
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "dana@example.org",
        password: "UpdatedPassword9",
      }),
    });
    assert.equal(login.status, 200);
    const loginJson = (await login.json()) as { sessionToken: string };

    // 5. Connect mailbox pointing at mock SMTP server
    const mb = await fetch(`${baseUrl}/api/mailboxes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${loginJson.sessionToken}`,
      },
      body: JSON.stringify({
        emailAddress: "dana@example.org",
        displayName: "Dana Work",
        imapHost: "127.0.0.1",
        imapPort: 143,
        imapEncryption: "none",
        imapUsername: "dana@example.org",
        imapPassword: "pw",
        smtpHost: "127.0.0.1",
        smtpPort: smtp.port,
        smtpEncryption: "none",
        smtpUsername: "dana@example.org",
        smtpPassword: "pw",
        skipLiveTest: true,
      }),
    });
    assert.equal(mb.status, 201);
    const { mailbox } = (await mb.json()) as { mailbox: { id: string } };

    // 6. Send email with attachment via real Nodemailer transport
    const form = new FormData();
    form.append("to", JSON.stringify(["client@partner.example"]));
    form.append("subject", "Quarterly Statement");
    form.append("text", "Attached is your statement.");
    form.append(
      "attachments",
      new Blob(["col1,col2\n1,2\n"], { type: "text/csv" }),
      "statement.csv"
    );

    const sendRes = await fetch(
      `${baseUrl}/api/messages/${mailbox.id}/send`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${loginJson.sessionToken}` },
        body: form,
      }
    );
    assert.equal(sendRes.status, 200);
    assert.equal(smtp.receivedData.length, 2);
    assert.match(smtp.receivedData[1], /Quarterly Statement/);
    assert.match(smtp.receivedData[1], /statement\.csv/);
  } finally {
    delete process.env.ALLOW_PRIVATE_MAIL_HOSTS;
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_SECURE;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.EMAIL_FROM;
    smtp.server.close();
    server.close();
  }
});
