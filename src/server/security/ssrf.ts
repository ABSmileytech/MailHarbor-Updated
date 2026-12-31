import dns from "node:dns/promises";
import net from "node:net";
import { config } from "../config.ts";

export interface ValidatedMailHost {
  hostname: string;
  resolvedAddress: string;
  family: 4 | 6;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "169.254.169.254",
]);

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number.parseInt(part, 10);
    if (num < 0 || num > 255) return null;
    result = ((result << 8) + num) >>> 0;
  }
  return result;
}

function inCidrV4(ipInt: number, baseIp: string, prefix: number): boolean {
  const baseInt = ipv4ToInt(baseIp);
  if (baseInt === null) return false;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipInt & mask) === (baseInt & mask);
}

/**
 * Returns true if an IPv4 or IPv6 address belongs to loopback, private,
 * link-local, cloud metadata, multicast, or reserved ranges.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase();

  // Strip IPv6 zone ID if present
  const cleanIp = trimmed.split("%")[0];

  const version = net.isIP(cleanIp);
  if (version === 4) {
    const ipInt = ipv4ToInt(cleanIp);
    if (ipInt === null) return true;

    const blockedV4: Array<[string, number]> = [
      ["0.0.0.0", 8], // Current network
      ["10.0.0.0", 8], // RFC1918 Private
      ["100.64.0.0", 10], // CGNAT / Shared address space
      ["127.0.0.0", 8], // Loopback
      ["169.254.0.0", 16], // Link-local & AWS/GCP/Azure metadata
      ["172.16.0.0", 12], // RFC1918 Private
      ["192.0.0.0", 24], // IETF protocol assignments
      ["192.0.2.0", 24], // TEST-NET-1
      ["192.168.0.0", 16], // RFC1918 Private
      ["198.18.0.0", 15], // Benchmarking
      ["198.51.100.0", 24], // TEST-NET-2
      ["203.0.113.0", 24], // TEST-NET-3
      ["224.0.0.0", 4], // Multicast
      ["240.0.0.0", 4], // Reserved
    ];

    return blockedV4.some(([base, prefix]) => inCidrV4(ipInt, base, prefix));
  }

  if (version === 6) {
    // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
    if (cleanIp.startsWith("::ffff:")) {
      const mapped = cleanIp.slice(7);
      if (net.isIP(mapped) === 4) {
        return isPrivateOrReservedIp(mapped);
      }
      // Hex form like ::ffff:7f00:1
      const hexParts = mapped.split(":");
      if (hexParts.length === 2) {
        const hi = Number.parseInt(hexParts[0], 16);
        const lo = Number.parseInt(hexParts[1], 16);
        if (!Number.isNaN(hi) && !Number.isNaN(lo)) {
          const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          return isPrivateOrReservedIp(ipv4);
        }
      }
    }

    if (cleanIp === "::" || cleanIp === "::1") return true; // Unspecified & loopback
    if (cleanIp.startsWith("fc") || cleanIp.startsWith("fd")) return true; // ULA fc00::/7
    if (
      cleanIp.startsWith("fe8") ||
      cleanIp.startsWith("fe9") ||
      cleanIp.startsWith("fea") ||
      cleanIp.startsWith("feb")
    ) {
      return true; // Link-local fe80::/10
    }
    if (cleanIp.startsWith("ff")) return true; // Multicast
    if (cleanIp.startsWith("2001:db8")) return true; // Documentation
    if (cleanIp.startsWith("fd00:ec2")) return true; // AWS IPv6 metadata

    return false;
  }

  // Unparseable IP is blocked defensively
  return true;
}

export class SsrfProtectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfProtectionError";
  }
}

/**
 * Validates a user-supplied mail server hostname against SSRF protections.
 * Resolves DNS and blocks loopback, private, link-local, metadata, and invalid destinations.
 * Returns the validated resolved address to defend against DNS rebinding.
 */
export async function validateMailServerHost(
  rawHost: string,
  port: number,
  options?: { allowPrivate?: boolean }
): Promise<ValidatedMailHost> {
  const allowPrivate = options?.allowPrivate ?? config.allowPrivateMailHosts();
  const hostname = rawHost.trim().toLowerCase();

  if (!hostname || hostname.length > 253) {
    throw new SsrfProtectionError("Invalid mail server hostname.");
  }

  if (
    hostname.includes("://") ||
    hostname.includes("/") ||
    hostname.includes("\\") ||
    hostname.includes("@") ||
    /\s/.test(hostname)
  ) {
    throw new SsrfProtectionError(
      "Hostname must be a domain name or IP address without protocols or paths."
    );
  }

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new SsrfProtectionError("Port must be between 1 and 65535.");
  }

  if (!allowPrivate) {
    if (
      BLOCKED_HOSTNAMES.has(hostname) ||
      hostname.endsWith(".localhost") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".local")
    ) {
      throw new SsrfProtectionError(
        "Connections to local, internal, or metadata hostnames are not permitted."
      );
    }
  }

  const directVersion = net.isIP(hostname);
  if (directVersion === 4 || directVersion === 6) {
    if (!allowPrivate && isPrivateOrReservedIp(hostname)) {
      throw new SsrfProtectionError(
        "Connections to private, loopback, or reserved IP addresses are not permitted."
      );
    }
    return { hostname, resolvedAddress: hostname, family: directVersion };
  }

  // Basic RFC 1035 hostname syntax validation
  const hostPattern =
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  if (!hostPattern.test(hostname)) {
    throw new SsrfProtectionError(
      "Mail server hostname must be a valid fully qualified domain name."
    );
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new SsrfProtectionError(
      `Could not resolve mail server hostname "${hostname}".`
    );
  }

  if (!records || records.length === 0) {
    throw new SsrfProtectionError(
      `No DNS records found for mail server hostname "${hostname}".`
    );
  }

  // Check EVERY resolved record to prevent multi-A-record / DNS rebinding bypasses
  for (const record of records) {
    if (!allowPrivate && isPrivateOrReservedIp(record.address)) {
      throw new SsrfProtectionError(
        `Mail server hostname "${hostname}" resolves to a prohibited private or reserved address.`
      );
    }
  }

  const chosen = records.find((r) => r.family === 4) ?? records[0];
  return {
    hostname,
    resolvedAddress: chosen.address,
    family: chosen.family === 6 ? 6 : 4,
  };
}

/**
 * Validates an outbound URL (e.g., ISPDB autoconfig lookup) against SSRF protections.
 */
export async function validateSafeHttpUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfProtectionError("Invalid URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SsrfProtectionError("Only http and https URLs are allowed.");
  }

  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;

  await validateMailServerHost(parsed.hostname, port, { allowPrivate: false });
  return parsed;
}
