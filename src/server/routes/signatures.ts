import { Router } from "express";
import { z } from "zod";
import { store } from "../db/store.ts";
import { requireAuth, requireUserScope } from "../middleware/auth.ts";
import { assertFeatureEntitled } from "../services/entitlement.ts";
import {
  buildSignatureHtmlFromFields,
  sanitizeLogoUrl,
  sanitizeSafeUrl,
  sanitizeSignatureHtml,
} from "../services/htmlSignature.ts";
import { recordAudit } from "../services/audit.ts";
import type { PublicEmailSignature } from "../../shared/types.ts";

export const signaturesRouter = Router();

signaturesRouter.use(requireAuth());
signaturesRouter.use(requireUserScope);

const socialLinkSchema = z.object({
  label: z.string().trim().min(1).max(60),
  url: z.string().trim().min(1).max(500),
});

const signaturePayloadSchema = z.object({
  name: z.string().trim().min(1).max(120),
  emailAccountId: z.string().uuid().nullable().optional(),
  fullName: z.string().trim().max(160).optional(),
  jobTitle: z.string().trim().max(160).optional(),
  company: z.string().trim().max(160).optional(),
  phone: z.string().trim().max(60).optional(),
  website: z.string().trim().max(300).optional(),
  socialLinks: z.array(socialLinkSchema).max(10).optional(),
  logoUrl: z.string().trim().max(250_000).optional(),
  htmlContent: z.string().max(100_000).optional(),
  useStructuredFields: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  isDefaultReply: z.boolean().optional(),
  isDefaultForward: z.boolean().optional(),
});

function toPublicSignature(
  sig: Awaited<ReturnType<typeof store.listSignatures>>[number]
): PublicEmailSignature {
  return {
    id: sig.id,
    emailAccountId: sig.emailAccountId,
    name: sig.name,
    fullName: sig.fullName,
    jobTitle: sig.jobTitle,
    company: sig.company,
    phone: sig.phoneNumber,
    website: sig.website,
    socialLinks: (sig.socialLinks || []).map((s) => ({
      label: s.platform,
      url: s.url,
    })),
    logoUrl: sig.logoUrl ?? "",
    htmlContent: sig.htmlContent,
    isDefault: sig.isDefault,
    isDefaultReply: sig.isDefaultReply,
    isDefaultForward: sig.isDefaultForward,
    createdAt: sig.createdAt.toISOString(),
    updatedAt: sig.updatedAt.toISOString(),
  };
}

signaturesRouter.get("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const rows = await store.listSignatures(tenant.id, user.id);
    res.json({ signatures: rows.map(toPublicSignature) });
  } catch (err) {
    next(err);
  }
});

signaturesRouter.post("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "custom_signatures");

    const existingCount = await store.countUserSignatures(tenant.id, user.id);
    if (existingCount >= 1) {
      await assertFeatureEntitled(
        tenant.id,
        "multiple_signatures",
        "Creating multiple email signatures requires the Starter plan or higher. Your existing signature is preserved."
      );
    }

    const input = signaturePayloadSchema.parse(req.body);

    if (input.emailAccountId) {
      const account = await store.findEmailAccount(tenant.id, input.emailAccountId);
      if (!account) {
        res.status(404).json({
          error: "Selected email account was not found in this workspace.",
          code: "MAILBOX_NOT_FOUND",
        });
        return;
      }
    }

    const safeSocials = (input.socialLinks ?? [])
      .map((s) => ({ label: s.label.trim(), url: sanitizeSafeUrl(s.url) }))
      .filter((s) => s.label && s.url);
    const safeWebsite = sanitizeSafeUrl(input.website);
    const safeLogo = sanitizeLogoUrl(input.logoUrl);

    const htmlContent =
      input.htmlContent && !input.useStructuredFields
        ? sanitizeSignatureHtml(input.htmlContent)
        : buildSignatureHtmlFromFields({
            fullName: input.fullName,
            jobTitle: input.jobTitle,
            company: input.company,
            phone: input.phone,
            website: safeWebsite,
            socialLinks: safeSocials,
            logoUrl: safeLogo,
          });

    const created = await store.createSignature({
      tenantId: tenant.id,
      userId: user.id,
      emailAccountId: input.emailAccountId ?? null,
      name: input.name,
      fullName: input.fullName ?? "",
      jobTitle: input.jobTitle ?? "",
      company: input.company ?? "",
      phoneNumber: input.phone ?? "",
      website: safeWebsite,
      socialLinks: safeSocials.map((s) => ({ platform: s.label, url: s.url })),
      logoUrl: safeLogo || null,
      htmlContent,
      textContent: htmlContent.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
      isDefault: input.isDefault ?? existingCount === 0,
      isDefaultReply: input.isDefaultReply ?? false,
      isDefaultForward: input.isDefaultForward ?? false,
    });

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "signature.created",
      resourceType: "email_signature",
      resourceId: created.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.status(201).json({ signature: toPublicSignature(created) });
  } catch (err) {
    next(err);
  }
});

signaturesRouter.patch("/:id", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "custom_signatures");

    const existing = await store.findSignature(tenant.id, user.id, req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Signature not found.", code: "NOT_FOUND" });
      return;
    }

    const input = signaturePayloadSchema.partial().parse(req.body);

    if (input.emailAccountId) {
      const account = await store.findEmailAccount(tenant.id, input.emailAccountId);
      if (!account) {
        res.status(404).json({
          error: "Selected email account was not found in this workspace.",
          code: "MAILBOX_NOT_FOUND",
        });
        return;
      }
    }

    const nextFullName = input.fullName ?? existing.fullName;
    const nextJobTitle = input.jobTitle ?? existing.jobTitle;
    const nextCompany = input.company ?? existing.company;
    const nextPhone = input.phone ?? existing.phoneNumber;
    const nextWebsite =
      input.website !== undefined ? sanitizeSafeUrl(input.website) : existing.website;
    const nextSocials =
      input.socialLinks !== undefined
        ? input.socialLinks
            .map((s) => ({ label: s.label.trim(), url: sanitizeSafeUrl(s.url) }))
            .filter((s) => s.label && s.url)
        : (existing.socialLinks || []).map((s) => ({
            label: s.platform,
            url: s.url,
          }));
    const nextLogo =
      input.logoUrl !== undefined
        ? sanitizeLogoUrl(input.logoUrl)
        : (existing.logoUrl ?? "");

    const nextHtml =
      input.htmlContent !== undefined && !input.useStructuredFields
        ? sanitizeSignatureHtml(input.htmlContent)
        : input.useStructuredFields ||
            input.fullName !== undefined ||
            input.jobTitle !== undefined ||
            input.company !== undefined ||
            input.phone !== undefined ||
            input.website !== undefined ||
            input.socialLinks !== undefined ||
            input.logoUrl !== undefined
          ? buildSignatureHtmlFromFields({
              fullName: nextFullName,
              jobTitle: nextJobTitle,
              company: nextCompany,
              phone: nextPhone,
              website: nextWebsite,
              socialLinks: nextSocials,
              logoUrl: nextLogo,
            })
          : existing.htmlContent;

    const updated = await store.updateSignature(tenant.id, user.id, req.params.id, {
      name: input.name,
      emailAccountId:
        input.emailAccountId !== undefined ? input.emailAccountId : undefined,
      fullName: nextFullName,
      jobTitle: nextJobTitle,
      company: nextCompany,
      phoneNumber: nextPhone,
      website: nextWebsite,
      socialLinks: nextSocials.map((s) => ({ platform: s.label, url: s.url })),
      logoUrl: nextLogo || null,
      htmlContent: nextHtml,
      textContent: nextHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
      isDefault: input.isDefault,
      isDefaultReply: input.isDefaultReply,
      isDefaultForward: input.isDefaultForward,
    });

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "signature.updated",
      resourceType: "email_signature",
      resourceId: req.params.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.json({ signature: toPublicSignature(updated!) });
  } catch (err) {
    next(err);
  }
});

signaturesRouter.delete("/:id", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const ok = await store.deleteSignature(tenant.id, user.id, req.params.id);
    if (!ok) {
      res.status(404).json({ error: "Signature not found.", code: "NOT_FOUND" });
      return;
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "signature.deleted",
      resourceType: "email_signature",
      resourceId: req.params.id,
      outcome: "success",
      ipAddress: req.ip || null,
    });

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
