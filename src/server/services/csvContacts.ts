import type { ContactImportPreviewRow } from "../../shared/types.ts";

export const CONTACT_CSV_HEADERS = [
  "first_name",
  "last_name",
  "email",
  "phone",
  "company",
  "job_title",
  "notes",
  "group",
  "favorite",
] as const;

export function generateContactsCsvTemplate(): string {
  const header = CONTACT_CSV_HEADERS.join(",");
  const sample = [
    "Ada",
    "Okafor",
    "ada@example.com",
    "+234 800 000 0000",
    "Harbor Logistics",
    "Operations Lead",
    "Primary vendor contact",
    "Vendors",
    "true",
  ]
    .map((v) => `"${v.replace(/"/g, '""')}"`)
    .join(",");
  return `${header}\n${sample}\n`;
}

export interface ExportableContact {
  firstName: string;
  lastName: string;
  emailAddress: string;
  phoneNumber: string;
  company: string;
  jobTitle: string;
  notes: string;
  groupId: string | null;
  isFavorite: boolean;
}

function escapeCsvCell(raw: string): string {
  const str = String(raw ?? "");
  // Prevent spreadsheet formula injection (CWE-1236) while keeping readable values.
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * Generates an RFC-4180 CSV export using the same headers accepted by CSV import.
 */
export function generateContactsCsvExport(
  contacts: ExportableContact[],
  groupMap: Map<string, string>
): string {
  const lines: string[] = [CONTACT_CSV_HEADERS.join(",")];
  for (const c of contacts) {
    const groupName = c.groupId ? (groupMap.get(c.groupId) ?? "") : "";
    const row = [
      c.firstName,
      c.lastName,
      c.emailAddress,
      c.phoneNumber,
      c.company,
      c.jobTitle,
      c.notes,
      groupName,
      c.isFavorite ? "true" : "false",
    ].map(escapeCsvCell);
    lines.push(row.join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Parses an RFC-4180 CSV string into rows of string arrays.
 */
export function parseCsv(content: string): string[][] {
  const clean = content.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    const next = clean[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r" && next === "\n") {
      row.push(cell);
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
      i += 1;
    } else if (ch === "\n" || ch === "\r") {
      row.push(cell);
      if (row.some((v) => v.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  row.push(cell);
  if (row.some((v) => v.trim() !== "")) rows.push(row);
  return rows;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeHeader(h: string): string {
  return h
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function parseBooleanFlag(value: string): boolean {
  const v = value.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export interface ParsedContactImportResult {
  rows: ContactImportPreviewRow[];
  totalRows: number;
  validCount: number;
  duplicateCount: number;
  invalidCount: number;
}

export function buildContactImportPreview(
  csvText: string,
  existingEmails: Set<string>,
  maxRows = 500
): ParsedContactImportResult {
  const rawRows = parseCsv(csvText);
  if (rawRows.length === 0) {
    throw new Error("The CSV file is empty.");
  }

  const headers = rawRows[0].map(normalizeHeader);
  const emailIdx = headers.findIndex((h) =>
    ["email", "email_address", "e_mail"].includes(h)
  );
  if (emailIdx === -1) {
    throw new Error('CSV must contain an "email" column header.');
  }

  const findCol = (aliases: string[]) =>
    headers.findIndex((h) => aliases.includes(h));

  const firstIdx = findCol(["first_name", "firstname", "first"]);
  const lastIdx = findCol(["last_name", "lastname", "last", "surname"]);
  const phoneIdx = findCol(["phone", "phone_number", "mobile", "telephone"]);
  const companyIdx = findCol(["company", "organization", "org"]);
  const titleIdx = findCol(["job_title", "title", "role", "position"]);
  const notesIdx = findCol(["notes", "note", "comments"]);
  const groupIdx = findCol(["group", "group_name", "category", "label"]);
  const favIdx = findCol(["favorite", "favourite", "starred"]);

  const dataRows = rawRows.slice(1, maxRows + 1);
  const seenEmails = new Set<string>();
  const previewRows: ContactImportPreviewRow[] = [];
  let validCount = 0;
  let duplicateCount = 0;
  let invalidCount = 0;

  for (let i = 0; i < dataRows.length; i += 1) {
    const r = dataRows[i];
    const get = (idx: number) => (idx >= 0 ? (r[idx] ?? "").trim() : "");

    const email = get(emailIdx).toLowerCase();
    const firstName = get(firstIdx).slice(0, 100);
    const lastName = get(lastIdx).slice(0, 100);
    const phone = get(phoneIdx).slice(0, 50);
    const company = get(companyIdx).slice(0, 160);
    const jobTitle = get(titleIdx).slice(0, 160);
    const notes = get(notesIdx).slice(0, 2000);
    const groupName = get(groupIdx).slice(0, 100);
    const isFavorite = favIdx >= 0 ? parseBooleanFlag(get(favIdx)) : false;

    const errors: string[] = [];
    if (!email) {
      errors.push("Missing email address");
    } else if (!EMAIL_RE.test(email)) {
      errors.push("Invalid email format");
    }

    let duplicateReason: "existing" | "in_file" | null = null;
    if (email && errors.length === 0) {
      if (existingEmails.has(email)) {
        duplicateReason = "existing";
      } else if (seenEmails.has(email)) {
        duplicateReason = "in_file";
      }
      seenEmails.add(email);
    }

    const valid = errors.length === 0;
    if (!valid) invalidCount += 1;
    else if (duplicateReason) duplicateCount += 1;
    else validCount += 1;

    previewRows.push({
      rowNumber: i + 2,
      firstName,
      lastName,
      email,
      phone,
      company,
      jobTitle,
      notes,
      groupName,
      isFavorite,
      valid,
      duplicateReason,
      errors,
    });
  }

  return {
    rows: previewRows,
    totalRows: previewRows.length,
    validCount,
    duplicateCount,
    invalidCount,
  };
}
