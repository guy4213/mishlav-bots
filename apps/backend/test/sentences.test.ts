import { join } from "node:path";
import { findRepoRoot } from "@mishlav/shared";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { SentenceStore, SentenceVersion } from "../src/contacts";
import { addressRulesHe } from "../src/gender";
import { refreshSentences, registerSentenceRoutes } from "../src/routes/sentences";
import { checkScenarios, type ScenarioRunner } from "../src/sentence-test";
import { activeSentences, checkSentence, closingSentence, keepPlaceholders, originalText, sentenceDef } from "../src/sentences";
import { GOODBYE, SAY_LINK_SENT } from "../src/tools/closings";

const root = findRepoRoot(__dirname);
const addressDir = join(root, "config", "address");
afterEach(() => activeSentences.set(1, {}));

describe("the bot's fixed sentences (Guy, 26.12)", () => {
  it("the originals come from the files and closings.ts; a closing is edited without its goodbye", () => {
    const open = originalText(sentenceDef("open")!, addressDir) as Record<string, string>;
    expect(open.male).toContain("בתור בוגר שלנו");
    expect(open.female).toContain("בתור בוגרת שלנו");
    expect(open.unknown).toContain("אפשר לשלוח את התוכנית בוואטסאפ?");
    expect(originalText(sentenceDef("link_sent")!, addressDir)).toEqual({ all: "הקישור נשלח בוואטסאפ." });
    expect(originalText(sentenceDef("not_interested")!, addressDir)).toEqual({ all: "בסדר גמור" });
  });

  it("a version replaces only its sentences: in the gender's rules and in the closings, the goodbye always added", () => {
    expect(closingSentence("link_sent", {})).toBe(SAY_LINK_SENT);
    expect(closingSentence("link_sent", { link_sent: { all: "שלחתי את הקישור בוואטסאפ." } })).toBe(`שלחתי את הקישור בוואטסאפ. ${GOODBYE}`);

    const before = addressRulesHe(addressDir, "male");
    activeSentences.set(2, { open: { male: "שלום, יש מבצע. לשלוח?", female: "x", unknown: "y" } });
    const after = addressRulesHe(addressDir, "male");
    expect(after).toContain('    - פתיחה: "שלום, יש מבצע. לשלוח?"');
    expect(after).not.toContain("בתור בוגר שלנו");
    // everything else as it was
    expect(after.replace(/פתיחה: "[^"]*"/, "")).toBe(before.replace(/פתיחה: "[^"]*"/, ""));
    expect(addressRulesHe(addressDir, "unknown")).toContain('- פתיחה: "y"');
  });

  it("the code's checks after the AI: the bot's own parts kept, short, one line, no goodbye in a closing", () => {
    const more = sentenceDef("more")!;
    const orig = originalText(more, addressDir);
    const ok = { male: "סגרנו את <היום שבחר>. עוד יום?", female: "סגרנו את <היום שבחרה>. עוד יום?", unknown: "סגרנו את <היום שנבחר>. עוד יום?" };
    expect(checkSentence(more, ok, orig)).toEqual([]);
    expect(checkSentence(more, { ...ok, female: "סגרנו. עוד יום?" }, orig)).toEqual(["חסר במשפט החלק שהבוט ממלא לבד: <היום שבחרה> (לאישה)"]);
    expect(checkSentence(more, { ...ok, male: 'שורה\nשנייה "<היום שבחר>"' }, orig)).toEqual(["יש במשפט ירידת שורה או מירכאות (לגבר)"]);
    const link = sentenceDef("link_sent")!;
    expect(checkSentence(link, { all: "נשלח. יום נעים, להתראות." }, { all: "x" })).toEqual(['בלי פרידה במשפט – "יום נעים, להתראות." נוסף אחריו לבד']);
    expect(checkSentence(link, { all: "" }, { all: "x" })).toEqual(["המשפט ריק"]);
  });

  it("the part the bot fills in, lost by the AI, is put back by the code: the original's opening before the new text", () => {
    const orig = originalText(sentenceDef("closed")!, addressDir);
    const t = keepPlaceholders({ male: "מעולה, זה משלים לך את השנה. פרטי או דרך החברה?", female: "אז סיכמנו על <הימים שבחרה>. פרטי או דרך החברה?", unknown: "סגרנו <משהו אחר>, פרטי או דרך החברה?" }, orig);
    expect(t).toEqual({
      male: "אז סיכמנו על <הימים שבחר>. מעולה, זה משלים לך את השנה. פרטי או דרך החברה?",
      female: "אז סיכמנו על <הימים שבחרה>. פרטי או דרך החברה?", // kept: nothing to fix
      unknown: "אז סיכמנו על <הימים שנבחרו>. סגרנו, פרטי או דרך החברה?",
    });
    expect(checkSentence(sentenceDef("closed")!, t, orig)).toEqual([]);
    const link = { all: "נשלח." };
    expect(keepPlaceholders(link, { all: "x" })).toBe(link); // closings have none
  });

  it("a scenario that fails runs again with the current sentences: failing there too, it does not block", async () => {
    const runs: [string, string[] | null][] = [];
    const run: ScenarioRunner = async (o, ids) => {
      runs.push([JSON.stringify(o), ids]);
      const all = [
        { id: "S1", name: "a", pass: true, reasons: [] },
        { id: "S2", name: "b", pass: false, reasons: ["no link"] },
        { id: "S3", name: "c", pass: false, reasons: ["shaky"] },
      ];
      if (!ids) return { results: all };
      return { results: all.filter((r) => ids.includes(r.id)).map((r) => ({ ...r, pass: r.id === "S2" })) };
    };
    const r = await checkScenarios(run, { link_sent: { all: "new" } }, {}, () => {});
    expect(runs).toEqual([['{"link_sent":{"all":"new"}}', null], ["{}", ["S2", "S3"]]]);
    expect(r.map((x) => [x.id, x.pass, !!x.failsAnyway])).toEqual([["S1", true, false], ["S2", false, false], ["S3", false, true]]);
  });

  class FakeStore implements SentenceStore {
    versions: SentenceVersion[] = [{ id: 1, created_at: "2026-12-26T10:00:00Z", created_by: "המערכת", note: "המקור", sentences: {} }];
    async sentenceVersions(limit: number) {
      return [...this.versions].reverse().slice(0, limit);
    }
    async addSentenceVersion(v: { created_by: string; note: string; sentences: Record<string, unknown> }) {
      const row = { id: this.versions.length + 1, created_at: "2026-12-26T12:00:00Z", ...v };
      this.versions.push(row);
      return row;
    }
  }
  const setup = async (results = [{ id: "S1", name: "רישום", pass: true, reasons: [] as string[] }]) => {
    const store = new FakeStore();
    const app = Fastify();
    await registerSentenceRoutes(app, {
      store,
      addressDir,
      now: () => new Date("2026-12-26T12:00:00Z"),
      log: () => {},
      writer: async (def, wish) =>
        wish === "bye" ? { all: "נשלח. יום נעים, להתראות." } : def.id === "link_sent" ? { all: "שלחתי את הקישור בוואטסאפ." } : { male: "m", female: "f", unknown: "u" },
      // with the current sentences (none changed) every scenario passes: a failure is the change's
      runner: async (o) => ({ results: Object.keys(o).length ? results : results.map((r) => ({ ...r, pass: true })) }),
    });
    const until = async (state: string) => {
      for (let i = 0; i < 50; i++) {
        const c = (await app.inject({ url: "/api/admin/sentences" })).json().check;
        if (c?.state === state) return c;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`never ${state}`);
    };
    return { app, store, until };
  };

  it("the screen: the sentences now, check, activate as a new version, and back to any version", async () => {
    const { app, store, until } = await setup();
    const first = (await app.inject({ url: "/api/admin/sentences" })).json();
    expect(first.active).toBe(1);
    expect(first.sentences.find((s: { id: string }) => s.id === "link_sent")).toMatchObject({ current: { all: "הקישור נשלח בוואטסאפ." }, changed: false });

    // nothing to check / not checked yet
    expect((await app.inject({ method: "POST", url: "/api/admin/sentences/check", payload: { changes: {} } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/admin/sentences/activate", payload: {} })).statusCode).toBe(409);

    await app.inject({ method: "POST", url: "/api/admin/sentences/check", payload: { changes: { link_sent: "תגידי ששלחנו" } } });
    const c = await until("passed");
    expect(c.worded).toEqual({ link_sent: { all: "שלחתי את הקישור בוואטסאפ." } });
    expect((await app.inject({ method: "POST", url: "/api/admin/sentences/activate", payload: {} })).json()).toMatchObject({ ok: true, version: 2 });
    expect(store.versions[1]).toMatchObject({ note: "שינוי: אחרי שליחת קישור", sentences: { link_sent: { all: "שלחתי את הקישור בוואטסאפ." } } });
    // the bot says it from now
    expect(activeSentences.closing("link_sent")).toBe(`שלחתי את הקישור בוואטסאפ. ${GOODBYE}`);

    // back to the original: a new version with its sentences
    expect((await app.inject({ method: "POST", url: "/api/admin/sentences/restore", payload: { version: 1 } })).json()).toMatchObject({ version: 3 });
    expect(store.versions[2]).toMatchObject({ note: "חזרה לגרסה 1", sentences: {} });
    expect(activeSentences.closing("link_sent")).toBe(SAY_LINK_SENT);
    expect((await app.inject({ method: "POST", url: "/api/admin/sentences/restore", payload: { version: 3 } })).statusCode).toBe(409); // already active

    // another server sees it within a minute
    activeSentences.set(1, {});
    await refreshSentences(store);
    expect(activeSentences.version).toBe(3);
  });

  it("a scenario broken by the change keeps activation closed; a lost part is put back, a goodbye stops it before the scenarios", async () => {
    const broken = await setup([{ id: "S7", name: "דרך החברה", pass: false, reasons: ["no send_company_form"] }]);
    await broken.app.inject({ method: "POST", url: "/api/admin/sentences/check", payload: { changes: { link_sent: "x" } } });
    await broken.until("failed");
    expect((await broken.app.inject({ method: "POST", url: "/api/admin/sentences/activate", payload: {} })).statusCode).toBe(409);

    const { app, until } = await setup();
    await app.inject({ method: "POST", url: "/api/admin/sentences/check", payload: { changes: { more: "עוד יום?" } } }); // the fake AI lost <היום שבחר>
    const c = await until("passed");
    expect(c.worded.more.male).toBe("אז סיכמנו על <היום שבחר>. m"); // put back by the code
    await app.inject({ method: "POST", url: "/api/admin/sentences/activate", payload: {} });
    // a goodbye inside a closing still stops it before the scenarios
    await app.inject({ method: "POST", url: "/api/admin/sentences/check", payload: { changes: { link_sent: "bye" } } });
    expect((await until("invalid")).errors.link_sent[0]).toContain("בלי פרידה");
  });
});
