import { describe, expect, it } from "vitest";
import { cachedDoNotCallCheck, geminiDoNotCallCheck } from "../src/notes-dnc";

describe("the reps' notes: did the customer ask not to be called? (before dialing)", () => {
  it("only the reps' lines are read; each notes text once; changed notes are read again", async () => {
    const asked: string[][] = [];
    const check = cachedDoNotCallCheck(async (rep) => (asked.push(rep), rep.some((l) => l.includes("להסיר"))));
    expect(await check(null)).toBe(false);
    expect(await check("[הערת הבוט] 1.12.2026 10:00 – ביקש להסיר אותו מהרשימה")).toBe(false); // the bot's own line
    expect(asked).toEqual([]); // nothing to ask
    expect(await check("מתעניין בזום")).toBe(false);
    expect(await check("מתעניין בזום\n[הערת הבוט] 2.12.2026 – נשלח קישור")).toBe(false); // same reps' notes: kept
    expect(asked).toEqual([["מתעניין בזום"]]);
    expect(await check("מתעניין בזום\nביקש להסיר אותו")).toBe(true);
    expect(asked).toHaveLength(2);
  });

  it("a failed check is not kept: asked again next time", async () => {
    let n = 0;
    const check = cachedDoNotCallCheck(async () => {
      if (++n === 1) throw new Error("down");
      return false;
    });
    await expect(check("הערה")).rejects.toThrow("down");
    expect(await check("הערה")).toBe(false);
  });

  it("Gemini's yes / no is read from its JSON answer", async () => {
    const bodies: string[] = [];
    const fetchImpl = (async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"asked_not_to_call": true}' }] } }] }));
    }) as unknown as typeof fetch;
    const check = geminiDoNotCallCheck({ apiKey: "k", models: ["m"], fetchImpl });
    expect(await check(["ביקש לא להתקשר"])).toBe(true);
    expect(bodies[0]).toContain("ביקש לא להתקשר");
  });
});
