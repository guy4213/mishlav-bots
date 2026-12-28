import { describe, expect, it } from "vitest";
import { geminiCallJudge, localTime } from "../src/call-verdict";

const answer = (json: object) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(json) }] } }] }));

describe("the AI's reading of a talked call without a result (Guy, 27.12)", () => {
  it("asks with the transcript and the rules, and returns the verdict and the rep's note", async () => {
    const bodies: string[] = [];
    const judge = geminiCallJudge({
      apiKey: "k",
      models: ["m"],
      fetchImpl: (async (_url: string, init: RequestInit) => {
        bodies.push(init.body as string);
        return answer({ verdict: "interested", note: " ביקשה את הרשימה " });
      }) as unknown as typeof fetch,
    });
    const r = await judge([{ role: "assistant", text: "אפשר לשלוח את התוכנית?" }, { role: "user", text: "תשלחי" }] as never);
    expect(r).toEqual({ verdict: "interested", note: "ביקשה את הרשימה", callback_at: null });
    expect(bodies[0]).toContain("לקוח: תשלחי");
    expect(bodies[0]).toContain("interested");
  });

  it("a wrong answer is retried, then fails (the retry in the queue stands)", async () => {
    let n = 0;
    const judge = geminiCallJudge({
      apiKey: "k",
      models: ["m"],
      fetchImpl: (async () => {
        n++;
        return answer({ verdict: "maybe" });
      }) as unknown as typeof fetch,
    });
    await expect(judge([{ role: "user", text: "כן" }] as never)).rejects.toThrow();
    expect(n).toBe(2);
  });

  it("a voicemail the bot talked to, and a time promised on the call (Guy, 28.12)", async () => {
    const bodies: string[] = [];
    const replies = [
      { verdict: "voicemail", note: "" },
      { verdict: "unclear", note: "", callback_at: "2026-12-30T10:50" },
    ];
    const judge = geminiCallJudge({
      apiKey: "k",
      models: ["m"],
      fetchImpl: (async (_url: string, init: RequestInit) => {
        bodies.push(init.body as string);
        return answer(replies.shift()!);
      }) as unknown as typeof fetch,
    });
    expect((await judge([{ role: "user", text: "אפס חמש שתיים" }] as never)).verdict).toBe("voicemail");
    expect(bodies[0]).toContain("ספרה אחרי ספרה");
    const at = new Date("2026-12-28T08:46:00Z"); // Monday 10:46 in Israel
    const r = await judge([{ role: "user", text: "ליום רביעי תחזרי" }] as never, at);
    expect(r.callback_at?.toISOString()).toBe("2026-12-30T08:50:00.000Z");
    expect(bodies[1]).toContain("יום שני 28.12.2026 10:46");
  });

  it("a time in Israel: summer and winter; anything else is no time", () => {
    expect(localTime("2026-12-30T10:50")?.toISOString()).toBe("2026-12-30T08:50:00.000Z");
    expect(localTime("2027-06-01T09:00")?.toISOString()).toBe("2027-06-01T06:00:00.000Z");
    expect(localTime("")).toBeNull();
    expect(localTime("מחר")).toBeNull();
  });
});
