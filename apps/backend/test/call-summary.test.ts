import { describe, expect, it } from "vitest";
import { geminiCallSummarizer, transcriptText } from "../src/call-summary";

const lines = [
  { ts: "1", role: "assistant", text: "היי רונית, כאן נועה ממכללת מישלב. מה נשמע?" },
  { ts: "2", role: "user", text: "דרך החברה, המעסיק משלם." },
];

describe("the call summary (the dashboard's call drawer)", () => {
  it("asks Gemini with the transcript, and writes the items as one line", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      asked.push(JSON.parse(init.body as string).contents[0].parts[0].text);
      const items = ["התעניינה ביום העיון בזום בפברואר", "ההרשמה דרך החברה – נשלח טופס"];
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items }) }] } }] }));
    }) as unknown as typeof fetch;
    const summarize = geminiCallSummarizer({ apiKey: "k", models: ["m"], fetchImpl });
    expect(await summarize(lines)).toBe("✓ התעניינה ביום העיון בזום בפברואר · ✓ ההרשמה דרך החברה – נשלח טופס");
    expect(asked[0]).toContain("לקוח: דרך החברה, המעסיק משלם.");
    expect(asked[0]).toContain("במה הלקוח התעניין");
  });

  it("nobody answered (only the bot): no summary, Gemini isn't asked", async () => {
    let called = false;
    const fetchImpl = (async () => {
      called = true;
      return new Response("{}");
    }) as unknown as typeof fetch;
    expect(await geminiCallSummarizer({ apiKey: "k", fetchImpl })([lines[0]!])).toBe("");
    expect(called).toBe(false);
  });

  it("the transcript as the model reads it", () => {
    expect(transcriptText(lines)).toBe("בוט: היי רונית, כאן נועה ממכללת מישלב. מה נשמע?\nלקוח: דרך החברה, המעסיק משלם.");
  });
});
