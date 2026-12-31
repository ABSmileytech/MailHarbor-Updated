import DOMPurify from "dompurify";

/**
 * Sanitizes untrusted HTML email bodies before placing them in a sandboxed iframe.
 * Strips scripts, inline event handlers, javascript: URLs, and form actions while
 * preserving tables, typography, links, and standard email formatting.
 */
export function sanitizeEmailHtml(rawHtml: string): string {
  const clean = DOMPurify.sanitize(rawHtml, {
    WHOLE_DOCUMENT: false,
    FORBID_TAGS: [
      "script",
      "iframe",
      "object",
      "embed",
      "form",
      "input",
      "button",
      "textarea",
      "select",
      "meta",
      "base",
    ],
    FORBID_ATTR: [
      "onerror",
      "onload",
      "onclick",
      "onmouseover",
      "onfocus",
      "onblur",
      "onsubmit",
      "formaction",
    ],
    ALLOW_UNKNOWN_PROTOCOLS: false,
  });

  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <base target="_blank" />
    <style>
      body {
        margin: 0;
        padding: 4px 2px;
        font-family: "DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 14px;
        line-height: 1.65;
        color: #1e293b;
        word-break: break-word;
        overflow-wrap: anywhere;
      }
      img { max-width: 100%; height: auto; }
      pre { white-space: pre-wrap; background: #f8fafc; padding: 10px; border-radius: 6px; }
      blockquote {
        margin: 12px 0;
        padding-left: 12px;
        border-left: 2px solid #cbd5e1;
        color: #475569;
      }
      a { color: #1d4ed8; }
      table { max-width: 100%; }
    </style>
  </head>
  <body>${clean}</body>
</html>`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatEmailDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isToday) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  if (date.getFullYear() === now.getFullYear()) {
    return date.toLocaleDateString([], { month: "short", day: "numeric" });
  }
  return date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatFullDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function formatAddress(addr: { name?: string; address: string }): string {
  if (addr.name && addr.name.trim()) {
    return `${addr.name.trim()} <${addr.address}>`;
  }
  return addr.address;
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}
