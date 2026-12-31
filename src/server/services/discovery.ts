import dns from "node:dns/promises";
import type { DiscoveryResult, EncryptionMethod } from "../../shared/types.ts";
import { validateSafeHttpUrl } from "../security/ssrf.ts";

interface ProviderPreset {
  domains: string[];
  mxKeywords?: string[];
  providerLabel: string;
  imapHost: string;
  imapPort: number;
  imapEncryption: EncryptionMethod;
  smtpHost: string;
  smtpPort: number;
  smtpEncryption: EncryptionMethod;
  notes?: string;
}

const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    domains: ["gmail.com", "googlemail.com"],
    mxKeywords: ["google.com", "googlemail.com", "aspmx.l.google.com"],
    providerLabel: "Google Workspace / Gmail",
    imapHost: "imap.gmail.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.gmail.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
    notes: "Use a Google App Password if 2-Step Verification is enabled.",
  },
  {
    domains: ["outlook.com", "hotmail.com", "live.com", "msn.com"],
    mxKeywords: ["outlook.com", "protection.outlook.com"],
    providerLabel: "Microsoft 365 / Outlook",
    imapHost: "outlook.office365.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.office365.com",
    smtpPort: 587,
    smtpEncryption: "starttls",
    notes: "Requires SMTP AUTH enabled and an app password if MFA is active.",
  },
  {
    domains: ["yahoo.com", "ymail.com", "rocketmail.com"],
    mxKeywords: ["yahoodns.net"],
    providerLabel: "Yahoo Mail",
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
    notes: "Generate an App Password in Yahoo Account Security settings.",
  },
  {
    domains: ["icloud.com", "me.com", "mac.com"],
    mxKeywords: ["mail.icloud.com"],
    providerLabel: "Apple iCloud Mail",
    imapHost: "imap.mail.me.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.mail.me.com",
    smtpPort: 587,
    smtpEncryption: "starttls",
    notes: "Requires an Apple app-specific password.",
  },
  {
    domains: ["zoho.com", "zohomail.com"],
    mxKeywords: ["zoho.com", "zoho.eu"],
    providerLabel: "Zoho Mail",
    imapHost: "imap.zoho.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.zoho.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
    notes: "Enable IMAP Access in Zoho Mail settings.",
  },
  {
    domains: ["fastmail.com", "fastmail.fm"],
    mxKeywords: ["messagingengine.com"],
    providerLabel: "Fastmail",
    imapHost: "imap.fastmail.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.fastmail.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
  },
  {
    domains: ["gmx.com", "gmx.net", "gmx.de"],
    mxKeywords: ["gmx.net"],
    providerLabel: "GMX Mail",
    imapHost: "imap.gmx.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "mail.gmx.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
  },
  {
    domains: ["titan.email"],
    mxKeywords: ["titan.email"],
    providerLabel: "Titan Business Email",
    imapHost: "imap.titan.email",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.titan.email",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
  },
  {
    domains: ["secureserver.net"],
    mxKeywords: ["secureserver.net"],
    providerLabel: "GoDaddy Workspace Email",
    imapHost: "imap.secureserver.net",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtpout.secureserver.net",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
  },
  {
    domains: ["privateemail.com"],
    mxKeywords: ["privateemail.com"],
    providerLabel: "Namecheap Private Email",
    imapHost: "mail.privateemail.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "mail.privateemail.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
  },
  {
    domains: ["migadu.com"],
    mxKeywords: ["migadu.com"],
    providerLabel: "Migadu",
    imapHost: "imap.migadu.com",
    imapPort: 993,
    imapEncryption: "ssl_tls",
    smtpHost: "smtp.migadu.com",
    smtpPort: 465,
    smtpEncryption: "ssl_tls",
  },
];

function mapSocketType(raw: string): EncryptionMethod {
  const normalized = raw.trim().toUpperCase();
  if (normalized === "SSL" || normalized === "TLS") return "ssl_tls";
  if (normalized === "STARTTLS") return "starttls";
  return "ssl_tls";
}

function parseAutoconfigXml(xml: string, email: string): DiscoveryResult | null {
  const imapBlock = xml.match(
    /<incomingServer[^>]*type=["']imap["'][^>]*>([\s\S]*?)<\/incomingServer>/i
  );
  const smtpBlock = xml.match(
    /<outgoingServer[^>]*type=["']smtp["'][^>]*>([\s\S]*?)<\/outgoingServer>/i
  );
  if (!imapBlock || !smtpBlock) return null;

  const extractTag = (block: string, tag: string) =>
    block.match(new RegExp(`<${tag}>([^<]+)</${tag}>`, "i"))?.[1]?.trim();

  const imapHost = extractTag(imapBlock[1], "hostname");
  const imapPortStr = extractTag(imapBlock[1], "port");
  const imapSocket = extractTag(imapBlock[1], "socketType") ?? "SSL";
  const smtpHost = extractTag(smtpBlock[1], "hostname");
  const smtpPortStr = extractTag(smtpBlock[1], "port");
  const smtpSocket = extractTag(smtpBlock[1], "socketType") ?? "SSL";

  if (!imapHost || !smtpHost) return null;

  const displayName =
    xml.match(/<displayShortName>([^<]+)<\/displayShortName>/i)?.[1]?.trim() ||
    xml.match(/<displayName>([^<]+)<\/displayName>/i)?.[1]?.trim() ||
    "Auto-discovered Mail Server";

  return {
    found: true,
    source: "ispdb",
    providerLabel: displayName,
    imapHost,
    imapPort: Number.parseInt(imapPortStr ?? "993", 10) || 993,
    imapEncryption: mapSocketType(imapSocket),
    smtpHost,
    smtpPort: Number.parseInt(smtpPortStr ?? "465", 10) || 465,
    smtpEncryption: mapSocketType(smtpSocket),
    username: email,
  };
}

async function fetchAutoconfig(url: string, email: string): Promise<DiscoveryResult | null> {
  try {
    const safeUrl = await validateSafeHttpUrl(url);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(safeUrl.toString(), {
      method: "GET",
      redirect: "manual", // Defend against open redirect SSRF bypasses
      signal: controller.signal,
      headers: { Accept: "application/xml, text/xml" },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > 100_000) return null;
    return parseAutoconfigXml(text, email);
  } catch {
    return null;
  }
}

async function trySrvDiscovery(
  domain: string,
  email: string
): Promise<DiscoveryResult | null> {
  try {
    const [imapSrv, smtpSrv] = await Promise.allSettled([
      dns.resolveSrv(`_imaps._tcp.${domain}`),
      dns.resolveSrv(`_submissions._tcp.${domain}`),
    ]);
    const imapBest =
      imapSrv.status === "fulfilled" && imapSrv.value.length > 0
        ? imapSrv.value.sort((a, b) => a.priority - b.priority)[0]
        : null;
    const smtpBest =
      smtpSrv.status === "fulfilled" && smtpSrv.value.length > 0
        ? smtpSrv.value.sort((a, b) => a.priority - b.priority)[0]
        : null;

    if (imapBest && smtpBest) {
      return {
        found: true,
        source: "srv",
        providerLabel: `DNS SRV (${domain})`,
        imapHost: imapBest.name.replace(/\.$/, ""),
        imapPort: imapBest.port || 993,
        imapEncryption: "ssl_tls",
        smtpHost: smtpBest.name.replace(/\.$/, ""),
        smtpPort: smtpBest.port || 465,
        smtpEncryption: smtpBest.port === 587 ? "starttls" : "ssl_tls",
        username: email,
      };
    }
  } catch {
    // SRV lookup optional
  }
  return null;
}

/**
 * Discovers IMAP/SMTP settings for an email address using:
 * 1. Well-known provider presets (Gmail, Microsoft 365, Yahoo, Zoho, Titan, Namecheap, etc.)
 * 2. DNS MX inspection matched against major hosting providers
 * 3. DNS SRV records (_imaps._tcp / _submissions._tcp)
 * 4. Domain autoconfig XML endpoints (Mozilla ISPDB / cPanel style) with strict SSRF protection
 * 5. cPanel/standard hosting fallback suggestion (mail.<domain>)
 */
export async function discoverEmailSettings(
  emailAddress: string
): Promise<DiscoveryResult> {
  const email = emailAddress.trim().toLowerCase();
  const atIndex = email.lastIndexOf("@");
  if (atIndex < 1 || atIndex === email.length - 1) {
    return {
      found: false,
      source: "none",
      providerLabel: null,
      notes: "Enter a valid email address.",
    };
  }

  const domain = email.slice(atIndex + 1);

  // 1. Direct domain preset
  const directPreset = PROVIDER_PRESETS.find((p) => p.domains.includes(domain));
  if (directPreset) {
    return {
      found: true,
      source: "preset",
      providerLabel: directPreset.providerLabel,
      imapHost: directPreset.imapHost,
      imapPort: directPreset.imapPort,
      imapEncryption: directPreset.imapEncryption,
      smtpHost: directPreset.smtpHost,
      smtpPort: directPreset.smtpPort,
      smtpEncryption: directPreset.smtpEncryption,
      username: email,
      notes: directPreset.notes,
    };
  }

  // 2. MX Lookup for custom business domains hosted on Google, M365, Zoho, Namecheap, etc.
  try {
    const mxRecords = await dns.resolveMx(domain);
    const sorted = mxRecords.sort((a, b) => a.priority - b.priority);
    for (const mx of sorted) {
      const exchange = mx.exchange.toLowerCase();
      const matched = PROVIDER_PRESETS.find((p) =>
        p.mxKeywords?.some((kw) => exchange.includes(kw))
      );
      if (matched) {
        return {
          found: true,
          source: "mx",
          providerLabel: matched.providerLabel,
          imapHost: matched.imapHost,
          imapPort: matched.imapPort,
          imapEncryption: matched.imapEncryption,
          smtpHost: matched.smtpHost,
          smtpPort: matched.smtpPort,
          smtpEncryption: matched.smtpEncryption,
          username: email,
          notes: matched.notes,
        };
      }
    }
  } catch {
    // Continue to SRV/autoconfig
  }

  // 3. RFC 6186 SRV Records
  const srv = await trySrvDiscovery(domain, email);
  if (srv) return srv;

  // 4. Autoconfig XML (domain-hosted + Thunderbird ISPDB)
  const autoconfigUrls = [
    `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(email)}`,
    `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml`,
    `https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`,
  ];
  for (const url of autoconfigUrls) {
    const xmlResult = await fetchAutoconfig(url, email);
    if (xmlResult) return xmlResult;
  }

  // 5. Common cPanel / standard mail host heuristic (only if mail.<domain> resolves safely)
  try {
    const candidate = `mail.${domain}`;
    const addrs = await dns.resolve4(candidate);
    if (addrs.length > 0) {
      return {
        found: true,
        source: "heuristic",
        providerLabel: `Standard Mail / cPanel (${candidate})`,
        imapHost: candidate,
        imapPort: 993,
        imapEncryption: "ssl_tls",
        smtpHost: candidate,
        smtpPort: 465,
        smtpEncryption: "ssl_tls",
        username: email,
        notes:
          "Suggested standard cPanel IMAP/SMTP configuration. Verify with Test Connection or switch to manual setup if your host uses custom ports.",
      };
    }
  } catch {
    // Not resolvable
  }

  return {
    found: false,
    source: "none",
    providerLabel: null,
    username: email,
    notes:
      "Automatic discovery could not detect mail server settings for this domain. Please enter your IMAP and SMTP details manually.",
  };
}
