/**
 * A short summary of one call for the dashboard's call drawer (calls.summary): what the customer was interested in,
 * what they asked, what was done (Eden, 30.11: "the most important thing - what they were interested in").
 * Made after the call from its transcript (card numbers already removed, transcripts.ts) by the same Gemini text
 * model as the notes summary - the call itself already runs on Gemini.
 */
import { type GeminiTextOptions, geminiItems, summaryText } from "./notes";
import type { TranscriptLine } from "./transcripts";

/** The summary text ("✓ item · ✓ item"), or "" when there is nothing to sum up. */
export type CallSummarizer = (lines: TranscriptLine[]) => Promise<string>;

const INSTRUCTIONS =
  "זה תמלול של שיחת טלפון בין בוט של מכללת מישלב (ימי עיון לחשבי שכר) ללקוח. " +
  "לסכם אותה לצ'קליסט קצר בעברית, לנציג שיקרא אותו בדשבורד. הפריט הראשון: במה הלקוח התעניין " +
  "(איזה יום עיון, זום או מלון, מועד, נושא) – או שלא התעניין. אחריו: מה ביקש או שאל, ומה נעשה בסוף " +
  "(קישור נשלח, טופס לחברה, רשימת ימי העיון, שיחה חוזרת ומתי, הועבר לנציג, ביקש הסרה). " +
  "כל פריט – משפט קצר אחד. לא להמציא שום דבר שלא נאמר. בין 2 ל-4 פריטים.";

/** The transcript as the model reads it: "לקוח: …" / "בוט: …". */
export function transcriptText(lines: TranscriptLine[]): string {
  return lines.map((l) => `${l.role === "user" ? "לקוח" : "בוט"}: ${l.text}`).join("\n");
}

export function geminiCallSummarizer(opts: GeminiTextOptions): CallSummarizer {
  const ask = geminiItems(opts);
  return async (lines) => {
    // nobody answered, or only the bot spoke: nothing to sum up
    if (!lines.some((l) => l.role === "user")) return "";
    return summaryText(await ask(`${INSTRUCTIONS}\n\nהתמלול:\n${transcriptText(lines)}`));
  };
}
