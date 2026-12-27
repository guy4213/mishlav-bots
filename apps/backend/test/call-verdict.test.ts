import { describe, expect, it } from "vitest";
import { geminiCallJudge } from "../src/call-verdict";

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
    expect(r).toEqual({ verdict: "interested", note: "ביקשה את הרשימה" });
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
});
