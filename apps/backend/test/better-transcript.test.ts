import { describe, expect, it } from "vitest";
import { geminiTranscriptImprover, mergeTurns, parseTurns } from "../src/better-transcript";
import type { TranscriptLine } from "../src/transcripts";

const live: TranscriptLine[] = [
  { ts: "t1", role: "assistant", text: "היי עדן, כאן נועה. מה נשמע?" },
  { ts: "t2", role: "user", text: "Merci, madame." },
  { ts: "t3", role: "assistant", text: "לאיזה מהם תרצו להירשם? או שאולי לשניהם?" },
  { ts: "t4", role: "user", text: "להתראות." },
];

describe("the transcript made again after the call", () => {
  it("the bot's lines come from the live transcript by number (never rewritten); the customer's from the model", () => {
    const merged = mergeTurns(live, [{ bot: 1 }, { customer: "מצוין, תודה." }, { bot: 2 }, { customer: " לשניהם. " }]);
    expect(merged).toEqual([
      live[0],
      { ts: "t1", role: "user", text: "מצוין, תודה." },
      live[2],
      { ts: "t3", role: "user", text: "לשניהם." },
    ]);
  });

  it("any doubt keeps the live transcript: a bot line missing, twice, out of order, or no customer at all", () => {
    expect(mergeTurns(live, [{ bot: 1 }, { customer: "כן" }])).toBeNull();
    expect(mergeTurns(live, [{ bot: 1 }, { bot: 1 }, { bot: 2 }, { customer: "כן" }])).toBeNull();
    expect(mergeTurns(live, [{ bot: 2 }, { bot: 1 }, { customer: "כן" }])).toBeNull();
    expect(mergeTurns(live, [{ bot: 1 }, { bot: 2 }])).toBeNull();
  });

  it("a card number the customer said is removed, as in the live transcript", () => {
    const merged = mergeTurns(live, [{ bot: 1 }, { customer: "הכרטיס 4580 1234 5678 9012" }, { bot: 2 }]);
    expect(merged![1]!.text).not.toMatch(/\d{4} \d{4} \d{4}/);
  });

  it("reads the model's plain text: 'בוט [n]' and 'לקוח: ...', anything else skipped", () => {
    // Gemini 3 also writes "בוט 1" (9.12)
    expect(parseTurns("בוט 1\nבוט: 2\nבוט (3)\nבוט [4]\nבוט 5 אמר").map((t) => t.bot)).toEqual([1, 2, 3, 4]);
    expect(parseTurns("הנה התמלול:\nבוט [1]\nלקוח: מצוין, תודה.\n* בוט [2]\nלקוח:לשניהם\n")).toEqual([
      { bot: 1 },
      { customer: "מצוין, תודה." },
      { bot: 2 },
      { customer: "לשניהם" },
    ]);
  });

  it("asks Gemini Flash with the recording and the numbered bot lines; a bad answer tries the next model", async () => {
    const sent: { url: string; body: { contents: { parts: { inlineData?: { mimeType: string; data: string }; text?: string }[] }[] } }[] = [];
    const answers = [
      "בוט [2]\nבוט [1]", // out of order: not used
      "בוט [1]\nלקוח: מצוין\nבוט [2]\nלקוח: לשניהם",
    ];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: answers.shift() }] } }] }));
    }) as unknown as typeof fetch;
    const improve = geminiTranscriptImprover({ apiKey: "k", models: ["a", "b"], fetchImpl });
    const out = await improve(Buffer.from([1, 2, 3]), "audio/mpeg", live);
    expect(out!.map((l) => l.text)).toEqual([live[0]!.text, "מצוין", live[2]!.text, "לשניהם"]);
    expect(sent.map((s) => s.url.split("/models/")[1])).toEqual(["a:generateContent", "b:generateContent"]);
    const parts = sent[0]!.body.contents[0]!.parts;
    expect(parts[0]!.inlineData).toEqual({ mimeType: "audio/mpeg", data: Buffer.from([1, 2, 3]).toString("base64") });
    expect(parts[1]!.text).toContain("[1] היי עדן, כאן נועה. מה נשמע?");
    expect(parts[1]!.text).toContain("[2] לאיזה מהם");
  });

  it("every model failed: once more after a while, then it throws (the caller keeps the live transcript); nobody spoke: nothing is asked", async () => {
    let calls = 0;
    const fetchImpl = (async () => (calls++, new Response("busy", { status: 503 }))) as unknown as typeof fetch;
    const improve = geminiTranscriptImprover({ apiKey: "k", models: ["a", "b"], retryAfterMs: 1, fetchImpl });
    await expect(improve(Buffer.from([1]), "audio/mpeg", live)).rejects.toThrow("HTTP 503");
    expect(calls).toBe(4);
    expect(await improve(Buffer.from([1]), "audio/mpeg", [live[0]!])).toBeNull();
    expect(calls).toBe(4);
  });
});
