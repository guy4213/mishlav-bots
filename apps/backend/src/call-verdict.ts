/**
 * After a call where the customer talked and the bot ended without a result (they hung up mid-call): did they show
 * interest? Interest -> a rep calls them (the bot doesn't press); none -> closed; unclear -> the retry stands
 * (bot_ai_verdict). Guy, 27.12: "a lead who asked for something and hung up goes to a rep" - 4 of the day's 80 were
 * lost in the queue. Hung up before the offer was heard (a greeting, "מה?") -> unclear: another attempt, not a close
 * (Guy, 27.12, after the day-review test). The same Gemini text models as the call summary; the database applies it only while the
 * contact still waits for that call's retry (a tool's result or a later call wins).
 */
import { transcriptText } from "./call-summary";
import { type GeminiTextOptions, MODELS, URL } from "./notes";
import type { TranscriptLine } from "./transcripts";

export type CallVerdict = "interested" | "not_interested" | "unclear";
export type CallJudge = (lines: TranscriptLine[]) => Promise<{ verdict: CallVerdict; note: string }>;

const INSTRUCTIONS =
  "זה תמלול של שיחת טלפון בין בוט של מכללת מישלב (ימי עיון לחשבי שכר) ללקוח. השיחה נגמרה בלי תוצאה: הלקוח ניתק " +
  "לפני שהבוט סיים. להחליט אם נציג אנושי צריך לחזור אליו:\n" +
  "interested – הלקוח הראה עניין כלשהו בימי העיון: הסכים או ביקש לקבל רשימה או קישור, בחר זום או מלון, שאל על יום, " +
  "מועד, מחיר או מרצה, ביקש שיחזרו אליו, דיבר על הרשמה או תשלום.\n" +
  "not_interested – שמע את ההצעה של הבוט ודחה אותה, אמר שאינו מעוניין, או שמע אותה וניתק בלי שום סימן לעניין.\n" +
  "unclear – אי אפשר לדעת מהתמלול: הלקוח ניתק לפני שהבוט הספיק להציג את ההצעה (ענה רק ברכה או מילה אחת), " +
  "דיבור משובש, או שענתה הקלטה ולא אדם (תא קולי, הודעה של חברת הטלפון).\n" +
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
            properties: { verdict: { type: "STRING", enum: ["interested", "not_interested", "unclear"] }, note: { type: "STRING" } },
            required: ["verdict", "note"],
          },
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20000), // after the call: nobody waits on it
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? "";
    const r = JSON.parse(part) as { verdict?: string; note?: unknown };
    if (r.verdict !== "interested" && r.verdict !== "not_interested" && r.verdict !== "unclear") throw new Error("no verdict in the answer");
    return { verdict: r.verdict as CallVerdict, note: String(r.note ?? "").trim() };
  };
  return async (lines) => {
    const text = `${INSTRUCTIONS}\n\nהתמלול:\n${transcriptText(lines)}`;
    const askAll = () => Promise.any(models.map((m) => ask(m, text)));
    return askAll().catch(askAll);
  };
}
