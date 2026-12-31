import { Router } from "express";
import { z } from "zod";
import { store } from "../db/store.ts";
import {
  getMailboxPermissions,
  requireAuth,
  requireMailboxPermission,
} from "../middleware/auth.ts";
import type { PublicDraft } from "../../shared/types.ts";

export const draftsRouter = Router();

draftsRouter.use(requireAuth());

const draftSchema = z.object({
  id: z.string().uuid().optional(),
  emailAccountId: z.string().min(1, "Select a sending account."),
  toAddresses: z.array(z.string().trim()).default([]),
  ccAddresses: z.array(z.string().trim()).default([]),
  bccAddresses: z.array(z.string().trim()).default([]),
  subject: z.string().max(500).default(""),
  bodyHtml: z.string().default(""),
  bodyText: z.string().default(""),
  inReplyTo: z.string().nullable().optional(),
  referencesHeader: z.string().nullable().optional(),
  attachmentNames: z.array(z.string()).default([]),
});

function toPublicDraft(d: {
  id: string;
  emailAccountId: string;
  toAddresses: string[];
  ccAddresses: string[];
  bccAddresses: string[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  inReplyTo: string | null;
  referencesHeader: string | null;
  attachmentNames: string[];
  createdAt: Date;
  updatedAt: Date;
}): PublicDraft {
  return {
    id: d.id,
    emailAccountId: d.emailAccountId,
    toAddresses: d.toAddresses,
    ccAddresses: d.ccAddresses,
    bccAddresses: d.bccAddresses,
    subject: d.subject,
    bodyHtml: d.bodyHtml,
    bodyText: d.bodyText,
    inReplyTo: d.inReplyTo,
    referencesHeader: d.referencesHeader,
    attachmentNames: d.attachmentNames,
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  };
}

draftsRouter.get("/", async (req, res, next) => {
  try {
    const { tenant, user, role, sessionScope, scopedEmailAccountId } = req.auth!;
    const requestedAccountId = req.query.accountId
      ? String(req.query.accountId)
      : undefined;
    if (requestedAccountId) {
      if (!(await requireMailboxPermission(req, res, requestedAccountId, "canView"))) {
        return;
      }
    }
    const effectiveAccountId =
      sessionScope === "mailbox"
        ? scopedEmailAccountId || undefined
        : requestedAccountId;
    let rows = await store.listDrafts(tenant.id, effectiveAccountId);
    if (sessionScope === "user" && role === "member" && !effectiveAccountId) {
      const assignments = await store.listMailboxAssignments(tenant.id, {
        userId: user.id,
      });
      const allowedIds = new Set(
        assignments.filter((a) => a.canView).map((a) => a.emailAccountId)
      );
      rows = rows.filter((d) => allowedIds.has(d.emailAccountId));
    }
    res.json({ drafts: rows.map(toPublicDraft) });
  } catch (err) {
    next(err);
  }
});

draftsRouter.post("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const input = draftSchema.parse(req.body);
    if (!(await requireMailboxPermission(req, res, input.emailAccountId, "canSend"))) {
      return;
    }
    const account = await store.findEmailAccount(
      tenant.id,
      input.emailAccountId
    );
    if (!account) {
      res.status(404).json({
        error: "Connected email account not found.",
        code: "NOT_FOUND",
      });
      return;
    }

    const saved = await store.upsertDraft({
      id: input.id,
      tenantId: tenant.id,
      userId: user.id,
      emailAccountId: input.emailAccountId,
      toAddresses: input.toAddresses,
      ccAddresses: input.ccAddresses,
      bccAddresses: input.bccAddresses,
      subject: input.subject,
      bodyHtml: input.bodyHtml,
      bodyText: input.bodyText,
      inReplyTo: input.inReplyTo ?? null,
      referencesHeader: input.referencesHeader ?? null,
      remoteDraftUid: null,
      attachmentNames: input.attachmentNames,
    });
    res.status(input.id ? 200 : 201).json({ draft: toPublicDraft(saved) });
  } catch (err) {
    next(err);
  }
});

draftsRouter.delete("/:draftId", async (req, res, next) => {
  try {
    const { tenant } = req.auth!;
    const existing = await store.findDraft(tenant.id, req.params.draftId);
    if (!existing) {
      res.status(404).json({ error: "Draft not found.", code: "NOT_FOUND" });
      return;
    }
    const perms = await getMailboxPermissions(req, existing.emailAccountId);
    if (!perms || !perms.canSend) {
      res.status(403).json({
        error: "You do not have access to delete this draft.",
        code: "MAILBOX_ACCESS_DENIED",
      });
      return;
    }
    await store.deleteDraft(tenant.id, req.params.draftId);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
