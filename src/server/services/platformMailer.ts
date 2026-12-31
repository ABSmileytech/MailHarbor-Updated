import nodemailer from "nodemailer";
import { config } from "../config.ts";

export interface PlatformMailResult {
  sent: boolean;
  provider: "resend" | "smtp" | "none";
  error?: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildVerificationEmailHtml(fullName: string, code: string): string {
  const safeName = escapeHtml(fullName || "there");
  const safeCode = escapeHtml(code);
  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:24px;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#0f172a;">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;padding:32px;">
      <p style="margin:0 0 16px;font-size:18px;font-weight:700;color:#0f172a;">MailHarbor</p>
      <p style="margin:0 0 12px;font-size:14px;line-height:1.5;color:#334155;">Hi ${safeName},</p>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.5;color:#334155;">
        Enter this 6-digit confirmation code to verify your MailHarbor account:
      </p>
      <div style="margin:0 0 20px;padding:16px;background:#f1f5f9;border-radius:8px;text-align:center;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:28px;font-weight:700;letter-spacing:8px;color:#0f172a;">
        ${safeCode}
      </div>
      <p style="margin:0;font-size:12px;line-height:1.5;color:#64748b;">
        This code expires in 15 minutes. If you didn&apos;t create a MailHarbor account, you can safely ignore this email.
      </p>
    </div>
  </body>
</html>`;
}

function extractEmailAddress(fromHeader: string): string {
  const angleMatch = fromHeader.match(/<([^>]+)>/);
  return (angleMatch ? angleMatch[1] : fromHeader).trim();
}

function getSenderDomain(fromHeader: string): string | undefined {
  const addr = extractEmailAddress(fromHeader);
  const parts = addr.split("@");
  if (parts.length !== 2) return undefined;
  const domain = parts[1].trim().toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(domain) ? domain : undefined;
}

function formatPlatformFrom(rawFrom: string): string {
  const trimmed = rawFrom.trim();
  if (!trimmed) return "";
  if (trimmed.includes("<") && trimmed.includes(">")) return trimmed;
  return `MailHarbor <${trimmed}>`;
}

export interface PlatformMailerStatus {
  configured: boolean;
  provider: "resend" | "smtp" | "none";
  fromDomain: string | null;
  missingFields: string[];
}

export function getPlatformMailerStatus(): PlatformMailerStatus {
  const rawFrom = config.platformMailer.from();
  const fromDomain = rawFrom ? getSenderDomain(rawFrom) || null : null;
  const resendKey = config.platformMailer.resendApiKey();
  const smtpHost = config.platformMailer.smtpHost();
  const smtpUser = config.platformMailer.smtpUser();
  const smtpPass = config.platformMailer.smtpPass();

  if (resendKey) {
    const missingFields: string[] = [];
    if (!rawFrom) missingFields.push("EMAIL_FROM");
    return {
      configured: missingFields.length === 0,
      provider: "resend",
      fromDomain,
      missingFields,
    };
  }
  if (smtpHost) {
    const missingFields: string[] = [];
    if (!smtpUser) missingFields.push("SMTP_USER");
    if (!smtpPass) missingFields.push("SMTP_PASS");
    if (!rawFrom) missingFields.push("EMAIL_FROM");
    return {
      configured: missingFields.length === 0,
      provider: "smtp",
      fromDomain,
      missingFields,
    };
  }
  return {
    configured: false,
    provider: "none",
    fromDomain: null,
    missingFields: ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "EMAIL_FROM"],
  };
}

function classifySmtpError(err: {
  code?: string;
  responseCode?: number;
  command?: string;
}): string {
  const code = (err?.code || "").toUpperCase();
  const responseCode = err?.responseCode;
  if (code === "EAUTH" || responseCode === 535 || responseCode === 534) {
    return "SMTP authentication failed. Double-check SMTP_USER (full email address) and SMTP_PASS.";
  }
  if (code === "EENVELOPE" || responseCode === 550 || responseCode === 553 || responseCode === 554) {
    return "SMTP server rejected the sender or recipient address. Ensure EMAIL_FROM matches your SMTP_USER mailbox.";
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return "Could not resolve SMTP_HOST DNS name. Double-check the SMTP hostname.";
  }
  if (
    code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE" ||
    code === "DEPTH_ZERO_SELF_SIGNED_CERT" ||
    code === "ERR_TLS_CERT_ALTNAME_INVALID" ||
    code.startsWith("CERT_")
  ) {
    return "TLS certificate verification failed for SMTP_HOST. Confirm the mail server hostname matches its SSL certificate.";
  }
  if (code === "ETIMEDOUT" || code === "ECONNREFUSED" || code === "ESOCKET" || code === "ECONNECTION") {
    return "Could not connect to the SMTP server. Check SMTP_HOST, SMTP_PORT (465 for ssl_tls or 587 for starttls), and SMTP_SECURE.";
  }
  if (responseCode) {
    return `Platform SMTP returned error ${responseCode}. Check your SMTP settings and server logs.`;
  }
  return "Could not send confirmation email through platform SMTP.";
}

/**
 * Sends a transactional 6-digit email confirmation code via Resend API
 * or configured platform SMTP credentials. Returns `{ sent: false, provider: "none" }`
 * gracefully when no outbound mailer env vars are configured.
 */
export async function sendVerificationCodeEmail(params: {
  to: string;
  fullName: string;
  code: string;
}): Promise<PlatformMailResult> {
  const rawFrom = config.platformMailer.from();
  const from = formatPlatformFrom(rawFrom);
  const senderDomain = getSenderDomain(rawFrom);
  const subject = `${params.code} is your MailHarbor confirmation code`;
  const text = `Hi ${params.fullName || "there"},\n\nYour MailHarbor confirmation code is: ${params.code}\n\nThis code expires in 15 minutes. If you didn't create a MailHarbor account, you can safely ignore this email.`;
  const html = buildVerificationEmailHtml(params.fullName, params.code);

  // Option 1: Resend HTTP API (recommended on serverless & Cloud Run)
  const resendKey = config.platformMailer.resendApiKey();
  if (resendKey) {
    if (!from) {
      return {
        sent: false,
        provider: "resend",
        error: "EMAIL_FROM is required when using RESEND_API_KEY.",
      };
    }
    try {
      const response = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [params.to],
          subject,
          html,
          text,
        }),
      });
      if (!response.ok) {
        console.warn("[MailHarbor] Resend rejected confirmation email", {
          status: response.status,
        });
        return {
          sent: false,
          provider: "resend",
          error: `Resend rejected the message (HTTP ${response.status}).`,
        };
      }
      return { sent: true, provider: "resend" };
    } catch {
      console.warn("[MailHarbor] Could not reach Resend email service.");
      return {
        sent: false,
        provider: "resend",
        error: "Could not reach Resend email service.",
      };
    }
  }

  // Option 2: Platform transactional SMTP via Nodemailer
  const smtpHost = config.platformMailer.smtpHost();
  if (smtpHost) {
    const smtpUser = config.platformMailer.smtpUser();
    const smtpPass = config.platformMailer.smtpPass();
    if (!from) {
      return {
        sent: false,
        provider: "smtp",
        error: "EMAIL_FROM (or SMTP_USER) is required for platform SMTP.",
      };
    }
    if (smtpUser && !smtpPass) {
      return {
        sent: false,
        provider: "smtp",
        error: "SMTP_PASS is missing. Set your mailbox SMTP password and redeploy.",
      };
    }
    const port = config.platformMailer.smtpPort();
    const enc = config.platformMailer.smtpEncryption();
    const secure =
      enc === "ssl_tls"
        ? true
        : enc === "starttls" || enc === "none"
          ? false
          : config.platformMailer.smtpSecure() || port === 465;
    const requireTLS =
      enc === "starttls" || (!secure && enc !== "none" && port === 587);

    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port,
      secure,
      requireTLS,
      name: senderDomain || smtpHost,
      auth: smtpUser ? { user: smtpUser, pass: smtpPass } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
      tls: {
        rejectUnauthorized: config.isProduction,
        servername: smtpHost,
      },
    });

    try {
      await transporter.sendMail({
        from,
        to: params.to,
        subject,
        text,
        html,
      });

      return { sent: true, provider: "smtp" };
    } catch (err) {
      const e = err as { code?: string; responseCode?: number; command?: string };
      console.warn("[MailHarbor] Platform SMTP delivery failed", {
        host: smtpHost,
        port,
        secure,
        code: e?.code || null,
        responseCode: e?.responseCode || null,
        command: e?.command || null,
      });
      return {
        sent: false,
        provider: "smtp",
        error: classifySmtpError(e),
      };
    } finally {
      transporter.close();
    }
  }

  if (config.isProduction) {
    console.warn(
      "[MailHarbor] Outbound email mailer not configured (set RESEND_API_KEY + EMAIL_FROM or SMTP_HOST + SMTP_USER + SMTP_PASS + EMAIL_FROM)."
    );
  }
  return { sent: false, provider: "none" };
}
