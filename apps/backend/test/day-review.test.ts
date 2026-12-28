import { describe, expect, it } from "vitest";
import { type DayDecision, type DayReviewCall, geminiDayReviewer, recordedByBot, runDayReview, type ShadowReviewRow } from "../src/day-review";

const bh = { timezone: "Asia/Jerusalem", days: ["sun", "mon", "tue", "wed", "thu"], open: "09:00", close: "17:00", holidays: [], half_days: [] } as never;
const call = (id: string, user: boolean, at = "2026-12-28T07:00:00Z"): DayReviewCall => ({
  call_id: id, started_at: at, duration_sec: 20, outcome: null, reason: null, status: "queued",
  transcript: [{ role: "assistant", text: "היי" }, ...(user ? [{ role: "user" as const, text: "תשלחי" }] : [])] as never,
});

function setup(nowIso: string, dialer: { calls_today: number; daily_limit: number | null } | null, calls: DayReviewCall[]) {
  const saved: ShadowReviewRow[] = [];
  const asked: string[] = [];
  const deps = {
    store: { callsToReview: async () => calls, saveShadowReviews: async (r: ShadowReviewRow[]) => void saved.push(...r) },
    review: async (c: DayReviewCall): Promise<{ decision: DayDecision; note: string; model: string }> => (asked.push(c.call_id), { decision: "rep", note: "ביקשה רשימה", model: "m" }),
    bh, now: () => new Date(nowIso), dialer: () => dialer, log: () => {},
  };
  return { deps, saved, asked };
}

describe("Gemini's end-of-day review in shadow (Guy, 27.12)", () => {
  it("waits while the dialer still calls; runs once it reached its limit (10 minutes after the last call) or the day closed", async () => {
    expect(await runDayReview(setup("2026-12-28T08:00:00Z", { calls_today: 40, daily_limit: 80 }, [call("a", true)]).deps)).toBeNull();
    expect(await runDayReview(setup("2026-12-28T07:05:00Z", { calls_today: 80, daily_limit: 80 }, [call("a", true)]).deps)).toBeNull();
    const s = setup("2026-12-28T09:30:00Z", { calls_today: 80, daily_limit: 80 }, [call("a", true), call("b", false)]);
    expect(await runDayReview(s.deps)).toBe(2);
    expect(s.asked).toEqual(["a"]); // a call the customer said nothing in needs no model
    expect(s.saved).toEqual([
      { call_id: "a", day: "2026-12-28", status_then: "queued", decision: "rep", note: "ביקשה רשימה", model: "m" },
      { call_id: "b", day: "2026-12-28", status_then: "queued", decision: "retry", note: "הלקוח לא אמר כלום", model: null },
    ]);
    expect(await runDayReview(setup("2026-12-28T17:30:00Z", { calls_today: 30, daily_limit: 80 }, [call("a", true)]).deps)).toBe(1); // 19:30, closed
    expect(await runDayReview(setup("2027-01-01T17:30:00Z", null, [call("a", true)]).deps)).toBeNull(); // Friday
  });

  it("a call the model fails on is left for the next check; the after-call verdict's outcome is hidden from the model", async () => {
    const s = setup("2026-12-28T17:30:00Z", null, [call("a", true), call("b", true)]);
    s.deps.review = async (c) => { if (c.call_id === "a") throw new Error("429"); return { decision: "retry", note: "", model: "m" }; };
    expect(await runDayReview(s.deps)).toBe(1);
    expect(s.saved.map((r) => r.call_id)).toEqual(["b"]);
    expect(recordedByBot({ outcome: "HOT_LEAD", reason: "interest" })).toBeNull();
    expect(recordedByBot({ outcome: "NOT_INTERESTED", reason: "not_interested" })).toBeNull();
    expect(recordedByBot({ outcome: "HOT_LEAD", reason: "pay_via_rep" })).toBe("הועבר לנציג");
  });

  it("asks Gemini with the transcript and what the bot recorded, and reads its decision", async () => {
    let body = "";
    const review = geminiDayReviewer({
      apiKey: "k", models: ["m1"],
      fetchImpl: (async (_u: string, init: { body: string }) => {
        body = init.body;
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"decision":"rep","note":" ביקשה "}' }] } }] }));
      }) as never,
    });
    expect(await review({ ...call("a", true), outcome: "CALLBACK" })).toEqual({ decision: "rep", note: "ביקשה", model: "m1" });
    expect(body).toContain("נקבעה שיחה חוזרת");
    expect(body).toContain("תשלחי");
  });
});
