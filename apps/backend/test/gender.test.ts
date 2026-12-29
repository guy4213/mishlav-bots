import { describe, expect, it } from "vitest";
import { buildCallVariables } from "../src/context";
import { addressRulesHe, checkedFirst, checkedSpoken, genderFactHe, geminiGenderClassifier } from "../src/gender";
import { loadKnowledge } from "../src/knowledge";
import { join } from "node:path";
import { findRepoRoot } from "@mishlav/shared";
import { AUTH, FIXED_NOW, testServer } from "./helpers";
import { withinMs } from "../src/routes/test";

const answer = (gender: string) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ gender }) }] } }] }), { status: 200 });

describe("customer gender before the call", () => {
  it("asks the three models once per name, keeps the answer", async () => {
    let calls = 0;
    const classify = geminiGenderClassifier({ apiKey: "k", fetchImpl: async () => (calls++, answer("male")) });
    expect(await classify("רועי")).toBe("male");
    expect(await classify("רועי")).toBe("male");
    expect(calls).toBe(3); // all three models at once, then the cache
  });

  it("one model failing or hanging: the other one's answer; both failing: once more", async () => {
    const models = ["slow", "fast"];
    const byUrl = (fn: (model: string) => Promise<Response>) => (async (url: string) => fn(url.includes("/slow:") ? "slow" : "fast")) as unknown as typeof fetch;
    const one = geminiGenderClassifier({ apiKey: "k", models, fetchImpl: byUrl(async (m) => (m === "slow" ? new Response("{}", { status: 503 }) : answer("female"))) });
    expect(await one("ענת")).toBe("female");
    let attempt = 0;
    const again = geminiGenderClassifier({ apiKey: "k", models, fetchImpl: byUrl(async () => (++attempt <= 2 ? new Response("{}", { status: 503 }) : answer("male"))) });
    expect(await again("גיא")).toBe("male");
    expect(attempt).toBe(4);
  });

  it("any failure is 'unknown' (neutral wording), and is asked again next time", async () => {
    let calls = 0;
    const errors: string[] = [];
    const onError = (t: string) => errors.push(t);
    const fail = geminiGenderClassifier({ apiKey: "k", onError, fetchImpl: async () => { calls++; throw new Error("down"); } });
    expect(await fail("רועי")).toBe("unknown");
    expect(await fail("רועי")).toBe("unknown");
    expect(calls).toBe(12); // 3 models x 2 tries, twice
    const odd = geminiGenderClassifier({ apiKey: "k", onError, fetchImpl: async () => answer("robot") });
    expect(await odd("רועי")).toBe("unknown");
    // a failure says why in the log (quota, timeout...); a real "unknown" answer is not a failure
    const quota = geminiGenderClassifier({ apiKey: "k", onError, fetchImpl: async () => new Response("{}", { status: 429 }) });
    expect(await quota("גיא")).toBe("unknown");
    // each model's own reason (8.12: "timeout" alone didn't tell a quota from a slow model)
    const all = (why: string) => `gemini-3.1-flash-lite: ${why} · gemini-flash-lite-latest: ${why} · gemini-flash-latest: ${why}`;
    expect(errors).toEqual([`gender of "רועי" unknown: ${all("down")}`, `gender of "רועי" unknown: ${all("down")}`, `gender of "גיא" unknown: ${all("HTTP 429 {}")}`]);
  });

  it("a full name: the first name inside it, also when the family name is first (27.12: 'היי אביטבול')", async () => {
    const reply = (o: object) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] }));
    let asked = "";
    const classify = geminiGenderClassifier({
      apiKey: "k",
      fetchImpl: async (_u, init) => ((asked = String(init?.body)), reply({ gender: "male", nikud: "אֱלִישָׁע", first_name: "אלישע" })),
    });
    expect(await classify("אביטבול אלישע")).toBe("male");
    expect(asked).toContain("first_name");
    expect(classify.first?.("אביטבול אלישע")).toBe("אלישע");
    expect(classify.spoken?.("אביטבול אלישע")).toBe("אֱלִישָׁע");
    // a word that is not in the name: not used (the caller keeps the first word)
    const odd = geminiGenderClassifier({ apiKey: "k", fetchImpl: async () => reply({ gender: "male", first_name: "משה" }) });
    await odd("אביטבול אלישע");
    expect(odd.first?.("אביטבול אלישע")).toBeUndefined();
    expect(checkedFirst("בת שבע לוי", "בת שבע")).toBe("בת שבע");
    expect(checkedFirst("רועי", "רועי")).toBeUndefined(); // one word: nothing to pick
  });

  it("the name with its vowels from the same answer, only when it is the same name (Guy, 30.11: 'אפי' as Affi)", async () => {
    const reply = (o: object) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] }));
    const classify = geminiGenderClassifier({ apiKey: "k", fetchImpl: async () => reply({ gender: "male", nikud: "אֶפִי" }) });
    expect(await classify("אפי")).toBe("male");
    expect(classify.spoken?.("אפי")).toBe("אֶפִי");
    // other letters than the name's (the model "fixed" it): not used
    const other = geminiGenderClassifier({ apiKey: "k", fetchImpl: async () => reply({ gender: "male", nikud: "אֶפְרַיִם" }) });
    await other("אפי");
    expect(other.spoken?.("אפי")).toBeUndefined();
    expect(checkedSpoken("רועי", "רוֹעִי")).toBe("רוֹעִי");
    expect(checkedSpoken("רועי", "רועי")).toBeUndefined(); // no vowels: nothing to add
    // in customer_context, next to the name as written (which WhatsApp keeps)
    expect(genderFactHe("אפי", "male", "אֶפִי").startsWith("הלקוח אפי (נהגה: אֶפִי) – גבר")).toBe(true);
  });

  it("the fact opens customer_context", () => {
    const kb = loadKnowledge(join(findRepoRoot(__dirname), "config", "knowledge"), join(findRepoRoot(__dirname), "tests", "fixtures", "days"));
    const v = buildCallVariables(kb, { first_name: "רועי", gender: "male" }, FIXED_NOW);
    expect(v.customer_gender).toBe("male");
    expect(v.customer_context.startsWith("הלקוח רועי – גבר.")).toBe(true);
    // only the fact: no list of words to avoid (it named the feminine forms in a man's call)
    expect(genderFactHe("אורנה", "female")).toBe("הלקוחה אורנה – אישה.");
    expect(genderFactHe("שי", "unknown")).toBe("לא ידוע אם שי גבר או אישה.");
  });

  it("the prompt's address rules: only the customer's gender (no feminine form in a man's call)", () => {
    const dir = join(findRepoRoot(__dirname), "config", "address");
    const male = addressRulesHe(dir, "male");
    const female = addressRulesHe(dir, "female");
    expect(male).toContain("הלקוח גבר");
    expect(female).toContain("הלקוחה אישה");
    expect(addressRulesHe(dir, "unknown")).toContain("לא ידוע");
    // a man's rules: none of the feminine forms
    // ("אני רוצה להציע" is the bot about itself - Eden's opening, 10.12 - not a word to the customer)
    const own = (rules: string) => rules.replaceAll("אני רוצה", "");
    for (const w of ["אַתְּ", "תִּרְצִי", "תּוּכְלִי", "לָךְ", "רוצה", "התעניינת"]) expect(own(male)).not.toContain(w);
    // but the ban on the words spelled alike for both: leaving it out didn't stop "לשלוח לך קישור?" (8.12), nor
    // "ראיתי שכבר נרשמת" (14.12); a man's past forms are shown pointed as a man's
    expect(male).toContain("נכתבת אותו דבר לגבר ולאישה");
    expect(male).toContain("מילה שנגמרת ב-ך");
    expect(male).toContain("נִרְשַׁמְתָּ");
    expect(female).toContain("נִרְשַׁמְתְּ");
    expect(own(female)).not.toContain("רוצה");
    expect(addressRulesHe(undefined, "male")).toBe("");
    expect(addressRulesHe("/no/such/dir", "male")).toBe("");
  });

  it("a name field with no name in it ('אין שם') is as an empty one: no name, no gender (Guy, 29.12: 'היי אין שם')", async () => {
    const reply = (o: object) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] }));
    let asked = "";
    const classify = geminiGenderClassifier({
      apiKey: "k",
      fetchImpl: async (_u, init) => ((asked = String(init?.body)), reply({ is_name: false, gender: "female", first_name: "אין" })),
    });
    expect(await classify("אין שם")).toBe("unknown");
    expect(asked).toContain("is_name");
    expect(classify.notName?.("אין שם")).toBe(true);
    expect(classify.first?.("אין שם")).toBeUndefined();
    // GET /test/context: the bot greets without a name
    const { app } = await testServer({ classifyGender: classify });
    const v = (await app.inject({ method: "GET", url: `/test/context?first_name=${encodeURIComponent("אין שם")}`, headers: AUTH })).json().variables;
    expect(v.first_name).toBe("");
    expect(v.customer_context).toContain("אין לנו את שם הלקוח");
  });

  it("a slow classifier doesn't hold the call: unknown after the wait (8.12: the line gave up before dialing)", async () => {
    const never = new Promise<"male">(() => {});
    expect(await withinMs(never, 20, "unknown")).toBe("unknown");
    expect(await withinMs(Promise.resolve("male"), 1000, "unknown")).toBe("male");
  });

  it("GET /test/context: ?gender wins, otherwise unknown without a classifier", async () => {
    const { app } = await testServer();
    const get = async (q: string) => (await app.inject({ method: "GET", url: `/test/context?${q}`, headers: AUTH })).json();
    expect((await get("first_name=רועי&gender=male")).variables.customer_gender).toBe("male");
    expect((await get("first_name=רועי")).variables.customer_gender).toBe("unknown");
    // the prompt gets the rules of that gender only
    expect((await get("first_name=רועי&gender=male")).variables.address_rules).toContain("הלקוח גבר");
    expect((await get("first_name=רועי")).variables.address_rules).toContain("לא ידוע");
  });
});
