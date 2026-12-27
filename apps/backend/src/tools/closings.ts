/**
 * The bot's closing sentences: fixed, built by the server, said word for word (`say_he` in a tool response).
 * Gender-neutral on purpose, so the last thing the customer hears is never in the wrong gender, and no
 * creative goodbyes ("I'm ending the call", "pleasant payment").
 * Every one ends with GOODBYE: the phone line uses it to know the goodbye was already said.
 */
import { addDays, dateKey, toLocalParts, type EndCallReason } from "@mishlav/shared";

// a period, not "!": with "!" the bot said "להתראות" rising, like a question (Guy, 24.11)
export const GOODBYE = "יום נעים, להתראות.";

// the link goes only by WhatsApp (Mishlav: never by SMS). While it is sent, the phone line itself plays "אני שולחת
// עכשיו את הקישור…" in the bot's voice (apps/phone/src/fixed-lines.js) - the model says nothing before the tool;
// the tool answers once Texter confirmed it (SAY_LINK_SENT) or failed (SAY_LINK_FAILED)
// no "אליך": written the same for a man and a woman, said differently - a fixed sentence can't know which (28.11)
/** The time was already said back and agreed ("רק לוודא – … נכון?" / "זה מתאים?"): not said again (Guy, 17.12). */
export const SAY_BOOKED = `מעולה, נרשם. ${GOODBYE}`;
export const SAY_LINK_SENT = `הקישור נשלח בוואטסאפ. ${GOODBYE}`;
export const SAY_LINK_FAILED = `הייתה תקלה בשליחת הקישור, נציג יחזור עם הקישור בהקדם. ${GOODBYE}`;
// the customer once answered "הסר" to Mishlav's WhatsApp messages: Texter sends them nothing (27.12)
export const SAY_LINK_UNSUBSCRIBED = `אי אפשר לשלוח לך הודעות בוואטסאפ, אז נציג יחזור אליך עם הקישור בהקדם. ${GOODBYE}`;
// the customer asked for the link again and again without saying who pays (Guy, 9.12: don't lose the lead)
export const SAY_LINK_SENT_UNANSWERED = `שלחתי בוואטסאפ קישור להרשמה פרטית. אם בסוף החברה משלמת, אפשר לפנות אלינו ונשלח טופס לחברות. ${GOODBYE}`;
// several study days in one call (send_purchase_link with more_day_ids): a link for each, said once
export const SAY_LINKS_SENT = `הקישורים נשלחו בוואטסאפ, קישור לכל יום עיון. ${GOODBYE}`;
export const SAY_LINKS_PARTLY_SENT = `חלק מהקישורים נשלחו בוואטסאפ, ונציג יחזור עם השאר בהקדם. ${GOODBYE}`;
export const SAY_HANDED_TO_REP = `העברתי את הבקשה, נציג יחזור בהקדם. ${GOODBYE}`;
// the company pays (send_company_form, Eden 30.11): the form went on WhatsApp, a rep completes the registration.
// No phone number of anyone is given
// Eden's wording (10.12); the goodbye stays: the line hangs up after "להתראות"
export const SAY_COMPANY_FORM_SENT = `טופס הרישום לחברות נשלח בוואטסאפ, בבקשה למלא אותו ולשלוח למייל שרשום בטופס כולל חותמת חברה. ${GOODBYE}`;
export const SAY_COMPANY_FORM_FAILED = `השליחה של הטופס לא הצליחה, נציג יחזור בהקדם עם טופס הרישום לחברות. ${GOODBYE}`;

export const SAY_END_CALL: Record<Exclude<EndCallReason, "voicemail">, string> = {
  // one short sentence each: a reaction before it plus a long goodbye sounded like a machine (R2)
  completed: `תודה, ${GOODBYE}`,
  not_interested: `בסדר גמור, ${GOODBYE}`,
  do_not_call: `בסדר, המספר הוסר מהרשימה. ${GOODBYE}`,
  already_registered: `מעולה, ${GOODBYE}`,
  wrong_number: `סליחה על ההפרעה, ${GOODBYE}`,
};

// Hours as said on the phone ("בשלוש", not "ב-15:00": the bot read "15:00" as "חמש עשרה").
const HOURS_HE = ["שתים עשרה", "אחת", "שתיים", "שלוש", "ארבע", "חמש", "שש", "שבע", "שמונה", "תשע", "עשר", "אחת עשרה"];
const UNITS_HE = ["", "אחת", "שתיים", "שלוש", "ארבע", "חמש", "שש", "שבע", "שמונה", "תשע"];
const TEENS_HE = ["עשרה", "אחת עשרה", "שתים עשרה", "שלוש עשרה", "ארבע עשרה", "רבע", "שש עשרה", "שבע עשרה", "שמונה עשרה", "תשע עשרה"];
const TENS_HE = ["", "", "עשרים", "שלושים", "ארבעים", "חמישים"];

/** 1..59 minutes after the hour, as said: "עשרה", "רבע", "עשרים ושלוש", "חצי" */
function minutesHe(m: number): string {
  if (m === 30) return "חצי";
  if (m < 10) return UNITS_HE[m]!;
  if (m < 20) return TEENS_HE[m - 10]!;
  const u = m % 10;
  return u ? `${TENS_HE[Math.floor(m / 10)]} ו${UNITS_HE[u]}` : TENS_HE[m / 10]!;
}

const partOfDayHe = (h: number) => (h < 12 ? "בבוקר" : h < 16 ? "בצהריים" : h < 19 ? "אחר הצהריים" : "בערב");

/** 15:10 -> "שלוש ועשרה בצהריים", 9:45 -> "רבע לעשר בבוקר", 10:00 -> "עשר בבוקר" (without the "ב") */
export function timeHe(hour: number, minute: number): string {
  if (minute === 45 || minute === 50 || minute === 55) {
    const next = (hour + 1) % 24;
    const before = minute === 45 ? "רבע" : minute === 50 ? "עשרה" : "חמש";
    return `${before} ל${HOURS_HE[next % 12]} ${partOfDayHe(next)}`;
  }
  const h = HOURS_HE[hour % 12]!;
  return minute ? `${h} ו${minutesHe(minute)} ${partOfDayHe(hour)}` : `${h} ${partOfDayHe(hour)}`;
}

const DAY_NAME_HE: Record<string, string> = { sun: "ראשון", mon: "שני", tue: "שלישי", wed: "רביעי", thu: "חמישי", fri: "שישי", sat: "שבת" };

/** "הנציגים עובדים בימים ראשון עד חמישי, מתשע בבוקר עד חמש אחר הצהריים" - from settings, in words (the voice). */
export function repHoursHe(bh: { days: readonly string[]; open: string; close: string }): string {
  const d = bh.days.map((x) => DAY_NAME_HE[x] ?? x);
  const days = d.length > 2 ? `${d[0]} עד ${d[d.length - 1]}` : d.join(" ו");
  const t = (hhmm: string) => {
    const [h, m] = hhmm.split(":").map(Number);
    return timeHe(h!, m!);
  };
  return `הנציגים עובדים בימים ${days}, מ${t(bh.open)} עד ${t(bh.close)}`;
}

/** "היום" / "מחר" / "ביום ראשון, 20 בדצמבר" — a day without an hour, as said on the phone. */
export function dayHe(t: Date, now: Date, tz: string): string {
  const p = toLocalParts(t, tz);
  const today = toLocalParts(now, tz);
  if (dateKey(p) === dateKey(today)) return "היום";
  if (dateKey(p) === dateKey(addDays(today, 1))) return "מחר";
  return `ב${new Intl.DateTimeFormat("he-IL", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(t)}`;
}

/** "היום בשלוש ועשרה בצהריים" / "מחר בעשר בבוקר" / "ביום שלישי, 24 בנובמבר, בעשר בבוקר" — as said on the phone. */
export function whenHe(t: Date, now: Date, tz: string): string {
  const p = toLocalParts(t, tz);
  const time = `ב${timeHe(p.hour, p.minute)}`;
  const today = toLocalParts(now, tz);
  if (dateKey(p) === dateKey(today)) return `היום ${time}`;
  if (dateKey(p) === dateKey(addDays(today, 1))) return `מחר ${time}`;
  const day = new Intl.DateTimeFormat("he-IL", { timeZone: tz, weekday: "long", day: "numeric", month: "long" }).format(t);
  return `ב${day}, ${time}`;
}

/**
 * After the study-day list went on WhatsApp (send_catalog): both options at once, before the bot waits in silence
 * (Guy, 30.11) - look now and say which day while the bot waits on the line, or a callback in two days. Not a goodbye:
 * the call goes on. No "לך"/"אליך": the same words for a man and a woman.
 */
/** The list went out and the notes say what the customer wants (send_catalog from_notes): the offer from them follows. */
export const SAY_CATALOG_SENT_SHORT = "הרשימה של כל ימי העיון נשלחה עכשיו בוואטסאפ.";
export const sayCatalogSent = (whenHe: string) =>
  `הרשימה של כל ימי העיון נשלחה עכשיו בוואטסאפ. אפשר לומר לי איזה יום עיון מתאים? אני ממתינה על הקו ` +
  `ואם צריך זמן לחשוב, אחזור ${whenHe}. מה מעדיפים?`;

export const sayCallback = (t: Date, now: Date, tz: string) => `בסדר גמור, נדבר ${whenHe(t, now, tz)}. ${GOODBYE}`;
// "כמו שסיכמנו": the time is the one the caller gave or agreed to (Guy, 16.12: "העברתי את הבקשה" sounded cold)
export const sayHandedToRepAt = (t: Date, now: Date, tz: string) =>
  `מעולה, נציג יחזור ${whenHe(t, now, tz)}, כמו שסיכמנו. ${GOODBYE}`;
