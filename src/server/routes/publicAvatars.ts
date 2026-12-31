import { Router } from "express";
import { store } from "../db/store.ts";

export const publicAvatarsRouter = Router();

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
]);

/**
 * Public read-only endpoint serving a mailbox's configured profile picture.
 * Contains strictly the image bytes — zero credentials, emails, or tenant data.
 */
publicAvatarsRouter.get("/:accountId", async (req, res, next) => {
  try {
    const accountId = req.params.accountId;
    if (!/^[0-9a-f-]{36}$/i.test(accountId)) {
      res.status(404).end();
      return;
    }

    const record = await store.findPublicAvatarByAccountId(accountId);
    if (!record || !record.avatarDataUrl || !record.avatarMimeType) {
      res.status(404).end();
      return;
    }

    const mime = record.avatarMimeType.toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) {
      res.status(404).end();
      return;
    }

    const commaIndex = record.avatarDataUrl.indexOf(",");
    const base64 =
      commaIndex >= 0
        ? record.avatarDataUrl.slice(commaIndex + 1)
        : record.avatarDataUrl;
    const buffer = Buffer.from(base64, "base64");

    res.setHeader("Content-Type", mime);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "public, max-age=3600");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(buffer);
  } catch (err) {
    next(err);
  }
});
