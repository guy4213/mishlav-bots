/**
 * The transcript made again after the call, for the dashboard. During the call Gemini Live transcribes the customer
 * in a hurry and often wrong ("Très bien", "et les espaces privés", "להתראות" for "לשניהם" - 8-9.12), though the bot
 * itself heard right. After it, Gemini Flash listens to the recording (stereo: the customer left, the bot right) and
 * writes the customer's lines again. The bot's lines are never rewritten: the model only says where each one goes, by
 * its number, and the text is taken from the live transcript (Flash once wrote another name in the greeting).
 * Any doubt - a bot line missing, twice or out of order - and the live transcript stays.
 */
import { redactText } from "./redact";
import type { TranscriptLine } from "./transcripts";

export type TranscriptImprover = (audio: Buffer, mimeType: string, lines: TranscriptLine[]) => Promise<TranscriptLine[] | null>;

export interface ImproverOptions {
  apiKey: string;
  models?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const MODELS = ["gemini-3-flash-preview", "gemini-flash-latest"]; // one after the other: the second only if the first failed
const URL = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const prompt = (bot: string[]) =>
  "זו הקלטת סטריאו של שיחת טלפון בעברית: בערוץ השמאלי הלקוח, בערוץ הימני הבוט (נועה ממכללת מישלב).\n" +
  "אלה המשפטים שהבוט אמר, ממוספרים ובסדר:\n" +
  bot.map((t, i) => `[${i + 1}] ${t}`).join("\n") +
  "\n\nכתוב את השיחה כולה בסדר הזמנים, תור אחרי תור: תור של הבוט – רק המספר שלו (bot), כל מספר פעם אחת ובסדר; " +
  "תור של הלקוח – מה שאמר (customer), מתומלל מהערוץ השמאלי מילה במילה, בעברית כפי שנאמרה. " +
  "גם תשובה קצרה של הלקוח ('כן', 'לא') היא תור. מילה לא ברורה – [לא ברור]. לא להמציא ולא לתקן.";

const SCHEMA = {
  type: "OBJECT",
  properties: {
    turns: {
      type: "ARRAY",
      items: { type: "OBJECT", properties: { bot: { type: "INTEGER" }, customer: { type: "STRING" } } },
    },
  },
  required: ["turns"],
};

/** The model's turns -> the transcript, or null when its bot numbers aren't exactly 1..n in order. */
export function mergeTurns(lines: TranscriptLine[], turns: { bot?: number; customer?: string }[]): TranscriptLine[] | null {
  const bot = lines.filter((l) => l.role === "assistant");
  const out: TranscriptLine[] = [];
  let next = 0;
  for (const t of turns) {
    if (typeof t.bot === "number") {
      if (t.bot !== next + 1) return null; // missing, twice or out of order
      out.push(bot[next]!);
      next++;
    } else if (typeof t.customer === "string" && t.customer.trim()) {
      const ts = out.at(-1)?.ts ?? lines[0]?.ts ?? "";
      out.push({ ts, role: "user", text: redactText(t.customer.replace(/\s+/g, " ").trim()).text });
    }
  }
  if (next !== bot.length) return null;
  // the customer spoke in the live transcript: some of it must be there
  if (lines.some((l) => l.role === "user") && !out.some((l) => l.role === "user")) return null;
  return out;
}

export function geminiTranscriptImprover(opts: ImproverOptions): TranscriptImprover {
  const doFetch = opts.fetchImpl ?? fetch;
  const ask = async (model: string, audio: Buffer, mimeType: string, text: string) => {
    const res = await doFetch(URL(model), {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ inlineData: { mimeType, data: audio.toString("base64") } }, { text }] }],
        generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: SCHEMA },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000), // after the call: nobody waits on it
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? "";
    const turns = (JSON.parse(part) as { turns?: unknown }).turns;
    if (!Array.isArray(turns)) throw new Error("no turns in the answer");
    return turns as { bot?: number; customer?: string }[];
  };
  return async (audio, mimeType, lines) => {
    const bot = lines.filter((l) => l.role === "assistant").map((l) => l.text);
    if (!bot.length || !lines.some((l) => l.role === "user")) return null;
    const text = prompt(bot);
    let lastErr: unknown = null;
    for (const model of opts.models ?? MODELS) {
      try {
        const merged = mergeTurns(lines, await ask(model, audio, mimeType, text));
        if (merged) return merged;
        lastErr = new Error(`${model}: the bot's lines didn't come back in order`);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  };
}
