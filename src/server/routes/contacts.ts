import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { store } from "../db/store.ts";
import { requireAuth, requireUserScope } from "../middleware/auth.ts";
import { assertFeatureEntitled } from "../services/entitlement.ts";
import {
  buildContactImportPreview,
  generateContactsCsvExport,
  generateContactsCsvTemplate,
} from "../services/csvContacts.ts";
import { recordAudit } from "../services/audit.ts";
import type { PublicContact, PublicContactGroup } from "../../shared/types.ts";

export const contactsRouter = Router();

contactsRouter.use(requireAuth());
contactsRouter.use(requireUserScope);

const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
});

const contactPayloadSchema = z.object({
  groupId: z.string().uuid().nullable().optional(),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  emailAddress: z.string().trim().email().max(255),
  phoneNumber: z.string().trim().max(50).optional(),
  company: z.string().trim().max(160).optional(),
  jobTitle: z.string().trim().max(160).optional(),
  notes: z.string().trim().max(2000).optional(),
  isFavorite: z.boolean().optional(),
});

const groupSchema = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(300).optional(),
});

const commitImportSchema = z.object({
  rows: z
    .array(
      z.object({
        firstName: z.string().trim().max(100).optional().default(""),
        lastName: z.string().trim().max(100).optional().default(""),
        email: z.string().trim().email().max(255),
        phone: z.string().trim().max(50).optional().default(""),
        company: z.string().trim().max(160).optional().default(""),
        jobTitle: z.string().trim().max(160).optional().default(""),
        notes: z.string().trim().max(2000).optional().default(""),
        groupName: z.string().trim().max(100).optional().default(""),
        isFavorite: z.boolean().optional().default(false),
      })
    )
    .min(1)
    .max(500),
  skipDuplicates: z.boolean().optional().default(true),
});

function toPublicGroup(
  g: Awaited<ReturnType<typeof store.listContactGroups>>[number]
): PublicContactGroup {
  return {
    id: g.id,
    name: g.name,
    description: g.description,
    createdAt: g.createdAt.toISOString(),
  };
}

function toPublicContact(
  c: Awaited<ReturnType<typeof store.listContacts>>[number],
  groupMap: Map<string, string>
): PublicContact {
  return {
    id: c.id,
    groupId: c.groupId,
    groupName: c.groupId ? (groupMap.get(c.groupId) ?? null) : null,
    firstName: c.firstName,
    lastName: c.lastName,
    emailAddress: c.emailAddress,
    phoneNumber: c.phoneNumber,
    company: c.company,
    jobTitle: c.jobTitle,
    notes: c.notes,
    isFavorite: c.isFavorite,
    createdAt: c.createdAt.toISOString(),
    updatedAt: c.updatedAt.toISOString(),
  };
}

contactsRouter.get("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const search = typeof req.query.search === "string" ? req.query.search : undefined;
    const groupId = typeof req.query.groupId === "string" ? req.query.groupId : undefined;
    const favoriteOnly = req.query.favorite === "true";

    const [groups, rows] = await Promise.all([
      store.listContactGroups(tenant.id, user.id),
      store.listContacts(tenant.id, user.id, { search, groupId, favoriteOnly }),
    ]);
    const groupMap = new Map(groups.map((g) => [g.id, g.name]));

    res.json({
      groups: groups.map(toPublicGroup),
      contacts: rows.map((c) => toPublicContact(c, groupMap)),
    });
  } catch (err) {
    next(err);
  }
});

// Lightweight suggestions endpoint for email compose autocomplete
contactsRouter.get("/suggestions", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const rows = await store.listContacts(tenant.id, user.id, {
      search: q || undefined,
    });
    res.json({
      suggestions: rows.slice(0, 10).map((c) => ({
        id: c.id,
        name: `${c.firstName} ${c.lastName}`.trim() || c.emailAddress,
        email: c.emailAddress,
        company: c.company,
        isFavorite: c.isFavorite,
      })),
    });
  } catch (err) {
    next(err);
  }
});

contactsRouter.get("/groups", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const groups = await store.listContactGroups(tenant.id, user.id);
    res.json({ groups: groups.map(toPublicGroup) });
  } catch (err) {
    next(err);
  }
});

contactsRouter.post("/groups", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "contacts_management");

    const input = groupSchema.parse(req.body);
    try {
      const created = await store.createContactGroup({
        tenantId: tenant.id,
        userId: user.id,
        name: input.name,
        description: input.description,
      });
      res.status(201).json({ group: toPublicGroup(created) });
    } catch (err) {
      if ((err as Error).message.includes("already exists")) {
        res.status(409).json({
          error: (err as Error).message,
          code: "DUPLICATE_GROUP",
        });
        return;
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

contactsRouter.delete("/groups/:groupId", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const ok = await store.deleteContactGroup(
      tenant.id,
      user.id,
      req.params.groupId
    );
    if (!ok) {
      res.status(404).json({ error: "Contact group not found.", code: "NOT_FOUND" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

contactsRouter.get("/import/template", (_req, res) => {
  const csv = generateContactsCsvTemplate();
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="mailharbor-contacts-template.csv"'
  );
  res.send(csv);
});

contactsRouter.get("/export", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const search = typeof req.query.search === "string" ? req.query.search : undefined;
    const groupId = typeof req.query.groupId === "string" ? req.query.groupId : undefined;
    const favoriteOnly = req.query.favorite === "true";

    const [groups, rows] = await Promise.all([
      store.listContactGroups(tenant.id, user.id),
      store.listContacts(tenant.id, user.id, { search, groupId, favoriteOnly }),
    ]);
    const groupMap = new Map(groups.map((g) => [g.id, g.name]));
    const csv = generateContactsCsvExport(rows, groupMap);
    const stamp = new Date().toISOString().slice(0, 10);

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "contacts.exported",
      resourceType: "contact",
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: { count: rows.length },
    });

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="mailharbor-contacts-${stamp}.csv"`
    );
    res.send(csv);
  } catch (err) {
    next(err);
  }
});

contactsRouter.post(
  "/import/preview",
  csvUpload.single("file"),
  async (req, res, next) => {
    try {
      const { tenant, user } = req.auth!;
      await assertFeatureEntitled(
        tenant.id,
        "contact_import",
        "CSV contact import requires the Starter plan or higher."
      );

      let csvText = "";
      if (req.file) {
        csvText = req.file.buffer.toString("utf8");
      } else if (typeof req.body?.csvText === "string") {
        csvText = req.body.csvText;
      }
      if (!csvText.trim()) {
        res.status(400).json({
          error: "Please upload a CSV file or paste CSV content to preview.",
          code: "CSV_REQUIRED",
        });
        return;
      }

      const existing = await store.listContacts(tenant.id, user.id);
      const existingEmails = new Set(existing.map((c) => c.emailAddress.toLowerCase()));
      try {
        const preview = buildContactImportPreview(csvText, existingEmails);
        res.json({ preview });
      } catch (parseErr) {
        res.status(400).json({
          error: (parseErr as Error).message,
          code: "CSV_INVALID",
        });
      }
    } catch (err) {
      next(err);
    }
  }
);

contactsRouter.post("/import/commit", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(
      tenant.id,
      "contact_import",
      "CSV contact import requires the Starter plan or higher."
    );

    const input = commitImportSchema.parse(req.body);
    const existingContacts = await store.listContacts(tenant.id, user.id);
    const existingByEmail = new Map(
      existingContacts.map((c) => [c.emailAddress.toLowerCase(), c])
    );
    const existingGroups = await store.listContactGroups(tenant.id, user.id);
    const groupByName = new Map(
      existingGroups.map((g) => [g.name.trim().toLowerCase(), g])
    );

    let importedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    const seen = new Set<string>();

    for (const row of input.rows) {
      const email = row.email.trim().toLowerCase();
      if (seen.has(email)) {
        skippedCount += 1;
        continue;
      }
      seen.add(email);

      let groupId: string | null = null;
      if (row.groupName?.trim()) {
        const key = row.groupName.trim().toLowerCase();
        let group = groupByName.get(key);
        if (!group) {
          group = await store.createContactGroup({
            tenantId: tenant.id,
            userId: user.id,
            name: row.groupName.trim(),
          });
          groupByName.set(key, group);
        }
        groupId = group.id;
      }

      const duplicate = existingByEmail.get(email);
      if (duplicate) {
        if (input.skipDuplicates) {
          skippedCount += 1;
          continue;
        }
        await store.updateContact(tenant.id, user.id, duplicate.id, {
          firstName: row.firstName || duplicate.firstName,
          lastName: row.lastName || duplicate.lastName,
          phoneNumber: row.phone || duplicate.phoneNumber,
          company: row.company || duplicate.company,
          jobTitle: row.jobTitle || duplicate.jobTitle,
          notes: row.notes || duplicate.notes,
          groupId: groupId ?? duplicate.groupId,
          isFavorite: row.isFavorite ?? duplicate.isFavorite,
        });
        updatedCount += 1;
        continue;
      }

      const created = await store.createContact({
        tenantId: tenant.id,
        userId: user.id,
        groupId,
        firstName: row.firstName || "",
        lastName: row.lastName || "",
        emailAddress: email,
        phoneNumber: row.phone || "",
        company: row.company || "",
        jobTitle: row.jobTitle || "",
        notes: row.notes || "",
        isFavorite: row.isFavorite ?? false,
      });
      existingByEmail.set(email, created);
      importedCount += 1;
    }

    await recordAudit({
      tenantId: tenant.id,
      actorUserId: user.id,
      actorType: "user",
      action: "contacts.imported",
      resourceType: "contact",
      outcome: "success",
      ipAddress: req.ip || null,
      metadata: { importedCount, updatedCount, skippedCount },
    });

    res.json({ importedCount, updatedCount, skippedCount });
  } catch (err) {
    next(err);
  }
});

contactsRouter.post("/", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "contacts_management");

    const input = contactPayloadSchema.parse(req.body);
    try {
      const created = await store.createContact({
        tenantId: tenant.id,
        userId: user.id,
        groupId: input.groupId ?? null,
        firstName: input.firstName ?? "",
        lastName: input.lastName ?? "",
        emailAddress: input.emailAddress.toLowerCase(),
        phoneNumber: input.phoneNumber ?? "",
        company: input.company ?? "",
        jobTitle: input.jobTitle ?? "",
        notes: input.notes ?? "",
        isFavorite: input.isFavorite ?? false,
      });
      const groups = await store.listContactGroups(tenant.id, user.id);
      const groupMap = new Map(groups.map((g) => [g.id, g.name]));
      res.status(201).json({ contact: toPublicContact(created, groupMap) });
    } catch (err) {
      if ((err as Error).message.includes("already exists")) {
        res.status(409).json({
          error: (err as Error).message,
          code: "DUPLICATE_CONTACT",
        });
        return;
      }
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

contactsRouter.patch("/:id", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    await assertFeatureEntitled(tenant.id, "contacts_management");

    const existing = await store.findContactById(tenant.id, user.id, req.params.id);
    if (!existing) {
      res.status(404).json({ error: "Contact not found.", code: "NOT_FOUND" });
      return;
    }

    const input = contactPayloadSchema.partial().parse(req.body);
    if (
      input.emailAddress &&
      input.emailAddress.toLowerCase() !== existing.emailAddress
    ) {
      const clash = await store.findContactByEmail(
        tenant.id,
        user.id,
        input.emailAddress
      );
      if (clash) {
        res.status(409).json({
          error: "Another contact already uses this email address.",
          code: "DUPLICATE_CONTACT",
        });
        return;
      }
    }

    const updated = await store.updateContact(tenant.id, user.id, req.params.id, {
      groupId: input.groupId !== undefined ? input.groupId : undefined,
      firstName: input.firstName,
      lastName: input.lastName,
      emailAddress: input.emailAddress?.toLowerCase(),
      phoneNumber: input.phoneNumber,
      company: input.company,
      jobTitle: input.jobTitle,
      notes: input.notes,
      isFavorite: input.isFavorite,
    });
    const groups = await store.listContactGroups(tenant.id, user.id);
    const groupMap = new Map(groups.map((g) => [g.id, g.name]));
    res.json({ contact: toPublicContact(updated!, groupMap) });
  } catch (err) {
    next(err);
  }
});

contactsRouter.delete("/:id", async (req, res, next) => {
  try {
    const { tenant, user } = req.auth!;
    const ok = await store.deleteContact(tenant.id, user.id, req.params.id);
    if (!ok) {
      res.status(404).json({ error: "Contact not found.", code: "NOT_FOUND" });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
