import { ImapFlow, type ListResponse } from "imapflow";
import { simpleParser } from "mailparser";
import { store } from "../db/store.ts";
import { decryptSecret } from "../security/crypto.ts";
import {
  SsrfProtectionError,
  validateMailServerHost,
} from "../security/ssrf.ts";
import type {
  ConnectionTestStep,
  EmailAddress,
  EncryptionMethod,
  FolderRole,
  MessageAttachment,
  MessageDetail,
  MessageSummary,
  PublicFolder,
} from "../../shared/types.ts";

interface ImapCredentialsConfig {
  host: string;
  port: number;
  encryption: EncryptionMethod;
  username: string;
  password: string;
}

interface PooledClient {
  client: ImapFlow;
  lastUsedAt: number;
  inUse: boolean;
  key: string;
}

const MAX_IDLE_MS = 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
const MAX_POOL_SIZE = 40;
const pool = new Map<string, PooledClient>();

const evictTimer = setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of pool.entries()) {
    if (!entry.inUse && now - entry.lastUsedAt > MAX_IDLE_MS) {
      pool.delete(key);
      entry.client.logout().catch(() => entry.client.close());
    }
  }
}, 20_000);
evictTimer.unref?.();

function mapFolderRole(box: ListResponse): FolderRole {
  const special = (box.specialUse || "").toLowerCase();
  const pathLower = box.path.toLowerCase();
  const nameLower = box.name.toLowerCase();

  if (special === "\\inbox" || pathLower === "inbox") return "inbox";
  if (special === "\\sent" || /sent/.test(nameLower)) return "sent";
  if (special === "\\drafts" || /draft/.test(nameLower)) return "drafts";
  if (special === "\\trash" || /trash|deleted|bin/.test(nameLower)) return "trash";
  if (special === "\\junk" || /spam|junk/.test(nameLower)) return "spam";
  if (special === "\\archive" || /archive|all mail/.test(nameLower)) return "archive";
  return "custom";
}

function normalizeAddresses(
  addrs?: Array<{ name?: string; address?: string }>
): EmailAddress[] {
  if (!addrs) return [];
  return addrs
    .filter((a) => Boolean(a.address))
    .map((a) => ({
      name: a.name || undefined,
      address: a.address || "",
    }));
}

function sanitizeMailError(err: unknown): string {
  if (err instanceof SsrfProtectionError) return err.message;
  const msg = (err as { message?: string; responseText?: string })?.responseText ||
    (err as { message?: string })?.message ||
    "Unable to connect to the mail server.";
  // Never reflect credentials back in error messages
  return msg
    .replace(/password\s*[:=]\s*\S+/gi, "password=[REDACTED]")
    .slice(0, 220);
}

async function createConnectedClient(
  cfg: ImapCredentialsConfig
): Promise<ImapFlow> {
  const validated = await validateMailServerHost(cfg.host, cfg.port);

  const client = new ImapFlow({
    host: validated.hostname,
    port: cfg.port,
    secure: cfg.encryption === "ssl_tls",
    doSTARTTLS: cfg.encryption === "starttls",
    auth: {
      user: cfg.username,
      pass: cfg.password,
    },
    logger: false,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: 30_000,
    servername: validated.hostname,
    tls: {
      rejectUnauthorized: true,
      servername: validated.hostname,
    },
  });

  client.on("error", () => {
    // Prevent unhandled EventEmitter errors from crashing the process
  });

  await client.connect();
  return client;
}

export async function testImapConnection(
  cfg: ImapCredentialsConfig
): Promise<{ step: ConnectionTestStep; ok: boolean; folderCount?: number }> {
  const start = Date.now();
  let client: ImapFlow | null = null;
  try {
    await validateMailServerHost(cfg.host, cfg.port);
    client = await createConnectedClient(cfg);
    const mailboxes = await client.list();
    await client.logout();
    return {
      ok: true,
      folderCount: mailboxes.length,
      step: {
        name: "IMAP Connection & Authentication",
        status: "passed",
        latencyMs: Date.now() - start,
        message: `Authenticated via ${cfg.encryption.toUpperCase()} on ${cfg.host}:${cfg.port}. Discovered ${mailboxes.length} folders.`,
      },
    };
  } catch (err) {
    if (client) {
      try {
        client.close();
      } catch {
        // ignore
      }
    }
    return {
      ok: false,
      step: {
        name: "IMAP Connection & Authentication",
        status: "failed",
        latencyMs: Date.now() - start,
        message: sanitizeMailError(err),
      },
    };
  }
}

async function getAccountImapConfig(
  tenantId: string,
  accountId: string
): Promise<ImapCredentialsConfig> {
  const account = await store.findEmailAccount(tenantId, accountId);
  if (!account) {
    throw new Error("Connected email account not found.");
  }
  const creds = await store.findMailboxCredentials(tenantId, accountId);
  if (!creds) {
    throw new Error("Encrypted credentials not found for this email account.");
  }
  const password = decryptSecret({
    ciphertext: creds.imapCiphertext,
    iv: creds.imapIv,
    authTag: creds.imapAuthTag,
    keyVersion: creds.keyVersion,
  });

  return {
    host: account.imapHost,
    port: account.imapPort,
    encryption: account.imapEncryption,
    username: account.imapUsername,
    password,
  };
}

/**
 * Executes an IMAP operation with a pooled connection per tenant+mailbox.
 * Automatically retries once on transient dropped sockets.
 */
async function withImapClient<T>(
  tenantId: string,
  accountId: string,
  fn: (client: ImapFlow) => Promise<T>
): Promise<T> {
  const poolKey = `${tenantId}:${accountId}`;

  const tryAcquire = async (): Promise<{ client: ImapFlow; entry: PooledClient }> => {
    const existing = pool.get(poolKey);
    if (existing && !existing.inUse && existing.client.usable) {
      existing.inUse = true;
      existing.lastUsedAt = Date.now();
      return { client: existing.client, entry: existing };
    }

    // Evict oldest idle connection if pool is full
    if (pool.size >= MAX_POOL_SIZE) {
      const oldest = [...pool.entries()]
        .filter(([, e]) => !e.inUse)
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
      if (oldest) {
        pool.delete(oldest[0]);
        oldest[1].client.logout().catch(() => oldest[1].client.close());
      }
    }

    const cfg = await getAccountImapConfig(tenantId, accountId);
    const client = await createConnectedClient(cfg);
    const entry: PooledClient = {
      client,
      lastUsedAt: Date.now(),
      inUse: true,
      key: poolKey,
    };
    if (!pool.has(poolKey)) {
      pool.set(poolKey, entry);
    }
    return { client, entry };
  };

  let attempt = 0;
  while (attempt < 2) {
    attempt += 1;
    let entry: PooledClient | null = null;
    try {
      const acquired = await tryAcquire();
      entry = acquired.entry;
      const result = await fn(acquired.client);
      entry.inUse = false;
      entry.lastUsedAt = Date.now();
      if (pool.get(poolKey) !== entry) {
        entry.client.logout().catch(() => entry?.client.close());
      }
      return result;
    } catch (err) {
      if (entry) {
        if (pool.get(poolKey) === entry) {
          pool.delete(poolKey);
        }
        try {
          entry.client.close();
        } catch {
          // ignore
        }
      }
      const isTransient =
        attempt === 1 &&
        !(err instanceof SsrfProtectionError) &&
        /socket|closed|timeout|reset|connection/i.test((err as Error).message || "");
      if (!isTransient) {
        await store.updateEmailAccount(tenantId, accountId, {
          status: "error",
          lastError: sanitizeMailError(err),
        });
        throw new Error(sanitizeMailError(err));
      }
    }
  }
  throw new Error("Unable to communicate with IMAP server.");
}

export function evictAccountImapConnection(
  tenantId: string,
  accountId: string
): void {
  const poolKey = `${tenantId}:${accountId}`;
  const entry = pool.get(poolKey);
  if (entry) {
    pool.delete(poolKey);
    entry.client.logout().catch(() => entry.client.close());
  }
}

export async function syncAccountFolders(
  tenantId: string,
  accountId: string
): Promise<PublicFolder[]> {
  const folders = await withImapClient(tenantId, accountId, async (client) => {
    const list = await client.list();
    const mapped: Array<{
      path: string;
      name: string;
      role: FolderRole;
      delimiter: string;
      totalCount: number;
      unseenCount: number;
    }> = [];

    for (const box of list) {
      let totalCount = 0;
      let unseenCount = 0;
      if (!box.flags?.has("\\Noselect")) {
        try {
          const st = await client.status(box.path, {
            messages: true,
            unseen: true,
          });
          if (st) {
            totalCount = st.messages ?? 0;
            unseenCount = st.unseen ?? 0;
          }
        } catch {
          // Some servers disallow STATUS on specific virtual folders
        }
      }
      mapped.push({
        path: box.path,
        name: box.name,
        role: mapFolderRole(box),
        delimiter: box.delimiter || "/",
        totalCount,
        unseenCount,
      });
    }
    return mapped;
  });

  const saved = await store.replaceFolders(tenantId, accountId, folders);
  await store.updateEmailAccount(tenantId, accountId, {
    status: "connected",
    lastError: null,
    lastSyncedAt: new Date(),
  });

  const roleOrder: Record<FolderRole, number> = {
    inbox: 0,
    sent: 1,
    drafts: 2,
    archive: 3,
    spam: 4,
    trash: 5,
    custom: 6,
  };

  return saved
    .sort((a, b) => {
      const diff = roleOrder[a.role] - roleOrder[b.role];
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    })
    .map((f) => ({
      id: f.id,
      path: f.path,
      name: f.name,
      role: f.role,
      delimiter: f.delimiter,
      totalCount: f.totalCount,
      unseenCount: f.unseenCount,
    }));
}

export async function listFolderMessages(
  tenantId: string,
  accountId: string,
  options: {
    folderPath: string;
    page?: number;
    pageSize?: number;
    search?: string;
    unreadOnly?: boolean;
  }
): Promise<{
  messages: MessageSummary[];
  total: number;
  page: number;
  pageSize: number;
  hasMore: boolean;
}> {
  const page = Math.max(1, options.page ?? 1);
  const pageSize = Math.min(50, Math.max(10, options.pageSize ?? 25));

  return withImapClient(tenantId, accountId, async (client) => {
    const lock = await client.getMailboxLock(options.folderPath);
    try {
      const searchQuery: Record<string, unknown> = {};
      if (options.unreadOnly) {
        searchQuery.seen = false;
      }
      if (options.search?.trim()) {
        searchQuery.or = [
          { subject: options.search.trim() },
          { from: options.search.trim() },
          { text: options.search.trim() },
        ];
      }

      const useSearch = Object.keys(searchQuery).length > 0;
      const uidsRaw = useSearch
        ? await client.search(searchQuery, { uid: true })
        : await client.search({ all: true }, { uid: true });
      const uids = Array.isArray(uidsRaw) ? [...uidsRaw].sort((a, b) => b - a) : [];
      const total = uids.length;

      const start = (page - 1) * pageSize;
      const slice = uids.slice(start, start + pageSize);
      if (slice.length === 0) {
        return {
          messages: [],
          total,
          page,
          pageSize,
          hasMore: false,
        };
      }

      const summaries: MessageSummary[] = [];
      for await (const msg of client.fetch(
        slice,
        {
          uid: true,
          envelope: true,
          flags: true,
          size: true,
          bodyStructure: true,
          internalDate: true,
        },
        { uid: true }
      )) {
        const hasAttachments = hasAttachmentPart(msg.bodyStructure);
        const rawDate = msg.envelope?.date || msg.internalDate || new Date();
        const dateIso =
          rawDate instanceof Date
            ? rawDate.toISOString()
            : new Date(rawDate).toISOString();

        summaries.push({
          uid: msg.uid,
          messageId: msg.envelope?.messageId || null,
          folderPath: options.folderPath,
          from: normalizeAddresses(msg.envelope?.from),
          to: normalizeAddresses(msg.envelope?.to),
          cc: normalizeAddresses(msg.envelope?.cc),
          subject: msg.envelope?.subject || "(No subject)",
          preview: hasAttachments ? "Contains attachment" : "",
          date: dateIso,
          seen: msg.flags?.has("\\Seen") ?? false,
          flagged: msg.flags?.has("\\Flagged") ?? false,
          answered: msg.flags?.has("\\Answered") ?? false,
          hasAttachments,
          size: msg.size ?? 0,
        });
      }

      summaries.sort((a, b) => b.uid - a.uid);

      return {
        messages: summaries,
        total,
        page,
        pageSize,
        hasMore: start + slice.length < total,
      };
    } finally {
      lock.release();
    }
  });
}

function hasAttachmentPart(structure: unknown): boolean {
  if (!structure || typeof structure !== "object") return false;
  const node = structure as {
    disposition?: string;
    childNodes?: unknown[];
    type?: string;
  };
  if (node.disposition?.toLowerCase() === "attachment") return true;
  if (Array.isArray(node.childNodes)) {
    return node.childNodes.some(hasAttachmentPart);
  }
  return false;
}

export async function fetchMessageDetail(
  tenantId: string,
  accountId: string,
  folderPath: string,
  uid: number
): Promise<{
  detail: MessageDetail;
  rawAttachments: Array<{
    id: string;
    filename: string;
    contentType: string;
    size: number;
    content: Buffer;
  }>;
}> {
  return withImapClient(tenantId, accountId, async (client) => {
    const lock = await client.getMailboxLock(folderPath);
    try {
      const msg = await client.fetchOne(
        String(uid),
        { uid: true, source: true, flags: true, internalDate: true },
        { uid: true }
      );
      if (!msg || !msg.source) {
        throw new Error("Message not found on the mail server.");
      }

      const parsed = await simpleParser(msg.source);

      // Mark as seen upon opening
      if (!msg.flags?.has("\\Seen")) {
        await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
      }

      let htmlBody = typeof parsed.html === "string" ? parsed.html : null;
      const safeInlineImageTypes = new Set([
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/gif",
      ]);

      const downloadableAttachments: typeof parsed.attachments = [];
      for (const att of parsed.attachments || []) {
        const cleanCid = att.cid?.replace(/^<|>$/g, "").trim();
        const isInlineCidRef = Boolean(
          cleanCid &&
            htmlBody &&
            (htmlBody.includes(`cid:${cleanCid}`) || att.related)
        );
        if (
          isInlineCidRef &&
          cleanCid &&
          htmlBody &&
          safeInlineImageTypes.has((att.contentType || "").toLowerCase()) &&
          att.content &&
          att.content.length <= 2 * 1024 * 1024
        ) {
          const dataUri = `data:${att.contentType};base64,${att.content.toString("base64")}`;
          htmlBody = htmlBody.split(`cid:${cleanCid}`).join(dataUri);
          continue;
        }
        downloadableAttachments.push(att);
      }

      const rawAttachments = downloadableAttachments.map((att, idx) => ({
        id: `${idx}-${att.checksum || idx}`,
        filename: att.filename || `attachment-${idx + 1}`,
        contentType: att.contentType || "application/octet-stream",
        size: att.size || att.content?.length || 0,
        content: att.content,
      }));

      const attachments: MessageAttachment[] = rawAttachments.map((a) => ({
        id: a.id,
        filename: a.filename,
        contentType: a.contentType,
        size: a.size,
      }));

      const toAddrs = Array.isArray(parsed.to)
        ? parsed.to.flatMap((x) => normalizeAddresses(x.value))
        : normalizeAddresses(parsed.to?.value);
      const ccAddrs = Array.isArray(parsed.cc)
        ? parsed.cc.flatMap((x) => normalizeAddresses(x.value))
        : normalizeAddresses(parsed.cc?.value);
      const bccAddrs = Array.isArray(parsed.bcc)
        ? parsed.bcc.flatMap((x) => normalizeAddresses(x.value))
        : normalizeAddresses(parsed.bcc?.value);
      const replyToAddrs = normalizeAddresses(parsed.replyTo?.value);

      const safeHeaders: Record<string, string> = {};
      if (parsed.headers) {
        for (const [key, val] of parsed.headers.entries()) {
          if (
            ["from", "to", "cc", "date", "subject", "reply-to", "message-id"].includes(
              key.toLowerCase()
            )
          ) {
            safeHeaders[key] = typeof val === "string" ? val : String(val);
          }
        }
      }

      const refs = Array.isArray(parsed.references)
        ? parsed.references
        : parsed.references
          ? [parsed.references]
          : [];

      const detail: MessageDetail = {
        uid,
        messageId: parsed.messageId || null,
        inReplyTo: parsed.inReplyTo || null,
        references: refs,
        folderPath,
        from: normalizeAddresses(parsed.from?.value),
        to: toAddrs,
        cc: ccAddrs,
        bcc: bccAddrs,
        replyTo: replyToAddrs,
        subject: parsed.subject || "(No subject)",
        date: (() => {
          const raw = parsed.date || msg.internalDate || new Date();
          return raw instanceof Date
            ? raw.toISOString()
            : new Date(raw).toISOString();
        })(),
        seen: true,
        flagged: msg.flags?.has("\\Flagged") ?? false,
        answered: msg.flags?.has("\\Answered") ?? false,
        html: htmlBody,
        text: parsed.text || "",
        attachments,
        headers: safeHeaders,
      };

      return { detail, rawAttachments };
    } finally {
      lock.release();
    }
  });
}

export async function updateMessageFlags(
  tenantId: string,
  accountId: string,
  folderPath: string,
  uid: number,
  action: "read" | "unread" | "star" | "unstar" | "answered"
): Promise<void> {
  await withImapClient(tenantId, accountId, async (client) => {
    const lock = await client.getMailboxLock(folderPath);
    try {
      const range = String(uid);
      switch (action) {
        case "read":
          await client.messageFlagsAdd(range, ["\\Seen"], { uid: true });
          break;
        case "unread":
          await client.messageFlagsRemove(range, ["\\Seen"], { uid: true });
          break;
        case "star":
          await client.messageFlagsAdd(range, ["\\Flagged"], { uid: true });
          break;
        case "unstar":
          await client.messageFlagsRemove(range, ["\\Flagged"], { uid: true });
          break;
        case "answered":
          await client.messageFlagsAdd(range, ["\\Answered"], { uid: true });
          break;
      }
    } finally {
      lock.release();
    }
  });
}

export async function moveMessage(
  tenantId: string,
  accountId: string,
  fromFolder: string,
  uid: number,
  destinationFolder: string
): Promise<void> {
  await withImapClient(tenantId, accountId, async (client) => {
    const lock = await client.getMailboxLock(fromFolder);
    try {
      await client.messageMove(String(uid), destinationFolder, { uid: true });
    } finally {
      lock.release();
    }
  });
}

export async function deleteMessage(
  tenantId: string,
  accountId: string,
  folderPath: string,
  uid: number
): Promise<void> {
  const folders = await store.listFolders(tenantId, accountId);
  const trashFolder = folders.find((f) => f.role === "trash");

  await withImapClient(tenantId, accountId, async (client) => {
    const lock = await client.getMailboxLock(folderPath);
    try {
      if (trashFolder && trashFolder.path !== folderPath) {
        await client.messageMove(String(uid), trashFolder.path, { uid: true });
      } else {
        await client.messageDelete(String(uid), { uid: true });
      }
    } finally {
      lock.release();
    }
  });
}

export async function archiveMessage(
  tenantId: string,
  accountId: string,
  folderPath: string,
  uid: number
): Promise<boolean> {
  const folders = await store.listFolders(tenantId, accountId);
  const archiveFolder = folders.find((f) => f.role === "archive");
  if (!archiveFolder) return false;
  await moveMessage(tenantId, accountId, folderPath, uid, archiveFolder.path);
  return true;
}

export async function appendSentMessage(
  tenantId: string,
  accountId: string,
  rawMessage: Buffer
): Promise<void> {
  const folders = await store.listFolders(tenantId, accountId);
  const sentFolder = folders.find((f) => f.role === "sent");
  if (!sentFolder) return;
  try {
    await withImapClient(tenantId, accountId, async (client) => {
      await client.append(sentFolder.path, rawMessage, ["\\Seen"]);
    });
  } catch {
    // Non-fatal if the server automatically saves sent mail or disallows APPEND
  }
}

export function formatMboxEntry(
  rawSource: Buffer | string,
  senderAddress?: string | null,
  internalDate?: Date | string | null
): string {
  const safeSender =
    (senderAddress || "")
      .replace(/[\r\n\s<>]+/g, "")
      .slice(0, 200) || "MAILER-DAEMON";
  const parsedDate =
    internalDate instanceof Date
      ? internalDate
      : internalDate
        ? new Date(internalDate)
        : new Date();
  const validDate = Number.isNaN(parsedDate.getTime()) ? new Date() : parsedDate;
  const asctime = validDate.toUTCString().replace(/,/g, "");
  // Convert UTC string ("Fri 01 Jan 2027 00:00:00 GMT") to RFC 4155 ctime format ("Fri Jan  1 00:00:00 2027")
  const match = asctime.match(/^(\w{3})\s+(\d{1,2})\s+(\w{3})\s+(\d{4})\s+(\d{2}:\d{2}:\d{2})/);
  const day = match ? match[2].padStart(2, " ") : " 1";
  const envelopeDate = match
    ? `${match[1]} ${match[3]} ${day} ${match[5]} ${match[4]}`
    : "Thu Jan  1 00:00:00 1970";

  const bodyText = Buffer.isBuffer(rawSource)
    ? rawSource.toString("utf8")
    : String(rawSource || "");
  // mboxrd quoting prevents embedded "From " lines from splitting messages on import
  const normalized = bodyText.replace(/\r?\n/g, "\r\n").replace(/^(>*From )/gm, ">$1");
  const trailing = normalized.endsWith("\r\n") ? "\r\n" : "\r\n\r\n";
  return `From ${safeSender} ${envelopeDate}\r\n${normalized}${trailing}`;
}

export async function exportFolderToMbox(
  tenantId: string,
  accountId: string,
  folderPath: string,
  maxMessages = 500
): Promise<{ mbox: string; exportedCount: number; totalCount: number; truncated: boolean }> {
  const safeCap = Math.min(Math.max(1, maxMessages), 1000);
  return withImapClient(tenantId, accountId, async (client) => {
    const lock = await client.getMailboxLock(folderPath);
    try {
      const searchResult = await client.search({ all: true }, { uid: true });
      const allUids = Array.isArray(searchResult) ? searchResult : [];
      const totalCount = allUids.length;
      if (totalCount === 0) {
        return { mbox: "", exportedCount: 0, totalCount: 0, truncated: false };
      }

      const selectedUids =
        totalCount > safeCap ? allUids.slice(totalCount - safeCap) : allUids;
      const truncated = totalCount > safeCap;

      const chunks: string[] = [];
      let exportedCount = 0;

      for await (const msg of client.fetch(
        selectedUids,
        { uid: true, source: true, envelope: true, internalDate: true },
        { uid: true }
      )) {
        if (!msg.source) continue;
        const sender = msg.envelope?.from?.[0]?.address || "MAILER-DAEMON";
        chunks.push(formatMboxEntry(msg.source, sender, msg.internalDate));
        exportedCount += 1;
      }

      return {
        mbox: chunks.join(""),
        exportedCount,
        totalCount,
        truncated,
      };
    } finally {
      lock.release();
    }
  });
}
