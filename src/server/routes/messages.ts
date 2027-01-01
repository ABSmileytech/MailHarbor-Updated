import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { config } from "../config.ts";
import { store } from "../db/store.ts";
import { requireAuth, requireMailboxPermission } from "../middleware/auth.ts";
import {
  archiveMessage,
  deleteMessage,
  exportFolderToMbox,
  fetchMessageDetail,
  listFolderMessages,
  moveMessage,
  updateMessageFlags,
} from "../services/imapService.ts";
import { sendMailViaAccount } from "../services/smtpService.ts";
import { recordAudit } from "../services/audit.ts";

export const messagesRouter = Router();

messagesRouter.use(requireAuth());

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: config.maxAttachmentSizeMb * 1024 * 1024,
    files: 10,
  },
});

const emailListSchema = z
  .array(z.string().trim().email("One or more recipient email addresses are invalid."))
  .max(100);

function parseAddressField(raw: unknown): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => String(x).trim()).filter(Boolean);
  }
  const str = String(raw).trim();
  if (!str) return [];
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => String(x).trim()).filter(Boolean);
      }
    } catch {
      // Fall through to comma split
    }
  }
  return str
    .split(/[,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function sanitizeDownloadFilename(name: string): string {
  return name.replace(/[\r\n"\\/:*?<>|]/g, "_").slice(0, 180) || "attachment";
}

messagesRouter.get("/:accountId", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const { accountId } = req.params;
    if (!(await requireMailboxPermission(req, res, accountId, "canRead"))) return;
    const account = await store.findEmailAccount(tenant.id, accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    const folderPath = String(req.query.folder || "INBOX");
    const page = Number.parseInt(String(req.query.page || "1"), 10) || 1;
    const pageSize = Number.parseInt(String(req.query.pageSize || "25"), 10) || 25;
    const search = req.query.search ? String(req.query.search) : undefined;
    const unreadOnly = req.query.unreadOnly === "true";

    const result = await listFolderMessages(tenant.id, accountId, {
      folderPath,
      page,
      pageSize,
      search,
      unreadOnly,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

messagesRouter.get("/:accountId/export.mbox", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const { accountId } = req.params;
    if (!(await requireMailboxPermission(req, res, accountId, "canRead"))) return;
    const account = await store.findEmailAccount(tenant.id, accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    const folderPath = String(req.query.folder || "INBOX").trim() || "INBOX";
    const result = await exportFolderToMbox(tenant.id, accountId, folderPath, 500);

    const safeAccount = sanitizeDownloadFilename(account.emailAddress.replace(/@/g, "_at_"));
    const safeFolder = sanitizeDownloadFilename(folderPath.replace(/[\\/]+/g, "_"));
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `${safeAccount}-${safeFolder}-${stamp}.mbox`;

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "messages.exported_mbox",
      resourceType: "email_account",
      resourceId: accountId,
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: {
        folder: folderPath,
        exportedCount: result.exportedCount,
        totalCount: result.totalCount,
        truncated: result.truncated,
      },
    });

    res.setHeader("Content-Type", "application/mbox; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Export-Message-Count", String(result.exportedCount));
    res.setHeader("X-Export-Total-Count", String(result.totalCount));
    res.setHeader("X-Export-Truncated", result.truncated ? "true" : "false");
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Disposition, X-Export-Message-Count, X-Export-Total-Count, X-Export-Truncated"
    );
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(result.mbox);
  } catch (err) {
    next(err);
  }
});

messagesRouter.get("/:accountId/:uid", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const { accountId } = req.params;
    if (!(await requireMailboxPermission(req, res, accountId, "canRead"))) return;
    const uid = Number.parseInt(req.params.uid, 10);
    if (!Number.isInteger(uid) || uid <= 0) {
      res.status(400).json({ error: "Invalid message UID.", code: "INVALID_UID" });
      return;
    }

    const account = await store.findEmailAccount(tenant.id, accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    const folderPath = String(req.query.folder || "INBOX");
    const { detail } = await fetchMessageDetail(
      tenant.id,
      accountId,
      folderPath,
      uid
    );
    res.json({ message: detail });
  } catch (err) {
    next(err);
  }
});

messagesRouter.get(
  "/:accountId/:uid/attachments/:attachmentId",
  async (req, res, next) => {
    try {
      const { tenant } = req.auth!;
      const { accountId, attachmentId } = req.params;
      if (!(await requireMailboxPermission(req, res, accountId, "canRead"))) return;
      const uid = Number.parseInt(req.params.uid, 10);
      if (!Number.isInteger(uid) || uid <= 0) {
        res.status(400).json({ error: "Invalid message UID.", code: "INVALID_UID" });
        return;
      }

      const account = await store.findEmailAccount(tenant.id, accountId);
      if (!account) {
        res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
        return;
      }

      const folderPath = String(req.query.folder || "INBOX");
      const { rawAttachments } = await fetchMessageDetail(
        tenant.id,
        accountId,
        folderPath,
        uid
      );
      const target = rawAttachments.find((a) => a.id === attachmentId);
      if (!target) {
        res.status(404).json({ error: "Attachment not found.", code: "NOT_FOUND" });
        return;
      }

      const safeFilename = sanitizeDownloadFilename(target.filename);
      res.setHeader("Content-Type", target.contentType || "application/octet-stream");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${safeFilename}"`
      );
      res.send(target.content);
    } catch (err) {
      next(err);
    }
  }
);

const flagSchema = z.object({
  folder: z.string().min(1),
  action: z.enum(["read", "unread", "star", "unstar", "answered"]),
});

messagesRouter.patch("/:accountId/:uid/flags", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    if (!(await requireMailboxPermission(req, res, req.params.accountId, "canRead"))) return;
    const uid = Number.parseInt(req.params.uid, 10);
    const input = flagSchema.parse(req.body);
    const account = await store.findEmailAccount(tenant.id, req.params.accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    await updateMessageFlags(
      tenant.id,
      req.params.accountId,
      input.folder,
      uid,
      input.action
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

const moveSchema = z.object({
  fromFolder: z.string().min(1),
  toFolder: z.string().min(1),
});

messagesRouter.post("/:accountId/:uid/move", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    if (!(await requireMailboxPermission(req, res, req.params.accountId, "canManageFolders"))) return;
    const uid = Number.parseInt(req.params.uid, 10);
    const input = moveSchema.parse(req.body);
    const account = await store.findEmailAccount(tenant.id, req.params.accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    await moveMessage(
      tenant.id,
      req.params.accountId,
      input.fromFolder,
      uid,
      input.toFolder
    );
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

messagesRouter.post("/:accountId/:uid/archive", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    if (!(await requireMailboxPermission(req, res, req.params.accountId, "canManageFolders"))) return;
    const uid = Number.parseInt(req.params.uid, 10);
    const folder = String(req.body?.folder || "INBOX");
    const account = await store.findEmailAccount(tenant.id, req.params.accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    const archived = await archiveMessage(
      tenant.id,
      req.params.accountId,
      folder,
      uid
    );
    if (!archived) {
      res.status(400).json({
        error: "This mail server does not have an Archive folder.",
        code: "ARCHIVE_UNSUPPORTED",
      });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

messagesRouter.delete("/:accountId/:uid", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    if (!(await requireMailboxPermission(req, res, req.params.accountId, "canManageFolders"))) return;
    const uid = Number.parseInt(req.params.uid, 10);
    const folder = String(req.query.folder || "INBOX");
    const account = await store.findEmailAccount(tenant.id, req.params.accountId);
    if (!account) {
      res.status(404).json({ error: "Email account not found.", code: "NOT_FOUND" });
      return;
    }

    await deleteMessage(tenant.id, req.params.accountId, folder, uid);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

messagesRouter.post(
  "/:accountId/send",
  upload.array("attachments", 10),
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      const { accountId } = req.params;
      if (!(await requireMailboxPermission(req, res, accountId, "canSend"))) return;
      const account = await store.findEmailAccount(tenant.id, accountId);
      if (!account) {
        res.status(404).json({
          error: "Selected sending account was not found in your workspace.",
          code: "NOT_FOUND",
        });
        return;
      }

      const to = emailListSchema.parse(parseAddressField(req.body.to));
      const cc = emailListSchema.parse(parseAddressField(req.body.cc));
      const bcc = emailListSchema.parse(parseAddressField(req.body.bcc));
      if (to.length === 0) {
        res.status(400).json({
          error: "At least one recipient in the To field is required.",
          code: "MISSING_RECIPIENT",
        });
        return;
      }

      const files = (req.files as Express.Multer.File[]) || [];
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      const maxTotalBytes = config.maxTotalAttachmentsMb * 1024 * 1024;
      if (totalBytes > maxTotalBytes) {
        res.status(400).json({
          error: `Combined attachment size exceeds the ${config.maxTotalAttachmentsMb} MB limit.`,
          code: "ATTACHMENTS_TOO_LARGE",
        });
        return;
      }

      const subject = String(req.body.subject || "").slice(0, 500);
      const html = req.body.html ? String(req.body.html) : undefined;
      const text = req.body.text ? String(req.body.text) : undefined;
      const inReplyTo = req.body.inReplyTo
        ? String(req.body.inReplyTo)
        : undefined;
      const references = req.body.references
        ? String(req.body.references)
        : undefined;
      const draftId = req.body.draftId ? String(req.body.draftId) : undefined;

      const sent = await sendMailViaAccount({
        tenantId: tenant.id,
        accountId,
        to,
        cc,
        bcc,
        subject,
        html,
        text,
        inReplyTo,
        references,
        attachments: files.map((f) => ({
          filename: sanitizeDownloadFilename(f.originalname),
          content: f.buffer,
          contentType: f.mimetype || "application/octet-stream",
        })),
      });

      if (draftId) {
        await store.deleteDraft(tenant.id, draftId);
      }

      await recordAudit({
        tenantId: tenant.id,
        actorUserId: user.id,
        actorType: "user",
        action: "message.sent",
        resourceType: "email_account",
        resourceId: accountId,
        outcome: "success",
        ipAddress: req.ip || null,
        metadata: {
          from: account.emailAddress,
          recipientCount: to.length + cc.length + bcc.length,
          attachmentCount: files.length,
        },
      });

      res.json({
        ok: true,
        messageId: sent.messageId,
        accepted: sent.accepted,
      });
    } catch (err) {
      next(err);
    }
  }
);
