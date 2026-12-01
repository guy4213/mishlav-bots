/**
 * New leads from a Gold export (.xlsx) uploaded in the dashboard (Guy, 1.12: until Gold is connected, a Mishlav rep
 * uploads Gold's Excel once a month or so - often the whole list again). Only leads we don't have are loaded:
 *
 *   - its Gold record id is already here               -> "existing": skipped, its bot state and history untouched
 *   - one of its phones is already on another lead, or
 *     on an earlier row of the same file (the same person
 *     twice in Gold, under another id)                  -> "duplicate": not loaded
 *   - the same record id twice in the file              -> counted once
 *   - no record id / no phone we can dial               -> not loaded
 *
 * The name is never compared: two people may share one; one phone is one person (or a number we already called).
 * The file's columns are Gold's export, mapped by settings.yaml gold_import (as scripts/gold-sample-to-sql.py).
 */
import readXlsxFile from "read-excel-file/node";
import type { Settings } from "@mishlav/shared";
import { type Contact, isPlaceholderPhone, toE164 } from "./contacts";

export const GOLD_FIELDS: (keyof Contact)[] = [
  "gold_record_id",
  "national_id",
  "company",
  "full_name",
  "email",
  "phone",
  "phone2",
  "phone3",
  "notes",
  "city",
  "address",
  "address2",
  "department",
  "requested_course",
  "source",
  "status",
];
const PHONE_FIELDS = new Set<keyof Contact>(["phone", "phone2", "phone3"]);

/** A file we can't read as Gold's export: the message says what is wrong, in Hebrew, for the person uploading. */
export class ImportFileError extends Error {
  constructor(readonly message_he: string) {
    super(message_he);
  }
}

/** What is already here: every lead's record id, and every phone (normalised) with the lead it is on. */
export interface ExistingKeys {
  ids: Set<string>;
  phones: Map<string, string>;
}

export interface ImportPlan {
  /** data rows in the file */
  rows: number;
  /** to load */
  fresh: Contact[];
  /** record id already here */
  existing: number;
  /** a phone already on another lead (or on an earlier row): the row, and the lead it matched */
  duplicates: { gold_record_id: string; full_name: string | null; phone: string; same_as: string }[];
  /** the same record id again in the file */
  repeated: number;
  /** no record id */
  noId: number;
  /** no phone that can be dialed (empty, invalid, 050-0000000) */
  noPhone: { gold_record_id: string; full_name: string | null }[];
}

const cell = (v: unknown, field: keyof Contact): string | null => {
  if (v === null || v === undefined) return null;
  let s = v instanceof Date ? v.toISOString() : String(v).trim();
  // a phone kept as a number in Excel lost its leading 0: 534271418 -> 0534271418
  if (PHONE_FIELDS.has(field) && typeof v === "number" && /^[2-9]\d{7,8}$/.test(s)) s = `0${s}`;
  return s === "" || s === "Empty" ? null : s; // Gold writes "Empty" in empty cities
};

/** Gold's export -> its leads, one per data row. Throws ImportFileError when it isn't Gold's export. */
export async function readGoldExcel(file: Buffer, gi: Settings["gold_import"]): Promise<Contact[]> {
  let sheets: Awaited<ReturnType<typeof readXlsxFile>>;
  try {
    sheets = await readXlsxFile(file);
  } catch {
    throw new ImportFileError("הקובץ לא נפתח כקובץ אקסל (xlsx). צריך לייצא מגולד לאקסל ולהעלות את הקובץ כמו שהוא.");
  }
  const sheet = sheets.find((s) => s.sheet === gi.sheet) ?? sheets[0];
  const [head, ...body] = sheet?.data ?? [];
  if (!head) throw new ImportFileError("הקובץ ריק.");
  const fields = head.map((h) => gi.columns[h === null || h === undefined ? "" : String(h).trim()] as keyof Contact | undefined);
  const missing = (["gold_record_id", "full_name", "phone"] as const).filter((f) => !fields.includes(f));
  if (missing.length) {
    const names: Record<string, string> = { gold_record_id: "המזהה (העמודה הראשונה, בלי כותרת)", full_name: "שם מלא", phone: "טלפון" };
    throw new ImportFileError(`זה לא נראה כמו הייצוא של גולד: חסרות העמודות ${missing.map((f) => names[f]).join(", ")}.`);
  }
  return body
    .filter((row) => row.some((v) => v !== null && v !== undefined && String(v).trim() !== ""))
    .map((row) => {
      const c = Object.fromEntries(GOLD_FIELDS.map((f) => [f, null])) as unknown as Contact;
      fields.forEach((f, i) => {
        if (f) (c as unknown as Record<string, string | null>)[f] = cell(row[i], f);
      });
      return c;
    });
}

/** The phones we would dial, normalised: empty, invalid and placeholder ones (050-0000000) left out. */
export function dialablePhones(c: Contact): string[] {
  return [c.phone, c.phone2, c.phone3].map((p) => toE164(p)).filter((p): p is string => !!p && !isPlaceholderPhone(p));
}

/** Which rows are new leads, and why the others are not. */
export function planImport(rows: Contact[], existing: ExistingKeys): ImportPlan {
  const plan: ImportPlan = { rows: rows.length, fresh: [], existing: 0, duplicates: [], repeated: 0, noId: 0, noPhone: [] };
  const seenIds = new Set<string>();
  const seenPhones = new Map<string, string>(); // phones of the rows loaded so far
  for (const c of rows) {
    const id = c.gold_record_id?.trim();
    if (!id) {
      plan.noId++;
      continue;
    }
    if (existing.ids.has(id)) {
      plan.existing++;
      continue;
    }
    if (seenIds.has(id)) {
      plan.repeated++;
      continue;
    }
    seenIds.add(id);
    const phones = dialablePhones(c);
    if (!phones.length) {
      plan.noPhone.push({ gold_record_id: id, full_name: c.full_name });
      continue;
    }
    const hit = phones.find((p) => existing.phones.has(p) || seenPhones.has(p));
    if (hit) {
      plan.duplicates.push({ gold_record_id: id, full_name: c.full_name, phone: `0${hit.slice(4)}`, same_as: existing.phones.get(hit) ?? seenPhones.get(hit)! });
      continue;
    }
    for (const p of phones) seenPhones.set(p, id);
    plan.fresh.push({ ...c, gold_record_id: id });
  }
  return plan;
}
