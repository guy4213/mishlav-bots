import { join } from "node:path";
import { findRepoRoot } from "@mishlav/shared";
import { describe, expect, it } from "vitest";
import { buildCallVariables, buildCustomerContext, currentDatetimeHe } from "../src/context";
import { loadKnowledge, type KnowledgeBase, type StudyDay } from "../src/knowledge";
import { AUTH, FIXED_NOW, testServer } from "./helpers";

const kb = loadKnowledge(join(findRepoRoot(__dirname), "config", "knowledge"), join(findRepoRoot(__dirname), "tests", "fixtures", "days"));

describe("customer context (facts only)", () => {
  it("hotel day: format, only date, and the other topics with their format", () => {
    const text = buildCustomerContext(kb, "2027-05-17-hotel", FIXED_NOW);
    expect(text).toContain('"דיני עבודה ומס הכנסה" – יום פרונטלי במלון, 17.5.2027');
    expect(text).toContain("זה המועד היחיד של יום העיון הזה כרגע");
    expect(text).toContain("בקטלוג יש עוד 7 ימי עיון בנושאים אחרים: ");
    expect(text).toContain("ביטוח לאומי וביטוח פנסיוני (בזום, 17–18.3.2027)");
  });

  it("unknown day: one sentence over the catalogue", () => {
    const text = buildCustomerContext(kb, undefined, FIXED_NOW);
    expect(text).toMatch(/^לא ידוע באיזה יום עיון הלקוח התעניין\. בקטלוג 8 ימי עיון: /);
    expect(text).toContain("דיני עבודה ומס הכנסה – פרונטלי במלון, 17.5.2027");
    expect(text).toContain("דיני עבודה ומס הכנסה – בזום שמחולק לשני ימים, 21–22.2.2027");
  });

  it("uses the series: other dates in the same format vs the same day in the other format", () => {
    const d = (id: string, format: StudyDay["format"], date: string, series: string): StudyDay => ({
      id, title: `נושא ${series}`, topic: "t", date, start: "09:00", end: "14:00", format, location: "x",
      price_ils: 1, vat_included: true, open_for_registration: true, series, lecturers: [], description: "",
    });
    const days = [d("h1", "hotel", "2026-12-22", "a"), d("h2", "hotel", "2027-02-16", "a"), d("z1", "zoom", "2027-01-05", "a")];
    const k: KnowledgeBase = { days: new Map(days.map((x) => [x.id, x])), general: "" };
    const text = buildCustomerContext(k, "h1", FIXED_NOW);
    expect(text).toContain("ליום העיון הזה יש מועדים נוספים במלון: 16.2.2027");
    expect(text).toContain("אותו יום עיון מתקיים גם בזום ב-5.1.2027");
    expect(text).not.toContain("בקטלוג יש עוד");
  });

  it("formats the current time like the voice worker", () => {
    expect(currentDatetimeHe(FIXED_NOW)).toBe("יום ראשון, 8 בנובמבר 2026, 10:00");
  });
});

describe("GET /test/context", () => {
  it("a full name from Gold: the first name Gemini found, else the first word (27.12: 'היי אביטבול')", async () => {
    const { buildServer } = await import("../src/server");
    const { testConfig } = await import("./helpers");
    const { LogOnlyWhatsApp } = await import("../src/whatsapp");
    const classify = Object.assign(async () => "male" as const, {
      first: (n: string) => (n === "אביטבול אלישע" ? "אלישע" : undefined),
      spoken: () => undefined,
    });
    const app = await buildServer(testConfig(), { now: () => FIXED_NOW, logger: false, whatsapp: new LogOnlyWhatsApp(() => {}), classifyGender: classify });
    const get = async (q: string) => (await app.inject({ method: "GET", url: `/test/context?${q}`, headers: AUTH })).json().variables;
    // known gender too: a name of several words is still asked, for its first name
    expect((await get(`first_name=${encodeURIComponent("אביטבול אלישע")}&gender=male`)).first_name).toBe("אלישע");
    expect((await get(`first_name=${encodeURIComponent("הדס כהן")}`)).first_name).toBe("הדס");
    expect((await get(`first_name=${encodeURIComponent("רון")}`)).first_name).toBe("רון");
  });

  it("returns the prompt variables from a scenario's context block", async () => {
    const { app } = await testServer();
    const r = await app.inject({ method: "GET", url: "/test/context?scenario=S1", headers: AUTH });
    expect(r.statusCode).toBe(200);
    const { variables } = r.json();
    expect(Object.keys(variables).sort()).toEqual(["address_rules", "bot_name", "current_datetime", "customer_context", "customer_gender", "day_catalog", "first_name", "interested_day_id"]);
    expect(variables).toMatchObject({ first_name: "דנה", bot_name: "נועה", interested_day_id: "2027-05-17-hotel" });
    expect(variables.customer_context).toContain("יום פרונטלי במלון");
    // the reps' days and hours, from settings (16.12: the bot said Friday was fine)
    expect(variables.customer_context).toContain("נציג חוזר ללקוח רק בשעות הפעילות: הנציגים עובדים בימים ראשון עד חמישי, מתשע בבוקר עד חמש אחר הצהריים");
  });

  it("defaults without a scenario, query overrides, unknown scenario 404, needs the secret", async () => {
    const { app } = await testServer();
    const plain = (await app.inject({ method: "GET", url: "/test/context", headers: AUTH })).json().variables;
    // no name: none at all (it said "דנה" to a real customer with no name in Gold - 27.12)
    expect(plain).toMatchObject({ first_name: "", interested_day_id: "לא ידוע" });
    expect(plain.customer_context).toMatch(/^אין לנו את שם הלקוח – לפנות בלי שם \("היי, כאן …"\), לא להמציא שם ולא לשאול לשמו\. לא ידוע אם הלקוח גבר או אישה\. לא ידוע באיזה יום עיון/);

    const over = await app.inject({ method: "GET", url: "/test/context?scenario=S1&first_name=רון&day_id=2027-03-17-zoom", headers: AUTH });
    expect(over.json().variables).toMatchObject({ first_name: "רון", interested_day_id: "2027-03-17-zoom" });

    // Texter refused a WhatsApp to them before (Guy, 29.12): the bot knows there is no list on WhatsApp
    const blocked = (await app.inject({ method: "GET", url: "/test/context?whatsapp=blocked", headers: AUTH })).json().variables;
    expect(blocked.customer_context).toContain("אין אפשרות לשלוח לו בוואטסאפ את הרשימה");
    expect(plain.customer_context).not.toContain("הסיר את עצמו");

    expect((await app.inject({ method: "GET", url: "/test/context?scenario=NOPE", headers: AUTH })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/test/context" })).statusCode).toBe(401);
  });
});

describe("a follow-up call: the contact's notes reach the bot", () => {
  it("they come first in customer_context, right after the name, and nothing says the interest is unknown", () => {
    const kb = loadKnowledge(join(findRepoRoot(__dirname), "config", "knowledge"), join(findRepoRoot(__dirname), "tests", "fixtures", "days"));
    const v = buildCallVariables(kb, { first_name: "גיא", gender: "male", notes: "ביקש הנחה · מוכן לשלם 590" }, FIXED_NOW);
    // at the end, after the whole catalog and "לא ידוע באיזה יום", the bot asked "זום או מלון?" despite them (26.11)
    expect(v.customer_context).toMatch(/^הלקוח גיא – גבר\. מה ידוע על הלקוח – ההערות בגולד .*: ביקש הנחה · מוכן לשלם 590 /);
    expect(v.customer_context).not.toContain("לא ידוע באיזה יום");
    expect(v.interested_day_id).toContain("ההערות");
    const none = buildCallVariables(kb, { first_name: "גיא" }, FIXED_NOW);
    expect(none.customer_context).not.toContain("הערות");
    expect(none.customer_context).toContain("לא ידוע באיזה יום");
    expect(none.interested_day_id).toBe("לא ידוע");
  });
});
