import crypto from "node:crypto";
import sharp from "sharp";
import { config } from "../config.ts";

export const MAX_PROFILE_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB
const ALLOWED_MIME_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export class ImageValidationError extends Error {
  statusCode: number;
  code: string;
  constructor(message: string, code = "INVALID_IMAGE", statusCode = 400) {
    super(message);
    this.name = "ImageValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ProcessedProfileImage {
  dataUrl: string;
  mimeType: string;
  storageProvider: "database" | "cloudinary";
  storageKey: string | null;
  byteSize: number;
  width: number;
  height: number;
}

export function sniffImageMimeType(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // WebP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

async function uploadToCloudinary(
  buffer: Buffer,
  folder: string
): Promise<{ url: string; publicId: string } | null> {
  const cloudName = config.cloudinary.cloudName();
  const apiKey = config.cloudinary.apiKey();
  const apiSecret = config.cloudinary.apiSecret();
  if (!cloudName || !apiKey || !apiSecret) return null;

  const timestamp = Math.floor(Date.now() / 1000).toString();
  const publicId = `${folder}/${crypto.randomUUID()}`;
  const signPayload = `public_id=${publicId}&timestamp=${timestamp}${apiSecret}`;
  const signature = crypto
    .createHash("sha1")
    .update(signPayload)
    .digest("hex");

  const form = new FormData();
  const blob = new Blob([new Uint8Array(buffer)], { type: "image/webp" });
  form.append("file", blob, "avatar.webp");
  form.append("api_key", apiKey);
  form.append("timestamp", timestamp);
  form.append("public_id", publicId);
  form.append("signature", signature);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`;
  const res = await fetch(endpoint, { method: "POST", body: form });
  if (!res.ok) {
    throw new Error(`Image storage upload failed (status ${res.status}).`);
  }
  const data = (await res.json()) as { secure_url?: string; public_id?: string };
  if (!data.secure_url || !data.public_id) {
    throw new Error("Image storage returned an incomplete response.");
  }
  return { url: data.secure_url, publicId: data.public_id };
}

/**
 * Validates magic bytes, size limit, strips metadata, resizes to 256x256 WebP,
 * and stores in Cloudinary (when configured) or as an internal database WebP data URL.
 */
export async function processAndStoreProfileImage(
  buffer: Buffer,
  tenantId: string
): Promise<ProcessedProfileImage> {
  if (!buffer || buffer.length === 0) {
    throw new ImageValidationError("Please select an image file to upload.", "IMAGE_REQUIRED");
  }
  if (buffer.length > MAX_PROFILE_IMAGE_BYTES) {
    throw new ImageValidationError("Profile picture must be 2 MB or smaller.", "IMAGE_TOO_LARGE");
  }
  const detectedMime = sniffImageMimeType(buffer);
  if (!detectedMime || !ALLOWED_MIME_TYPES.has(detectedMime)) {
    throw new ImageValidationError("Only PNG, JPEG, and WebP images are allowed.", "INVALID_IMAGE_TYPE");
  }

  // Re-encode through sharp to strip EXIF/metadata and normalize dimensions
  const resized = await sharp(buffer, { limitInputPixels: 25_000_000 })
    .rotate()
    .resize(256, 256, { fit: "cover", position: "center" })
    .webp({ quality: 84 })
    .toBuffer();

  // Attempt optional Cloudinary upload for persistent object storage
  const cloudResult = await uploadToCloudinary(
    resized,
    `mailharbor/profiles/${tenantId}`
  );
  if (cloudResult) {
    return {
      dataUrl: cloudResult.url,
      mimeType: "image/webp",
      storageProvider: "cloudinary",
      storageKey: cloudResult.publicId,
      byteSize: resized.length,
      width: 256,
      height: 256,
    };
  }

  const dataUrl = `data:image/webp;base64,${resized.toString("base64")}`;
  return {
    dataUrl,
    mimeType: "image/webp",
    storageProvider: "database",
    storageKey: null,
    byteSize: resized.length,
    width: 256,
    height: 256,
  };
}
