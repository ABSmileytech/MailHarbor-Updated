import nodemailer from "nodemailer";
import { store } from "../db/store.ts";
import { decryptSecret } from "../security/crypto.ts";
import {
  SsrfProtectionError,
  validateMailServerHost,
} from "../security/ssrf.ts";
import type { ConnectionTestStep, EncryptionMethod } from "../../shared/types.ts";
import { appendSentMessage } from "./imapService.ts";

export interface SmtpCredentialsConfig {
  host: string;
  port: number;
  encryption: EncryptionMethod;
  username: string;
  password: string;
}

function sanitizeSmtpError(err: unknown): string {
  if (err instanceof SsrfProtectionError) return err.message;
  const msg =
    (err as { response?: string; message?: string })?.response ||
    (err as { message?: string })?.message ||
    "Unable to connect to the SMTP server.";
  return msg
    .replace(/password\s*[:=]\s*\S+/gi, "password=[REDACTED]")
    .slice(0, 220);
}

function isEmailLike(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/**
 * Strips email addresses from the From display name to avoid spoofing/phishing
 * triggers (e.g. `From: "user@gmail.com" <notice@company.com>`) and duplicate
 * sender labels in Gmail, Outlook, and Apple Mail.
 */
function resolveSafeDisplayName(
  displayName: string | null | undefined
): string | null {
  const cleaned = (displayName || "").replace(/["\r\n]/g, "").trim();
  if (!cleaned) return null;
  if (isEmailLike(cleaned)) return null;
  return cleaned;
}

function getEmailDomain(emailAddress: string): string | undefined {
  const parts = emailAddress.split("@");
  if (parts.length !== 2) return undefined;
  const domain = parts[1].trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? domain : undefined;
}

function createTransport(
  cfg: SmtpCredentialsConfig,
  validatedHost: string,
  ehloName?: string
) {
  const isSsl = cfg.encryption === "ssl_tls";
  const isStartTls = cfg.encryption === "starttls";
  return nodemailer.createTransport({
    host: validatedHost,
    port: cfg.port,
    secure: isSsl,
    requireTLS: isStartTls,
    name: ehloName || validatedHost,
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 25_000,
    tls: {
      rejectUnauthorized: true,
      servername: validatedHost,
    },
  });
}

export async function testSmtpConnection(
  cfg: SmtpCredentialsConfig,
  options?: { sendTestEmailTo?: string; fromEmail?: string }
): Promise<{
  step: ConnectionTestStep;
  testEmailStep?: ConnectionTestStep;
  ok: boolean;
  testEmailSent: boolean;
}> {
  const start = Date.now();
  try {
    const validated = await validateMailServerHost(cfg.host, cfg.port);
    const transport = createTransport(cfg, validated.hostname);
    await transport.verify();

    const step: ConnectionTestStep = {
      name: "SMTP Connection & Authentication",
      status: "passed",
      latencyMs: Date.now() - start,
      message: `Authenticated via ${cfg.encryption.toUpperCase()} on ${cfg.host}:${cfg.port}.`,
    };

    let testEmailSent = false;
    let testEmailStep: ConnectionTestStep | undefined;

    if (options?.sendTestEmailTo && options?.fromEmail) {
      const sendStart = Date.now();
      try {
        await transport.sendMail({
          from: options.fromEmail,
          to: options.sendTestEmailTo,
          subject: "MailHarbor SMTP Verification Test",
          text: "Your SMTP configuration has been verified and is ready to send email from MailHarbor.",
        });
        testEmailSent = true;
        testEmailStep = {
          name: "Test Email Delivery",
          status: "passed",
          latencyMs: Date.now() - sendStart,
          message: `Verification email delivered to ${options.sendTestEmailTo}.`,
        };
      } catch (sendErr) {
        testEmailStep = {
          name: "Test Email Delivery",
          status: "failed",
          latencyMs: Date.now() - sendStart,
          message: sanitizeSmtpError(sendErr),
        };
      }
    }

    transport.close();
    return {
      ok: true,
      testEmailSent,
      step,
      testEmailStep,
    };
  } catch (err) {
    return {
      ok: false,
      testEmailSent: false,
      step: {
        name: "SMTP Connection & Authentication",
        status: "failed",
        latencyMs: Date.now() - start,
        message: sanitizeSmtpError(err),
      },
    };
  }
}

export interface SendEmailPayload {
  tenantId: string;
  accountId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html?: string;
  text?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: Array<{
    filename: string;
    content: Buffer;
    contentType: string;
  }>;
}

/**
 * Always sends strictly using the selected connected mailbox's own SMTP config & credentials.
 */
export async function sendMailViaAccount(
  payload: SendEmailPayload
): Promise<{ messageId: string; accepted: string[] }> {
  const account = await store.findEmailAccount(
    payload.tenantId,
    payload.accountId
  );
  if (!account) {
    throw new Error("Sending email account not found in this workspace.");
  }

  const creds = await store.findMailboxCredentials(
    payload.tenantId,
    payload.accountId
  );
  if (!creds) {
    throw new Error("SMTP credentials unavailable for this email account.");
  }

  const smtpPassword = decryptSecret({
    ciphertext: creds.smtpCiphertext,
    iv: creds.smtpIv,
    authTag: creds.smtpAuthTag,
    keyVersion: creds.keyVersion,
  });

  const validated = await validateMailServerHost(
    account.smtpHost,
    account.smtpPort
  );

  const senderDomain = getEmailDomain(account.emailAddress);
  const transport = createTransport(
    {
      host: account.smtpHost,
      port: account.smtpPort,
      encryption: account.smtpEncryption,
      username: account.smtpUsername,
      password: smtpPassword,
    },
    validated.hostname,
    senderDomain || validated.hostname
  );

  const safeDisplayName = resolveSafeDisplayName(account.displayName);
  const fromHeader = safeDisplayName
    ? `"${safeDisplayName}" <${account.emailAddress}>`
    : account.emailAddress;

  const attachmentsList: Array<{
    filename: string;
    content: Buffer;
    contentType: string;
    cid?: string;
    contentDisposition?: "attachment" | "inline";
  }> = (payload.attachments || []).map((a) => ({
    filename: a.filename,
    content: a.content,
    contentType: a.contentType,
  }));

  let outgoingHtml = payload.html || undefined;
  let outgoingText = payload.text || undefined;
  const customHeaders: Record<string, string> = {};

  // Resolve public HTTPS origin for embedding the avatar image directly (no MIME attachment)
  const rawBaseUrl =
    process.env.APP_URL?.trim() ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL.trim()}`
      : "") ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL.trim()}` : "");
  const normalizedBaseUrl = rawBaseUrl.replace(/\/+$/, "");
  const hasPublicHttpsUrl =
    /^https:\/\//i.test(normalizedBaseUrl) &&
    !/^https:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(normalizedBaseUrl);
  const avatarVersion = account.updatedAt
    ? new Date(account.updatedAt).getTime()
    : Date.now();
  const publicAvatarUrl = hasPublicHttpsUrl
    ? `${normalizedBaseUrl}/api/public/avatars/${account.id}?v=${avatarVersion}`
    : null;

  // Build inline sender avatar + name signature block when configured
  const hasAvatar = Boolean(
    account.includeAvatarSignature &&
      account.avatarDataUrl &&
      account.avatarMimeType
  );
  if (hasAvatar && account.avatarDataUrl && account.avatarMimeType) {
    let imgSrc: string;

    if (publicAvatarUrl) {
      // Embed by public HTTPS URL so recipients see the logo/photo inline
      // without Gmail, Outlook, or Apple Mail treating it as an attachment.
      imgSrc = publicAvatarUrl;
    } else {
      // Offline/local fallback without a public HTTPS URL: inline CID without filename
      // so mail clients do not present it as a downloadable file attachment.
      const commaIdx = account.avatarDataUrl.indexOf(",");
      const rawB64 =
        commaIdx >= 0
          ? account.avatarDataUrl.slice(commaIdx + 1)
          : account.avatarDataUrl;
      const cid = `sender-avatar-${account.id}@mailharbor`;

      attachmentsList.push({
        filename: "",
        content: Buffer.from(rawB64, "base64"),
        contentType: account.avatarMimeType,
        cid,
        contentDisposition: "inline",
      });
      imgSrc = `cid:${cid}`;
    }

    const rawSignatureName = safeDisplayName || "";
    const safeName = rawSignatureName
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    const safeEmail = account.emailAddress
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const altText = safeName || safeEmail;

    const identityLinesHtml = safeName
      ? `<div style="font-size:13px;font-weight:600;color:#0f172a;">${safeName}</div>
        <div style="font-size:12px;color:#64748b;">${safeEmail}</div>`
      : `<div style="font-size:13px;font-weight:600;color:#0f172a;">${safeEmail}</div>`;

    const signatureHtml = `
<div style="margin-top:20px;padding-top:14px;border-top:1px solid #e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table cellpadding="0" cellspacing="0" border="0" role="presentation">
    <tr>
      <td style="padding-right:10px;vertical-align:middle;">
        <img src="${imgSrc}" alt="${altText}" width="40" height="40" style="width:40px;height:40px;border-radius:9999px;object-fit:cover;display:block;border:1px solid #e2e8f0;" />
      </td>
      <td style="vertical-align:middle;line-height:1.35;">
        ${identityLinesHtml}
      </td>
    </tr>
  </table>
</div>`;

    if (outgoingHtml) {
      outgoingHtml = `${outgoingHtml}${signatureHtml}`;
    } else if (outgoingText) {
      const escapedBody = outgoingText
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/\n/g, "<br/>");
      outgoingHtml = `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;color:#1e293b;">${escapedBody}</div>${signatureHtml}`;
    }
  }

  // Expose optional public avatar URL header for compatible mail clients
  if (account.avatarDataUrl && publicAvatarUrl) {
    customHeaders["X-Avatar-URL"] = publicAvatarUrl;
  }

  try {
    const info = await transport.sendMail({
      from: fromHeader,
      to: payload.to,
      cc: payload.cc && payload.cc.length > 0 ? payload.cc : undefined,
      bcc: payload.bcc && payload.bcc.length > 0 ? payload.bcc : undefined,
      subject: payload.subject,
      text: outgoingText,
      html: outgoingHtml,
      headers: Object.keys(customHeaders).length > 0 ? customHeaders : undefined,
      inReplyTo: payload.inReplyTo || undefined,
      references: payload.references || undefined,
      attachments: attachmentsList,
    });

    // Also try to append a copy to the mailbox's Sent folder via IMAP
    if (info.messageId) {
      const copyBuilder = nodemailer.createTransport({
        streamTransport: true,
        buffer: true,
      });
      const built = await copyBuilder.sendMail({
        from: fromHeader,
        to: payload.to,
        cc: payload.cc,
        subject: payload.subject,
        text: outgoingText,
        html: outgoingHtml,
        messageId: info.messageId,
        inReplyTo: payload.inReplyTo,
        references: payload.references,
        attachments: attachmentsList,
      });
      if (Buffer.isBuffer(built.message)) {
        void appendSentMessage(payload.tenantId, payload.accountId, built.message);
      }
    }

    return {
      messageId: info.messageId || "",
      accepted: (info.accepted || []).map((a) => String(a)),
    };
  } catch (err) {
    throw new Error(sanitizeSmtpError(err));
  } finally {
    transport.close();
  }
}
