/**
 * The end-of-day review by Gemini, in shadow (Guy, 27.12). The daily Claude review (a scheduled session) reads every
 * call of the day and fixes statuses; Guy wants to know whether Gemini on the server does it as well before one
 * replaces the other. So, once the dialer is done for the day, this reads each of the day's calls and records what
 * it would decide (shadow_reviews) - it changes nothing. The Claude review compares and reports the agreement.
 * Tried on 27.12's 80 calls: every lead found; the rest differed only on customers who hung up after a word.
 */
import { type BusinessHours, dayWindow, fromLocal, toLocalParts } from "@mishlav/shared";
import { transcriptText } from "./call-summary";
import { type GeminiTextOptions, MODELS, URL } from "./notes";
import type { TranscriptLine } from "./transcripts";

export const DECISIONS = ["retry", "rep", "not_interested", "callback", "registered", "link_sent", "do_not_call", "wrong_number", "company"] as const;
export type DayDecision = (typeof DECISIONS)[number];

export interface DayReviewCall {
  call_id: string;
  started_at: string;
  duration_sec: number | null;
  outcome: string | null;
  reason: string | null;
  transcript: TranscriptLine[] | null;
  status: string | null;
}
export interface ShadowReviewRow {
  call_id: string;
  day: string;
  decision: DayDecision;
  note: string;
  status_then: string | null;
  model: string | null;
}
export interface ShadowReviewStore {
  /** the dialer's calls from `start` to `end` that have no shadow review yet, with their contact's status now */
  callsToReview(start: Date, end: Date): Promise<DayReviewCall[]>;
  saveShadowReviews(rows: ShadowReviewRow[]): Promise<void>;
}
export type DayReviewer = (call: DayReviewCall) => Promise<{ decision: DayDecision; note: string; model: string }>;

// what the bot itself recorded in the call; the after-call verdict's (interest / no interest) is left out - the
// review decides those again from the call itself
const RECORDED: Record<string, string> = {
  LINK_SENT: "נשלח קישור", CALLBACK: "נקבעה שיחה חוזרת", HOT_LEAD: "הועבר לנציג", DO_NOT_CALL: "ביקש הסרה", VOICEMAIL: "תא קולי",
  NOT_INTERESTED: "לא מעוניין", COMPANY: "רכישה דרך החברה", ALREADY_REGISTERED: "כבר רשום", WRONG_NUMBER: "מספר שגוי",
};
export const recordedByBot = (c: Pick<DayReviewCall, "outcome" | "reason">) =>
  c.reason === "interest" || c.outcome === "NOT_INTERESTED" ? null : (RECORDED[c.outcome ?? ""] ?? null);

const INSTRUCTIONS =
  "זו שיחה של בוט טלפוני של מכללת מישלב (ימי עיון לחשבי שכר) עם לקוח. בסוף היום בודקים כל שיחה: מה הסטטוס הנכון של הלקוח.\n" +
  "retry – לא ענה, תפוס, תא קולי או הקלטה של חברת הטלפון, הרים ושתק, ניתק לפני שהבוט הציג את ההצעה, או שאי אפשר לדעת מהתמלול. ניסיון נוסף.\n" +
  "rep – הלקוח הראה עניין והשיחה לא נגמרה בתוצאה: הסכים או ביקש רשימה או קישור, בחר זום או מלון, שאל על יום, מועד, מחיר או מרצה, " +
  "ביקש שיחזרו אליו בלי שעה מוגדרת, דיבר על הרשמה או תשלום. נציג יחזור.\n" +
  "not_interested – שמע את ההצעה ודחה, אמר שאינו מעוניין, או שמע אותה וניתק בלי שום סימן לעניין.\n" +
  "callback – נקבעה שיחה חוזרת בשעה מוגדרת. registered – כבר רשום. link_sent – נשלח קישור רכישה. " +
  "do_not_call – ביקש שלא יתקשרו אליו. wrong_number – מספר שגוי. company – רכישה דרך החברה.\n" +
  "קישור או רשימה נשלחו רק אם הבוט רשם \"נשלח קישור\" – אם הבוט רק אמר שהוא שולח, השליחה לא הושלמה.\n" +
  "אם הבוט רשם תוצאה בשיחה והיא תואמת למה שנאמר – זו ההחלטה. note – משפט קצר בעברית: למה.";

export function geminiDayReviewer(opts: GeminiTextOptions): DayReviewer {
  const doFetch = opts.fetchImpl ?? fetch;
  const models = opts.models ?? MODELS;
  const ask = async (model: string, text: string) => {
    const res = await doFetch(URL(model), {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: {
          temperature: 0,
          thinkingConfig: { thinkingLevel: "minimal" },
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: { decision: { type: "STRING", enum: [...DECISIONS] }, note: { type: "STRING" } },
            required: ["decision", "note"],
          },
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? "";
    const r = JSON.parse(part) as { decision?: string; note?: unknown };
    if (!DECISIONS.includes(r.decision as DayDecision)) throw new Error("no decision in the answer");
    return { decision: r.decision as DayDecision, note: String(r.note ?? "").trim(), model };
  };
  return async (call) => {
    const text =
      `${INSTRUCTIONS}\n\nהבוט רשם בשיחה: ${recordedByBot(call) ?? "כלום"}\nמשך: ${call.duration_sec ?? 0} שניות\n\n` +
      `התמלול:\n${transcriptText(call.transcript ?? [])}`;
    const askAll = () => Promise.any(models.map((m) => ask(m, text)));
    return askAll().catch(askAll);
  };
}

export interface DayReviewDeps {
  store: ShadowReviewStore;
  review: DayReviewer;
  bh: BusinessHours;
  now: () => Date;
  /** the dialer's count against its limit: the day is reviewed once it is done (or the business day closed) */
  dialer: () => { calls_today: number; daily_limit: number | null } | null;
  log: (text: string) => void;
}

/**
 * Reviews today's calls once the dialer is done: after closing time, or the daily limit reached and the last call
 * 10 minutes old (its transcript and the after-call verdict are in). Each call once (a restart goes on where it
 * stopped). Returns how many were reviewed, null when not due.
 */
export async function runDayReview(deps: DayReviewDeps): Promise<number | null> {
  const now = deps.now();
  const tz = deps.bh.timezone;
  const p = toLocalParts(now, tz);
  const w = dayWindow(p, deps.bh);
  if ("closed" in w) return null;
  const st = deps.dialer();
  const closed = p.hour * 60 + p.minute >= w.close;
  const limitReached = !!st && st.daily_limit !== null && st.calls_today >= st.daily_limit;
  if (!closed && !limitReached) return null;
  const start = fromLocal(p.year, p.month, p.day, 0, 0, tz);
  const calls = await deps.store.callsToReview(start, now);
  if (!calls.length) return 0;
  const last = Math.max(...calls.map((c) => Date.parse(c.started_at)));
  if (!closed && now.getTime() - last < 10 * 60_000) return null;
  const day = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const rows: ShadowReviewRow[] = [];
  for (let i = 0; i < calls.length; i += 4) {
    const batch = await Promise.all(
      calls.slice(i, i + 4).map(async (c): Promise<ShadowReviewRow | null> => {
        const base = { call_id: c.call_id, day, status_then: c.status };
        if (!(c.transcript ?? []).some((l) => l.role === "user")) return { ...base, decision: "retry", note: "הלקוח לא אמר כלום", model: null };
        try {
          return { ...base, ...(await deps.review(c)) };
        } catch (err) {
          deps.log(`[day-review] ${c.call_id}: ${(err as Error).message}`);
          return null; // the next check tries it again
        }
      }),
    );
    rows.push(...batch.filter((r): r is ShadowReviewRow => r !== null));
  }
  if (rows.length) await deps.store.saveShadowReviews(rows);
  deps.log(`[day-review] ${day}: ${rows.length} of ${calls.length} calls reviewed (shadow)`);
  return rows.length;
}
