/**
 * Before dialing: did a rep write in the contact's notes that the customer asked not to be called? (Guy, 9.12: "if
 * they asked not to be called - don't call, and update the status without even calling".)
 *
 * The reps write free text, so a small model reads their lines and answers yes / no - no word lists. The answer is
 * kept per notes text, so a contact is checked again only when its notes changed. A yes: the contact is marked
 * do_not_call without a call (dial.ts). The check failing (network, quota): the contact is not dialed now - the
 * dialer counts it as a failure and tries again in a minute (never a call to someone who may have asked not to be).
 */
import { createHash } from "node:crypto";
import { splitNotes } from "./notes";
import type { GeminiTextOptions } from "./notes";

/** true: the reps' notes say the customer asked not to be called. Only the reps' lines are passed. */
export type DoNotCallCheck = (repNotes: string[]) => Promise<boolean>;

const MODELS = ["gemini-3.1-flash-lite", "gemini-flash-lite-latest"]; // as notes.ts: two at once, the first wins
const URL = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const INSTRUCTIONS =
  "אלה הערות שנציגים של מכללת מישלב כתבו על לקוח אחד. " +
  "השאלה: האם לפי ההערות הלקוח ביקש שלא יתקשרו אליו יותר (להסיר אותו מהרשימה, לא להתקשר, לא להטריד)? " +
  "רק בקשה של הלקוח עצמו שלא יפנו אליו. לא ענה, לא מעוניין כרגע, ביקש שיחזרו אליו במועד אחר, כבר נרשם – זו לא בקשה כזאת. " +
  "אם ביקש להסיר ואחר כך כתוב שביקש שיחזרו אליו או שחזר לדבר איתנו – הקובעת היא ההערה המאוחרת.";

/** A yes / no from a Gemini text model: two models at once, the first answer wins, one retry. */
export function geminiDoNotCallCheck(opts: GeminiTextOptions): DoNotCallCheck {
  const doFetch = opts.fetchImpl ?? fetch;
  const models = opts.models ?? MODELS;
  const ask = async (model: string, text: string): Promise<boolean> => {
    const res = await doFetch(URL(model), {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: {
          temperature: 0,
          thinkingConfig: { thinkingLevel: "minimal" },
          responseMimeType: "application/json",
          responseSchema: { type: "OBJECT", properties: { asked_not_to_call: { type: "BOOLEAN" } }, required: ["asked_not_to_call"] },
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15000), // before a call: the dialer waits on it
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? "";
    const v = (JSON.parse(part) as { asked_not_to_call?: unknown }).asked_not_to_call;
    if (typeof v !== "boolean") throw new Error("no answer in Gemini's reply");
    return v;
  };
  return async (repNotes) => {
    const text = `${INSTRUCTIONS}\n\nההערות:\n${repNotes.join("\n")}`;
    const askAll = () => Promise.any(models.map((m) => ask(m, text)));
    return askAll().catch(askAll);
  };
}

const CACHE_MAX = 5000;

/**
 * Wraps a check so each notes text is checked once (the answer kept in memory; a restart checks again). No reps'
 * notes: false without asking. A failed check is not kept.
 */
export function cachedDoNotCallCheck(check: DoNotCallCheck): (notes: string | null | undefined) => Promise<boolean> {
  const answers = new Map<string, boolean>();
  return async (notes) => {
    const rep = splitNotes(notes).rep;
    if (!rep.length) return false;
    const key = createHash("sha256").update(rep.join("\n")).digest("hex");
    const known = answers.get(key);
    if (known !== undefined) return known;
    const answer = await check(rep);
    if (answers.size >= CACHE_MAX) answers.clear();
    answers.set(key, answer);
    return answer;
  };
}
