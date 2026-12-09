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
  /** every model failed (Google busy: 503, or no answer): one more round after this long */
  retryAfterMs?: number;
  fetchImpl?: typeof fetch;
}

const MODELS = ["gemini-3-flash-preview", "gemini-flash-latest"]; // one after the other: the second only if the first failed
const URL = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

// Plain text, as tried on real calls (9.12: ~11 s for a 2.5-minute call). Thinking stays on: "low" answered in 2 s
// but wrote "הבנתי" for the customer's "פרטי".
const prompt = (bot: string[]) =>
  "זו הקלטת סטריאו של שיחת טלפון בעברית: בערוץ השמאלי הלקוח, בערוץ הימני הבוט (נועה ממכללת מישלב).\n" +
  "אלה המשפטים שהבוט אמר, ממוספרים ובסדר:\n" +
  bot.map((t, i) => `[${i + 1}] ${t}`).join("\n") +
  "\n\nכתוב את השיחה כולה בסדר הזמנים, שורה לכל תור דיבור:\n" +
  "תור של הבוט – רק 'בוט [מספר]', כל מספר פעם אחת ובסדר.\n" +
  "תור של הלקוח – 'לקוח: ' ואחריו מה שאמר, מתומלל מהערוץ השמאלי מילה במילה, בעברית כפי שנאמרה.\n" +
  "גם תשובה קצרה של הלקוח ('כן', 'לא') היא תור. מילה לא ברורה – [לא ברור]. בלי שום טקסט אחר.";

/** The model's lines -> turns: "בוט [3]" is the bot's line 3 (also "בוט 3", "בוט: 3", "בוט (3)" - Gemini 3 wrote
 * "בוט 1" on 9.12 and the whole transcript was dropped), "לקוח: ..." the customer; anything else is skipped. */
export function parseTurns(text: string): { bot?: number; customer?: string }[] {
  return text.split("\n").flatMap((raw): { bot?: number; customer?: string }[] => {
    const line = raw.replace(/^[\s*>-]+/, "").trim();
    const bot = /^בוט\s*:?\s*[[(]?\s*(\d+)\s*[\])]?\s*$/.exec(line);
    if (bot) return [{ bot: Number(bot[1]) }];
    const customer = /^לקוח\s*:\s*(.*)$/.exec(line);
    return customer ? [{ customer: customer[1]! }] : [];
  });
}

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
        generationConfig: { temperature: 0 },
      }),
      // after the call: nobody waits on it (9.12: the second model answered right after 110 s)
      signal: AbortSignal.timeout(opts.timeoutMs ?? 150_000),
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const answer = (body.candidates?.[0]?.content?.parts ?? []).filter((p) => p.text && !p.thought).map((p) => p.text).join("");
    return parseTurns(answer);
  };
  return async (audio, mimeType, lines) => {
    const bot = lines.filter((l) => l.role === "assistant").map((l) => l.text);
    if (!bot.length || !lines.some((l) => l.role === "user")) return null;
    const text = prompt(bot);
    let lastErr: unknown = null;
    for (let round = 0; round < 2; round++) {
      if (round) await new Promise((r) => setTimeout(r, opts.retryAfterMs ?? 30_000)); // Google busy: once more, later
      for (const model of opts.models ?? MODELS) {
        try {
          const merged = mergeTurns(lines, await ask(model, audio, mimeType, text));
          if (merged) return merged;
          lastErr = new Error(`${model}: the bot's lines didn't come back in order`);
        } catch (err) {
          lastErr = err;
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  };
}
