import type { SocialLinkItem } from "../../shared/types.ts";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeSafeUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.toString();
    }
    return "";
  } catch {
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    return "";
  }
}

export function sanitizeLogoUrl(raw: string | null | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * Strips dangerous tags, inline event handlers, and unsafe URL protocols from HTML signatures.
 */
export function sanitizeSignatureHtml(rawHtml: string): string {
  let clean = rawHtml || "";
  // Drop script/style/iframe/object/embed/form/svg/math blocks completely
  clean = clean.replace(
    /<\s*(script|style|iframe|object|embed|form|input|button|textarea|select|meta|link|base|svg|math)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
    ""
  );
  clean = clean.replace(
    /<\s*(script|style|iframe|object|embed|form|input|button|meta|link|base|svg|math)[^>]*\/?\s*>/gi,
    ""
  );
  // Strip HTML comments
  clean = clean.replace(/<!--[\s\S]*?-->/g, "");
  // Strip inline event handlers (on*)
  clean = clean.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  // Strip javascript:, vbscript:, data:text/html in href/src
  clean = clean.replace(
    /\s+(href|src)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, attr: string, _full: string, dq: string, sq: string, bare: string) => {
      const value = (dq ?? sq ?? bare ?? "").trim();
      if (attr.toLowerCase() === "src") {
        const safe = sanitizeLogoUrl(value);
        return safe ? ` src="${escapeHtml(safe)}"` : "";
      }
      const safeHref = sanitizeSafeUrl(value);
      return safeHref ? ` href="${escapeHtml(safeHref)}"` : "";
    }
  );
  // Strip expression() or javascript: in style attributes
  clean = clean.replace(
    /\s+style\s*=\s*("([^"]*)"|'([^']*)')/gi,
    (_m, _full, dq: string, sq: string) => {
      const val = dq ?? sq ?? "";
      if (/expression|javascript:|url\s*\(/i.test(val)) return "";
      return ` style="${escapeHtml(val)}"`;
    }
  );
  return clean.trim();
}

export function buildSignatureHtmlFromFields(input: {
  fullName?: string;
  jobTitle?: string;
  company?: string;
  phone?: string;
  website?: string;
  socialLinks?: SocialLinkItem[];
  logoUrl?: string;
}): string {
  const parts: string[] = [];
  const logo = sanitizeLogoUrl(input.logoUrl);
  if (logo) {
    parts.push(
      `<div style="margin-bottom:8px;"><img src="${escapeHtml(logo)}" alt="${escapeHtml(input.company || input.fullName || "Logo")}" style="max-height:48px;width:auto;" /></div>`
    );
  }
  if (input.fullName?.trim()) {
    parts.push(
      `<div style="font-weight:700;font-size:14px;">${escapeHtml(input.fullName.trim())}</div>`
    );
  }
  const roleLine = [input.jobTitle?.trim(), input.company?.trim()]
    .filter((v): v is string => Boolean(v))
    .map(escapeHtml)
    .join(" · ");
  if (roleLine) {
    parts.push(`<div style="color:#475569;font-size:13px;">${roleLine}</div>`);
  }
  const contactItems: string[] = [];
  if (input.phone?.trim()) {
    contactItems.push(escapeHtml(input.phone.trim()));
  }
  const website = sanitizeSafeUrl(input.website);
  if (website) {
    contactItems.push(
      `<a href="${escapeHtml(website)}" style="color:#2563eb;text-decoration:none;">${escapeHtml(input.website!.trim())}</a>`
    );
  }
  if (contactItems.length > 0) {
    parts.push(
      `<div style="margin-top:4px;font-size:12px;color:#475569;">${contactItems.join(" | ")}</div>`
    );
  }
  const safeSocials = (input.socialLinks ?? [])
    .map((s) => ({ label: s.label?.trim(), url: sanitizeSafeUrl(s.url) }))
    .filter((s) => s.label && s.url);
  if (safeSocials.length > 0) {
    parts.push(
      `<div style="margin-top:4px;font-size:12px;">${safeSocials
        .map(
          (s) =>
            `<a href="${escapeHtml(s.url)}" style="color:#2563eb;text-decoration:none;margin-right:10px;">${escapeHtml(s.label)}</a>`
        )
        .join("")}</div>`
    );
  }
  return parts.length > 0
    ? `<div style="font-family:Arial,sans-serif;line-height:1.45;">${parts.join("")}</div>`
    : "";
}
