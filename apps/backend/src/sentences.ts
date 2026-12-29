/**
 * The bot's fixed sentences, editable in the dashboard (Guy, 26.12): Mishlav write what they want the bot to say, the
 * AI words it by the bot's rules (sentence-writer.ts), every scenario runs with it (sentence-test.ts), and only then it
 * is activated - a new version in Supabase bot_sentence_versions; going back to any version is one click.
 *
 * What can change is only the wording of these sentences - never when they are said, the tools or the flow.
 *   - by gender (config/address/<gender>.md, "המשפטים הקבועים"): the file holds the original; a version's text
 *     replaces the quoted sentence of that line.
 *   - closings (tools/closings.ts, gender-neutral): the text before the goodbye; "יום נעים, להתראות." is always added
 *     after it - the phone line knows by it that the goodbye was said, and hangs up.
 * Nothing changed (or Supabase down): the original sentences, as before.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GOODBYE,
  SAY_BOOKED,
  SAY_COMPANY_FORM_SENT,
  SAY_END_CALL,
  SAY_HANDED_TO_REP,
  SAY_LINK_SENT,
} from "./tools/closings";

export const SENTENCE_GENDERS = ["male", "female", "unknown"] as const;
export type SentenceGender = (typeof SENTENCE_GENDERS)[number];
/** A sentence's text: by gender, or one for everyone (closings). */
export type SentenceText = { male: string; female: string; unknown: string } | { all: string };
/** A version: only the changed sentences, by id. */
export type SentenceOverrides = Record<string, SentenceText>;

export interface SentenceDef {
  id: string;
  group: string;
  /** its name on the screen */
  name: string;
  /** when the bot says it */
  when: string;
  /** by gender: the line's label in config/address/<gender>.md */
  label?: string;
  /** a closing: the original, with the goodbye (tools/closings.ts) */
  closing?: string;
}

export const SENTENCES: SentenceDef[] = [
  { id: "open", group: "פתיחה והצעה", name: "פתיחה", when: "המשפט הראשון בשיחה, מיד אחרי \"היי {שם}, כאן נועה, הנציגה הדיגיטלית של מכללת מישלב.\"", label: "פתיחה" },
  { id: "wait", group: "פתיחה והצעה", name: "ממתינה על הקו", when: "הלקוח ביקש רגע להסתכל ברשימה", label: "ממתינה" },
  { id: "more", group: "פתיחה והצעה", name: "יום נוסף", when: "הלקוח אישר יום", label: "יום נוסף" },
  { id: "closed", group: "פתיחה והצעה", name: "ימים סגורים", when: "הלקוח לא רוצה יום נוסף", label: "ימים סגורים" },
  { id: "link_sent", group: "משפטי סיום", name: "אחרי שליחת קישור", when: "קישור הרכישה נשלח בוואטסאפ", closing: SAY_LINK_SENT },
  { id: "company_form", group: "משפטי סיום", name: "אחרי טופס לחברות", when: "החברה משלמת – הטופס נשלח", closing: SAY_COMPANY_FORM_SENT },
  { id: "booked", group: "משפטי סיום", name: "אחרי קביעת מועד", when: "המועד נאמר בחזרה והלקוח אישר", closing: SAY_BOOKED },
  { id: "handed_to_rep", group: "משפטי סיום", name: "העברה לנציג", when: "נציג יחזור בהקדם", closing: SAY_HANDED_TO_REP },
  { id: "not_interested", group: "משפטי סיום", name: "לא מעוניין", when: "הלקוח לא מעוניין", closing: SAY_END_CALL.not_interested },
  { id: "do_not_call", group: "משפטי סיום", name: "הסרה", when: "הלקוח ביקש שלא יתקשרו אליו", closing: SAY_END_CALL.do_not_call },
  { id: "already_registered", group: "משפטי סיום", name: "כבר נרשם", when: "הלקוח כבר נרשם", closing: SAY_END_CALL.already_registered },
  { id: "wrong_number", group: "משפטי סיום", name: "מספר שגוי", when: "זה לא הלקוח", closing: SAY_END_CALL.wrong_number },
];
const BY_ID = new Map(SENTENCES.map((d) => [d.id, d]));
export const sentenceDef = (id: string) => BY_ID.get(id);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// "    - פתיחה: "...""  (the quoted sentence of a fixed line)
const lineRe = (label: string) => new RegExp(`^(\\s*- ${escapeRe(label)}: ")(.*)("\\s*)$`, "m");

/** A closing without its goodbye: what is edited. */
export const withoutGoodbye = (s: string) => s.slice(0, s.length - GOODBYE.length).replace(/[\s,]+$/, "");
/** The original text of a sentence (the files and closings.ts). */
export function originalText(def: SentenceDef, addressDir: string): SentenceText {
  if (def.closing) return { all: withoutGoodbye(def.closing) };
  const text = {} as Record<SentenceGender, string>;
  for (const g of SENTENCE_GENDERS) {
    let file = "";
    try {
      file = readFileSync(join(addressDir, `${g}.md`), "utf8");
    } catch {}
    text[g] = lineRe(def.label!).exec(file)?.[2] ?? "";
  }
  return text;
}

/** The address rules of a gender with a version's sentences in place of the originals. */
export function applyToAddressRules(rules: string, gender: SentenceGender, overrides: SentenceOverrides): string {
  let out = rules;
  for (const def of SENTENCES) {
    const o = overrides[def.id];
    if (!def.label || !o || !(gender in o)) continue;
    const text = (o as Record<SentenceGender, string>)[gender];
    out = out.replace(lineRe(def.label), (_m, a: string, _b: string, c: string) => `${a}${text}${c}`);
  }
  return out;
}

/** A closing as the bot says it: the version's text, or the original; always with the goodbye. */
export function closingSentence(id: string, overrides: SentenceOverrides): string {
  const def = BY_ID.get(id);
  if (!def?.closing) throw new Error(`not a closing sentence: ${id}`);
  const o = overrides[id];
  return o && "all" in o ? `${o.all} ${GOODBYE}` : def.closing;
}

const placeholders = (s: string) => (s.match(/<[^<>]+>/g) ?? []).sort();

/**
 * The part the bot fills in (<היום שבחר>) put back by the code when the AI lost or changed it: the original's opening
 * up to it ("אז סיכמנו על <היום שבחר>.") before the new text. Only in the sentences that have one.
 */
export function keepPlaceholders(text: SentenceText, original: SentenceText): SentenceText {
  if ("all" in text) return text;
  const fix = (t: string, orig: string) => {
    const want = placeholders(orig);
    if (!want.length || want.join() === placeholders(t).join()) return t;
    const opening = orig.slice(0, orig.lastIndexOf(">") + 1).trim(); // "אז סיכמנו על <היום שבחר>"
    const rest = t.replace(/<[^<>]+>/g, "").replace(/\s+/g, " ").replace(/\s([,.?])/g, "$1").replace(/^[\s,.]+/, "").trim();
    return `${opening}. ${rest}`;
  };
  const o = original as Record<string, string>;
  return { male: fix(text.male, o.male ?? ""), female: fix(text.female, o.female ?? ""), unknown: fix(text.unknown, o.unknown ?? "") };
}
/**
 * The checks after the AI worded it, without AI: the parts the bot fills in kept, one short line, no quotes (they
 * end the line in the address file), and no goodbye in a closing (it is added). Hebrew reasons, for the screen.
 */
export function checkSentence(def: SentenceDef, text: SentenceText, original: SentenceText): string[] {
  const errors: string[] = [];
  const parts = "all" in text ? [["all", text.all] as const] : SENTENCE_GENDERS.map((g) => [g, text[g]] as const);
  const who: Record<string, string> = { all: "", male: " (לגבר)", female: " (לאישה)", unknown: " (כשלא ידוע)" };
  for (const [g, t] of parts) {
    const orig = (original as Record<string, string>)[g] ?? "";
    if (!t?.trim()) errors.push(`המשפט ריק${who[g]}`);
    else {
      if (t.length > 260) errors.push(`המשפט ארוך מדי לטלפון${who[g]} – עד 260 תווים`);
      if (/[\r\n"]/.test(t)) errors.push(`יש במשפט ירידת שורה או מירכאות${who[g]}`);
      const want = placeholders(orig);
      if (want.join() !== placeholders(t).join()) errors.push(`חסר במשפט החלק שהבוט ממלא לבד: ${want.join(", ") || "(אין)"}${who[g]}`);
      if (def.closing && t.includes("להתראות")) errors.push("בלי פרידה במשפט – \"יום נעים, להתראות.\" נוסף אחריו לבד");
    }
  }
  return errors;
}

/** The version the bot says now (one per process: the server refreshes it from Supabase every minute). */
class ActiveSentences {
  version = 1;
  overrides: SentenceOverrides = {};
  constructor() {
    // a text run of the scenarios with sentences not activated yet (sentence-test.ts): its own process
    const env = process.env.SENTENCE_OVERRIDES;
    if (env) {
      try {
        this.overrides = JSON.parse(env) as SentenceOverrides;
      } catch {}
    }
  }
  at: string | null = null;
  by: string | null = null;
  set(version: number, overrides: SentenceOverrides, meta: { at?: string; by?: string } = {}) {
    this.version = version;
    this.overrides = overrides ?? {};
    this.at = meta.at ?? null;
    this.by = meta.by ?? null;
  }
  /** for the dashboard, next to the server's version */
  info() {
    return { version: this.version, at: this.at, by: this.by };
  }
  closing(id: string) {
    return closingSentence(id, this.overrides);
  }
}
export const activeSentences = new ActiveSentences();
