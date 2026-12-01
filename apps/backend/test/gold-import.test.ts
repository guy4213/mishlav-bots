import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSettings } from "@mishlav/shared";
import type { Contact } from "../src/contacts";
import { ImportFileError, planImport, readGoldExcel } from "../src/gold-import";

const ROOT = join(__dirname, "..", "..", "..");
const gi = loadSettings(join(ROOT, "config", "settings.yaml")).gold_import;
const sample = () => readFileSync(join(__dirname, "..", "fixtures", "gold-sample.xlsx"));
const none = { ids: new Set<string>(), phones: new Map<string, string>() };
const lead = (id: string, phone: string | null, more: Partial<Contact> = {}): Contact =>
  ({ gold_record_id: id, full_name: `ליד ${id}`, phone, phone2: null, phone3: null, ...more }) as Contact;

describe("Gold's Excel uploaded in the dashboard (new leads only)", () => {
  it("reads Gold's export: the unnamed first column is the record id, the Hebrew headers its fields", async () => {
    const rows = await readGoldExcel(sample(), gi);
    expect(rows).toHaveLength(10);
    expect(rows[0]).toMatchObject({ gold_record_id: "a000000000000001demo", full_name: "רועי כהן", phone: "053-4271418", requested_course: "יום עיון חשבונאות" });
    expect(rows[0]!.phone2).toBeNull();
  });

  it("not Gold's export, or not Excel at all: a Hebrew message, nothing loaded", async () => {
    await expect(readGoldExcel(Buffer.from("שם,טלפון\nדנה,0501234567"), gi)).rejects.toBeInstanceOf(ImportFileError);
  });

  it("the whole list again: a record id already here is skipped, untouched", () => {
    const rows = [lead("A", "050-1234561"), lead("B", "050-2345672"), lead("C", "050-3456783")];
    const plan = planImport(rows, { ids: new Set(["A", "B"]), phones: new Map([["+972501234561", "A"], ["+972502345672", "B"]]) });
    expect(plan.existing).toBe(2);
    expect(plan.fresh.map((c) => c.gold_record_id)).toEqual(["C"]);
  });

  it("the same person under another id: a phone already on a lead (any of its three) is a duplicate", () => {
    const existing = { ids: new Set(["A"]), phones: new Map([["+972501234561", "A"]]) };
    const plan = planImport([lead("Z", "054-9876541", { phone3: "0501234561" })], existing);
    expect(plan.fresh).toEqual([]);
    expect(plan.duplicates).toEqual([{ gold_record_id: "Z", full_name: "ליד Z", phone: "0501234561", same_as: "A" }]);
  });

  it("within the file: the same phone twice loads once; the same id twice is counted once", () => {
    const plan = planImport([lead("A", "050-1234561"), lead("B", "+972-50-123-4561"), lead("A", "050-1234561")], none);
    expect(plan.fresh.map((c) => c.gold_record_id)).toEqual(["A"]);
    expect(plan.duplicates.map((d) => [d.gold_record_id, d.same_as])).toEqual([["B", "A"]]);
    expect(plan.repeated).toBe(1);
  });

  it("the name is never compared; a placeholder phone (050-0000000) matches nothing; no dialable phone: not loaded", () => {
    const plan = planImport(
      [lead("A", "050-1234561"), lead("B", "050-2345672", { full_name: "ליד A" }), lead("C", "050-0000000", { phone2: "052-3456789" }), lead("D", "050-0000000"), lead("", "050-4567894")],
      { ids: new Set(), phones: new Map([["+972500000000", "X"]]) },
    );
    expect(plan.fresh.map((c) => c.gold_record_id)).toEqual(["A", "B", "C"]);
    expect(plan.noPhone).toEqual([{ gold_record_id: "D", full_name: "ליד D" }]);
    expect(plan.noId).toBe(1);
  });

  it("Gold's sample file (10 leads, all on one test phone): one loads, nine are duplicates of it", async () => {
    const plan = planImport(await readGoldExcel(sample(), gi), none);
    expect(plan.fresh).toHaveLength(1);
    expect(plan.duplicates).toHaveLength(9);
    expect(new Set(plan.duplicates.map((d) => d.same_as))).toEqual(new Set(["a000000000000001demo"]));
  });
});
