/**
 * After a call where the customer talked and the bot ended without a result (they hung up mid-call): did they show
 * interest? Interest -> a rep calls them (the bot doesn't press); none -> closed; unclear -> the retry stands
 * (bot_ai_verdict). Guy, 27.12: "a lead who asked for something and hung up goes to a rep" - 4 of the day's 80 were
 * lost in the queue. Hung up before the offer was heard (a greeting, "מה?") -> unclear: another attempt, not a close
 * (Guy, 27.12, after the day-review test). The same Gemini text models as the call summary; the database applies it only while the
 * contact still waits for that call's retry (a tool's result or a later call wins).
 */
import { fromLocal, toLocalParts } from "@mishlav/shared";
import { transcriptText } from "./call-summary";
import { type GeminiTextOptions, MODELS, URL } from "./notes";
import type { TranscriptLine } from "./transcripts";

export type CallVerdict = "interested" | "not_interested" | "unclear" | "voicemail";
/** callback_at: a day and time the customer asked for, or the bot promised (Guy, 28.12: "נציג יחזור ביום רביעי
 * ב-10:50" was said, and nothing recorded it) - the rep task gets it. */
export type CallJudgement = { verdict: CallVerdict; note: string; callback_at?: Date | null };
export type CallJudge = (lines: TranscriptLine[], at?: Date) => Promise<CallJudgement>;

const TZ = "Asia/Jerusalem";
const WEEKDAY_HE = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
/** "יום שני 28.12.2026 10:46" */
function whenHe(d: Date) {
  const p = toLocalParts(d, TZ);
  const wd = WEEKDAY_HE[new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()];
  return `יום ${wd} ${p.day}.${p.month}.${p.year} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}
/** "2026-12-30T10:50" (Israel) -> the moment; anything else -> null */
export function localTime(v: unknown): Date | null {
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v.trim()) : null;
  if (!m) return null;
  const d = fromLocal(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), TZ);
  return Number.isNaN(d.getTime()) ? null : d;
}

const INSTRUCTIONS =
  "זה תמלול של שיחת טלפון בין בוט של מכללת מישלב (ימי עיון לחשבי שכר) ללקוח. השיחה נגמרה בלי תוצאה: הלקוח ניתק " +
  "לפני שהבוט סיים. להחליט אם נציג אנושי צריך לחזור אליו:\n" +
  "interested – הלקוח הראה עניין כלשהו בימי העיון: הסכים או ביקש לקבל רשימה או קישור, בחר זום או מלון, שאל על יום, " +
  "מועד, מחיר או מרצה, ביקש שיחזרו אליו, דיבר על הרשמה או תשלום.\n" +
  "not_interested – שמע את ההצעה של הבוט ודחה אותה, אמר שאינו מעוניין, או שמע אותה וניתק בלי שום סימן לעניין.\n" +
  "unclear – אי אפשר לדעת מהתמלול: הלקוח ניתק לפני שהבוט הספיק להציג את ההצעה (ענה רק ברכה או מילה אחת), " +
  "או דיבור משובש.\n" +
  "voicemail – לא ענה אדם אלא הקלטה: תא קולי או הודעה של חברת הטלפון. תא קולי בישראל מקריא לרוב את מספר הטלפון שחויג, " +
  "ספרה אחרי ספרה, או מבקש להשאיר הודעה. אדם שמדבר באופן טבעי – גם אם עם מישהו אחר ולא עם הבוט – הוא לא הקלטה.\n" +
  "callback_at – רק אם נקבע יום או שעה לחזור ללקוח (הלקוח ביקש, או הבוט אמר שנחזור או שנציג יחזור במועד מסוים): " +
  "המועד בשעון ישראל, בפורמט YYYY-MM-DDTHH:MM, לפי תאריך השיחה. בלי שעה – 10:00. לא נקבע מועד – ריק.\n" +
  "note – משפט קצר אחד בעברית לנציג: מה הלקוח רצה או אמר. לא להמציא שום דבר שלא נאמר.";

export function geminiCallJudge(opts: GeminiTextOptions): CallJudge {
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
            properties: {
              verdict: { type: "STRING", enum: ["interested", "not_interested", "unclear", "voicemail"] },
              note: { type: "STRING" },
              callback_at: { type: "STRING" },
            },
            required: ["verdict", "note"],
          },
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20000), // after the call: nobody waits on it
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? "";
    const r = JSON.parse(part) as { verdict?: string; note?: unknown; callback_at?: unknown };
    if (!["interested", "not_interested", "unclear", "voicemail"].includes(String(r.verdict))) throw new Error("no verdict in the answer");
    return { verdict: r.verdict as CallVerdict, note: String(r.note ?? "").trim(), callback_at: localTime(r.callback_at) };
  };
  return async (lines, at) => {
    const text = `${INSTRUCTIONS}\n\n${at ? `השיחה התקיימה ב${whenHe(at)} (שעון ישראל).\n\n` : ""}התמלול:\n${transcriptText(lines)}`;
    const askAll = () => Promise.any(models.map((m) => ask(m, text)));
    return askAll().catch(askAll);
  };
}
