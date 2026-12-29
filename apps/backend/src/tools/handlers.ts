import {
  businessDaysLater,
  ceilToMinutes,
  closedReason,
  firstFreeSlot,
  type ClosedReason,
  formatHebrew,
  formatLocalIso,
  fromLocal,
  nextBusinessDayStart,
  nextOpenSlot,
  parseRequestedTime,
  repCallbackTime,
  type RepRules,
  resolveCallback,
  type Settings,
  type ToolInputSchemas,
  type ToolName,
  toLocalParts,
} from "@mishlav/shared";
import type { z } from "zod";
import { datesHe, FORMAT_HE, type KnowledgeBase, type StudyDay, timeRangeHe } from "../knowledge";
import { docTemplateValues, type LinkTemplateValues, linkTemplateValues, type WhatsAppDoc, type WhatsAppSender } from "../whatsapp";
import {
  SAY_COMPANY_FORM_FAILED,
  SAY_END_CALL,
  SAY_LINK_FAILED,
  SAY_LINK_UNSUBSCRIBED,
  SAY_LINK_SENT_UNANSWERED,
  SAY_LINKS_PARTLY_SENT,
  SAY_LINKS_SENT,
  sayCallback,
  sayCatalogSent,
  SAY_CATALOG_SENT_SHORT,
  sayHandedToRepAt,
  dayHe,
  repHoursHe,
  whenHe,
} from "./closings";
import { activeSentences } from "../sentences";


export interface ToolContext {
  knowledge: KnowledgeBase;
  settings: Settings;
  now: () => Date;
  /** the purchase link - only by WhatsApp (Texter; no keys: log only). Never by SMS (Mishlav). */
  whatsapp: WhatsAppSender;
  /** the customer's first name on this call (the WhatsApp template's {{1}}), from the line - never from the bot */
  recipientName?: string | null;
  /**
   * What already went out on WhatsApp on this call (the route keeps one set per call): the study days whose link
   * was sent, and CATALOG_SENT / COMPANY_FORM_SENT
   */
  sentDays?: Set<string>;
  /** the WhatsApp failed: ONE rep task opens for the call, so a person sends the links (the days, joined by " · ") */
  onLinkFailed?: (error: string, daysHe: string) => void;
  /** the study-day list, sent in the background (sendDocLater), failed: the bot is told on the line */
  onDocFailed?: (error: string) => void;
  /**
   * What the customer said before a callback time, transcribed by ElevenLabs on the line (never by the bot): the
   * time the bot heard is checked against it (checkTime). None: booked as the bot heard it.
   */
  exactWords?: string | null;
  /**
   * Who is on this call (+972...), resolved by the server from x-call-id - never from the bot: a contact's call ->
   * its phone in Supabase; a scenario call on the line -> the number dialed. null: unknown.
   */
  recipient?: string | null;
  /**
   * The rep-callback rules (the admins' settings) and the open rep tasks' times, from Supabase (13.12): a rep calls
   * back from the next business day, never two customers on the same minutes. None / null: the time as asked.
   */
  repRules?: () => Promise<RepRules | null>;
  /**
   * The times of the bot's own callbacks already booked (Supabase, 14.12): one line, one call at a time - a time
   * already booked moves to the next free slot (settings callback.slot_minutes). None / null: the time as asked.
   */
  botCallbacks?: () => Promise<Date[] | null>;
}

export type ToolResponse = { ok: true; [k: string]: unknown } | { ok: false; error: string; message_he: string; [k: string]: unknown };

/** When the link can't go out, the customer still gets it: from a rep (request_human). */
const LINK_BY_REP = "להציע ללקוח שנציג יחזור אליו עם הקישור.";

/** Keys in sentDays for the fixed documents (a study day's id never starts with "#"). */
export const CATALOG_SENT = "#catalog";
/** In a call's sentDays: a rep was asked for (request_human done) - the list after it says only that it was sent. */
export const REP_REQUESTED = "#rep";
export const COMPANY_FORM_SENT = "#company_form";
/** The customer asked for the link without saying who pays, and was asked once (send_purchase_link, not_answered). */
export const ASKED_WHO_PAYS = "#asked_who_pays";

/** How long the line lets the customer look at the study-day list in silence (apps/phone/src/call-agent.js). */
export const CATALOG_WAIT_S = 90;
/** "I'll call you back in two days": an undecided customer after the list (Eden, 30.11). */
export const CATALOG_CALLBACK_BUSINESS_DAYS = 2;

/**
 * A fixed document on WhatsApp (the study-day list, the company form): "sent", or why not - not set up yet (no
 * template or link in settings, or no Texter keys), no phone, or Texter failed. Never says "sent" when nothing went.
 */
async function sendDoc(doc: WhatsAppDoc, ctx: ToolContext): Promise<{ sent: true } | { sent: false; error: string }> {
  const { whatsapp, recipient, recipientName } = ctx;
  const values = docTemplateValues(doc, recipientName);
  if (!values) return { sent: false, error: "not_configured" };
  if (!recipient) {
    if (whatsapp.live) return { sent: false, error: "no_phone" };
    return { sent: true }; // a text run / browser test (no number, log only)
  }
  const r = await whatsapp
    .sendLink(recipient, values)
    .catch((err: Error) => ({ ok: false as const, provider: whatsapp.provider, error: err.message }));
  if (!r.ok) return { sent: false, error: r.error };
  if (!r.sent) return { sent: false, error: "whatsapp_not_configured" }; // log only: a real customer got nothing
  return { sent: true };
}

/**
 * The same, without waiting for Texter (~1 s, 4.9 s at worst): 15.12 20:06, the caller spoke while it sent, Gemini
 * dropped the call and the list sentence came 25 s after the "כן". Answers "sent" now; a failure later undoes it
 * and tells the bot (onDocFailed). Only a real send - a missing template still answers at once.
 */
/**
 * How long the list's tool waits for Texter's answer before it says "sent": a refusal comes in 0.1-0.5 s. The bot said
 * "the list was sent" and seconds later "it didn't arrive" to customers who had unsubscribed (27.12, 4 of 4 that morning).
 */
export const DOC_ANSWER_WAIT_MS = 1500;

/** Texter's refusal for a customer who once answered "הסר" to Mishlav's WhatsApp messages: nothing can be sent. */
export const isUnsubscribed = (error: string) => /unsubscribed/i.test(error);

async function sendDocLater(doc: WhatsAppDoc, ctx: ToolContext, undo: () => void): Promise<{ sent: true } | { sent: false; error: string }> {
  if (!ctx.recipient || !ctx.whatsapp.live) return { sent: false, error: "not_live" };
  if (!docTemplateValues(doc, ctx.recipientName)) return { sent: false, error: "not_configured" };
  const sending = sendDoc(doc, ctx);
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), DOC_ANSWER_WAIT_MS)));
  const quick = await Promise.race([sending, slow]).finally(() => clearTimeout(timer));
  if (quick) return quick; // Texter answered in time (sent, or refused: the bot is told now, not after it said "sent")
  void sending.then((r) => {
    if (r.sent) return;
    undo();
    ctx.onDocFailed?.(r.error);
  });
  return { sent: true };
}

type Input<T extends ToolName> = z.infer<ToolInputSchemas[T]>;

const unknownDay = (kb: KnowledgeBase): ToolResponse => ({
  ok: false,
  error: "unknown_day_id",
  available_day_ids: [...kb.days.keys()],
  message_he: "יום העיון הזה לא קיים. לא להמציא פרטים – לבחור יום מהקטלוג, או להציע שנציג יחזור.",
});

const publicDay = (d: StudyDay) => ({
  id: d.id,
  title: d.title,
  topic: d.topic,
  date: d.date,
  end_date: d.end_date, // zoom: the second meeting of the same study day
  dates_he: datesHe(d),
  structure_he: structureHe(d),
  course_number: d.course_number,
  start: d.start,
  end: d.end,
  format: d.format,
  format_he: FORMAT_HE[d.format],
  location: d.location,
  price_ils: d.price_ils,
  vat_included: d.vat_included,
  open_for_registration: d.open_for_registration,
  lecturers: d.lecturers,
  academic_hours: d.academic_hours, // academic hours (not clock hours) toward the CPA chamber's yearly requirement
  description: d.description,
});

/**
 * A Zoom study day is ONE study day held on two dates (Mishlav: "יומיים" confused customers into thinking it is two
 * study days). Said on every answer that carries the day, so the bot describes it right.
 */
const structureHe = (d: StudyDay) =>
  d.end_date
    ? `יום עיון אחד שמחולק לשני ימים (${datesHe(d)}), ${timeRangeHe(d.start, d.end)} בשניהם. המחיר וההרשמה הם ליום העיון כולו.`
    : `יום עיון אחד (${datesHe(d)}), ${timeRangeHe(d.start, d.end)}.`;

/** The study day in the bot's note in Gold: what the reps register (course number), when, Zoom or in person. */
export const dayNoteHe = (d: StudyDay) =>
  [`${d.title} – ${datesHe(d)}`, d.format === "zoom" ? "בזום" : "פרונטלי", d.course_number && `מספר קורס ${d.course_number}`]
    .filter(Boolean)
    .join(" · ");

const brief = (d: StudyDay) => ({
  day_id: d.id,
  date: d.date,
  end_date: d.end_date,
  dates_he: datesHe(d),
  start: d.start,
  end: d.end,
  format_he: FORMAT_HE[d.format],
});

/** Facts for "is there another date?": same series (same content) AND same format, open, upcoming. */
export function otherDates(day: StudyDay, kb: KnowledgeBase, now: Date) {
  const today = now.toISOString().slice(0, 10);
  const upcoming = [...kb.days.values()]
    .filter((d) => d.id !== day.id && d.series === day.series && d.open_for_registration && d.date >= today)
    .sort((a, b) => a.date.localeCompare(b.date));
  const sameFormat = upcoming.filter((d) => d.format === day.format);
  const otherFormat = upcoming.filter((d) => d.format !== day.format);
  return {
    other_dates_same_format: sameFormat.map(brief),
    same_content_other_format: otherFormat.map(brief),
  };
}

/**
 * The tools. Pure answers, except send_purchase_link, which sends the WhatsApp. The contact's record is updated by
 * the route afterwards (SQL bot_tool_event, from the answer).
 */
export const toolHandlers: { [T in ToolName]: (input: Input<T>, ctx: ToolContext) => ToolResponse | Promise<ToolResponse> } = {
  get_day_info(input, { knowledge, now }) {
    const day = knowledge.days.get(input.day_id);
    if (!day) return unknownDay(knowledge);
    return { ok: true, day: publicDay(day), ...otherDates(day, knowledge, now()), general: knowledge.general };
  },

  async send_purchase_link(input, { knowledge, settings, whatsapp, recipient, recipientName, sentDays, onLinkFailed }) {
    // A customer registering for several study days (Guy, 1.12): one call, a link for each. A second call never came:
    // the first answer closes the conversation.
    const ids = [...new Set([input.day_id, ...(input.more_day_ids ?? [])])];
    const days: StudyDay[] = [];
    for (const id of ids) {
      const d = knowledge.days.get(id);
      if (!d) return unknownDay(knowledge);
      days.push(d);
    }
    // private or company first (Eden, 30.11): a link only for a customer who answered "private"
    if (input.registration === "company") {
      return {
        ok: false,
        error: "company_registration",
        message_he: "ההרשמה דרך החברה – לא שולחים קישור רכישה. לקרוא עכשיו ל-send_company_form עם ה-day_id, בלי לומר שום דבר לפני.",
      };
    }
    // "just send the link" without saying who pays (Guy, 9.12): the first time nothing goes - the bot goes on with the
    // customer, or explains once and asks who pays; asked again without an answer - a private link, the lead isn't lost.
    // Counted here, not left to the model: it asked again and again, then sent a "private" nobody said (9.12, 21:35)
    const unanswered = input.registration === "not_answered";
    if (unanswered && !sentDays?.has(ASKED_WHO_PAYS)) {
      sentDays?.add(ASKED_WHO_PAYS);
      return {
        ok: false,
        error: "who_pays_not_answered",
        message_he:
          "עוד לא נשלח כלום: הלקוח לא אמר מי משלם. אם הוא עוד מתלבט על הימים (שואל על יום נוסף, על ההטבה) – להמשיך איתו בזה, בלי לשאול על ההרשמה, " +
          "ולוודא שסגר אילו ימים. כשהימים סגורים – להסביר פעם אחת ולשאול, בלשון של הלקוח: " +
          '"זה כדי לשלוח את הדבר הנכון: אם אתה משלם בעצמך יש קישור לתשלום, ואם החברה משלמת – טופס אחר. מי משלם, אתה או החברה?" ' +
          "משלם בעצמו – registration: private. החברה – send_company_form. שוב מבקש קישור בלי לענות – לקרוא שוב עם not_answered, ולא לשאול שוב.",
      };
    }
    if (input.registration !== "private" && !unanswered) {
      return {
        ok: false,
        error: "ask_private_or_company",
        message_he:
          'עוד לא נשלח כלום. קודם לשאול את הלקוח שאלה אחת: "ההרשמה היא באופן פרטי או דרך החברה?" ולחכות לתשובה שלו. ' +
          "פרטי – לקרוא שוב עם registration: private. דרך החברה – send_company_form.",
      };
    }
    // every day is checked before any link goes: not a half-sent list
    const values: LinkTemplateValues[] = [];
    for (const day of days) {
      if (!day.open_for_registration) {
        return {
          ok: false,
          error: "registration_closed",
          message_he: `ההרשמה ליום ${dayNoteHe(day)} סגורה. להציע יום אחר מהקטלוג או נציג.`,
        };
      }
      if (!day.purchase_url) {
        return { ok: false, error: "no_purchase_url", message_he: `אין עדיין קישור רכישה ליום ${dayNoteHe(day)}. ${LINK_BY_REP}` };
      }
      const v = linkTemplateValues(day, recipientName, settings.whatsapp.url_prefix);
      if (!v) {
        return { ok: false, error: "link_not_in_template", message_he: `הקישור של היום ${dayNoteHe(day)} לא מתאים לתבנית הוואטסאפ. ${LINK_BY_REP}` };
      }
      values.push(v);
    }
    // Only by WhatsApp. A text run / browser test (no number) goes through with the log-only sender.
    if (!recipient && whatsapp.live) {
      return { ok: false, error: "no_phone", message_he: `אין מספר טלפון לשליחת ההודעה. ${LINK_BY_REP}` };
    }
    // A real customer never hears "sent" when nothing can go (no Texter keys: the log-only sender sends nothing)
    if (recipient && !whatsapp.live) {
      for (const v of values) await whatsapp.sendLink(recipient, v); // written to the log: what would have gone
      return { ok: false, error: "whatsapp_not_configured", message_he: `אי אפשר לשלוח את הקישור כרגע. ${LINK_BY_REP}` };
    }
    const dayHe = days.map(dayNoteHe).join(" + "); // for the note on the lead (Gold): dates, Zoom or in person
    // Asked again on the same call (after a cut-in, a "הלו"): not sent twice, and the bot is told not to ask again
    const todo = days.map((day, i) => ({ day, v: values[i]! })).filter(({ day }) => !sentDays?.has(day.id));
    if (!todo.length) {
      return {
        ok: true,
        status: "already_sent",
        day_id: days[0]!.id,
        day_he: dayHe,
        ...closing(days.length > 1 ? SAY_LINKS_SENT : activeSentences.closing("link_sent")),
        message_he: `הקישור ליום הזה כבר נשלח בשיחה הזו - לא לשלוח שוב ולא לשאול שוב אם לשלוח. ${CLOSE_NEXT}`,
      };
    }
    for (const { day } of todo) sentDays?.add(day.id);
    const sentHe = todo.map(({ day }) => dayNoteHe(day)).join(" + ");
    const sentIds = todo.map(({ day }) => day.id);
    if (!recipient) {
      // a text run / browser test (no number, log only): nothing to wait for
      return {
        ok: true,
        status: "sent",
        day_id: days[0]!.id,
        day_ids: sentIds,
        day_he: sentHe,
        whatsapp: { sent: false, provider: whatsapp.provider },
        ...closing(unanswered ? SAY_LINK_SENT_UNANSWERED : todo.length > 1 ? SAY_LINKS_SENT : activeSentences.closing("link_sent")),
      };
    }
    // While Texter works (~3 s per link) the phone line plays "אני שולחת עכשיו את הקישור… רק רגע" itself
    // (fixed-lines.js), once for the call: the tool waits for the real result and answers once - "נשלח" or "תקלה,
    // נציג יחזור". An early "sending" answer (v1.22-v1.29) made Gemini fill the wait with a made-up sentence (26.11,
    // 18:07); asking the model to say the sentence itself made it say it twice and not call the tool (26.11, 16:34).
    const sent: string[] = [];
    const failed: { day: StudyDay; error: string }[] = [];
    let provider = whatsapp.provider;
    for (const { day, v } of todo) {
      const r = await whatsapp.sendLink(recipient, v).catch((err: Error) => ({ ok: false as const, provider: whatsapp.provider, error: err.message }));
      provider = r.provider;
      if (r.ok) sent.push(day.id);
      else {
        failed.push({ day, error: r.error });
      }
    }
    // ONE rep task for the call with every day that failed (28.12: a link per day failed -> two identical tasks)
    if (failed.length) onLinkFailed?.(failed[0]!.error, failed.map((f) => dayNoteHe(f.day)).join(" · "));
    if (!sent.length) {
      return {
        ok: false,
        error: "whatsapp_failed",
        day_he: sentHe,
        say_he: failed.some((f) => isUnsubscribed(f.error)) ? SAY_LINK_UNSUBSCRIBED : SAY_LINK_FAILED,
        message_he: failed.some((f) => isUnsubscribed(f.error))
          ? `הלקוח ביקש בעבר להסיר אותו מהודעות הוואטסאפ של מישלב, אז אי אפשר לשלוח לו את הקישור בוואטסאפ. נפתחה משימה לנציג שיחזור אליו עם הקישור. ${CLOSE_NEXT}`
          : `ההודעה לא נשלחה בגלל תקלה, ונפתחה משימה לנציג. ${CLOSE_NEXT}`,
      };
    }
    if (failed.length) {
      return {
        ok: true,
        status: "partly_sent",
        day_id: sent[0],
        day_ids: sent,
        day_he: todo.filter(({ day }) => sent.includes(day.id)).map(({ day }) => dayNoteHe(day)).join(" + "),
        whatsapp: { sent: true, provider },
        ...closing(SAY_LINKS_PARTLY_SENT),
      };
    }
    return {
      ok: true,
      status: "sent",
      day_id: sent[0],
      day_ids: sent,
      day_he: sentHe,
      whatsapp: { sent: true, provider },
      ...closing(unanswered ? SAY_LINK_SENT_UNANSWERED : sent.length > 1 ? SAY_LINKS_SENT : activeSentences.closing("link_sent")),
    };
  },

  // A customer with no study day in mind: the whole list on WhatsApp instead of reading it out (Eden, 30.11). The
  // line then lets them look in silence (wait_s); an undecided customer gets a callback in two business days.
  async send_catalog(input, ctx) {
    const { settings, now, sentDays } = ctx;
    const zone = tz(ctx);
    const at = businessDaysLater(now(), CATALOG_CALLBACK_BUSINESS_DAYS, settings.business_hours);
    const callback = { requested_time: formatLocalIso(at, zone), when_he: whenHe(at, now(), zone) };
    // Both options said at once, before any silence (Guy, 30.11): look now and say which day - the bot waits on the
    // line - or a callback in two days to decide. Then the customer chooses.
    // the notes say what the customer wants (from_notes): the list first, then the offer from them (Guy, 11.12)
    const fromNotes = input.from_notes === true;
    // the customer asked for a rep (now, or earlier in the call): only "the list was sent" - "I'm waiting on the line,
    // or I call back on Thursday" and "a rep will call" in one breath (29.12, 11:01) told them two things at once
    const repAsked = input.rep_requested === true || !!sentDays?.has(REP_REQUESTED);
    const say_he = fromNotes || repAsked ? SAY_CATALOG_SENT_SHORT : sayCatalogSent(callback.when_he);
    const next =
      "אחרי המשפט – לחכות לתשובה, גם אם יש שקט (הלקוח מסתכל ברשימה). אמר איזה יום – להמשיך משם. " +
      "רוצה זמן לחשוב / לא יודע / אין תשובה ברורה – `schedule_callback` עם requested_time של callback_if_undecided. " +
      "ביקש מועד אחר – לפי המועד שביקש.";
    if (sentDays?.has(CATALOG_SENT)) {
      return { ok: true, status: "already_sent", callback_if_undecided: callback, message_he: `הרשימה כבר נשלחה בשיחה הזו – לא לשלוח שוב ולא לחזור על המשפט. ${next}` };
    }
    const later = await sendDocLater(settings.whatsapp.catalog, ctx, () => sentDays?.delete(CATALOG_SENT));
    const r = later.sent || later.error !== "not_live" ? later : await sendDoc(settings.whatsapp.catalog, ctx);
    if (!r.sent && isUnsubscribed(r.error)) {
      return {
        ok: false,
        error: "unsubscribed",
        message_he:
          "הלקוח ביקש בעבר להסיר אותו מהודעות הוואטסאפ של מישלב – אי אפשר לשלוח לו שום הודעה בוואטסאפ (לא רשימה ולא קישור), ולא להציע שוב. " +
          "לא לומר שנשלחה. לומר במשפט אחד שאי אפשר לשלוח לו את הרשימה בוואטסאפ, ולהמשיך בעל פה: לשאול \"מה נוח יותר – זום או יום במלון?\" ולהציע את המועד הקרוב. " +
          "לפרטים נוספים או להרשמה – נציג יחזור אליו (`schedule_callback`).",
      };
    }
    if (!r.sent) {
      return {
        ok: false,
        error: r.error,
        message_he: fromNotes
          ? "אי אפשר לשלוח את הרשימה כרגע. לא לומר שנשלחה. להמשיך להצעה לפי ההערות: \"ראיתי שיש…\" (מה שקיים, לא פועל אל הלקוח כמו \"ביקשת\") והצעת יום אחת שמתאימה להן, ולשאול אם מתאים."
          : "אי אפשר לשלוח את הרשימה כרגע. לא לומר שנשלחה. להמשיך כרגיל: לשאול \"מה נוח יותר – זום או יום במלון?\" ולהציע את המועד הקרוב.",
      };
    }
    sentDays?.add(CATALOG_SENT);
    if (repAsked) {
      return {
        ok: true,
        status: "sent",
        say_he,
        message_he:
          "לומר ללקוח את המשפט שב-say_he, מילה במילה, ובלי \"ממתינה\" ובלי להציע לחזור. הלקוח ביקש נציג: אם עוד לא נרשם – " +
          "לשאול מתי נוח שנציג יחזור, ואחרי התשובה `request_human` עם המועד שאמר (או asap אם לא משנה לו / דחוף). אם כבר נרשם – להיפרד.",
      };
    }
    return {
      ok: true,
      status: "sent",
      wait_s: CATALOG_WAIT_S,
      callback_if_undecided: callback,
      say_he,
      message_he: fromNotes
        ? `לומר ללקוח את המשפט שב-say_he, מילה במילה, ומיד אחריו, באותו תור – לפי ההערות: "ראיתי שיש…" (מה שכתוב בהן, במילים שלך – מה שקיים, לא פועל אל הלקוח כמו "ביקשת" או "התעניינת") ` +
          `והצעת יום אחת שמתאימה להן, בפורמט של הצעת יום, ולשאול אם מתאים. ${next}`
        : `לומר ללקוח את המשפט שב-say_he, מילה במילה, בלי להוסיף ובלי לשנות. ${next}`,
    };
  },

  // The company pays (Eden, 30.11): the registration form for companies on WhatsApp, and a rep completes it. The
  // route records it as a rep task (request_human, company_purchase) whether the form went out or not.
  async send_company_form(input, ctx) {
    // every day the customer chose goes into the rep's note (an unknown id is just left out)
    const chosen = [input.day_id, ...(input.more_day_ids ?? [])].flatMap((id) => (id ? [ctx.knowledge.days.get(id)].filter((d) => !!d) : []));
    const dayNote = chosen.length ? { day_he: [...new Set(chosen.map((d) => dayNoteHe(d!)))].join(" + ") } : {};
    if (ctx.sentDays?.has(COMPANY_FORM_SENT)) {
      return { ok: true, status: "already_sent", form_sent: true, ...dayNote, ...closing(activeSentences.closing("company_form")) };
    }
    const r = await sendDoc(ctx.settings.whatsapp.company_form, ctx);
    if (r.sent) ctx.sentDays?.add(COMPANY_FORM_SENT);
    return {
      ok: true,
      status: "handed_to_rep",
      form_sent: r.sent,
      ...(r.sent ? {} : { form_error: r.error }),
      ...dayNote,
      ...closing(r.sent ? activeSentences.closing("company_form") : SAY_COMPANY_FORM_FAILED),
    };
  },

  // One line, one call at a time (Guy, 14.12): ten customers asking for 12:00 get 12:00, 12:05, 12:10... - a few
  // minutes later is just booked (the sentence says the real time); more is offered to the customer first.
  async schedule_callback(input, ctx) {
    const r = resolveRequested(input, ctx);
    if (r.kind === "response") return r.response;
    const taken = (await ctx.botCallbacks?.().catch(() => null)) ?? null;
    const bh = ctx.settings.business_hours;
    const at = taken ? firstFreeSlot(r.scheduled, bh, ctx.settings.callback.slot_minutes, 1, taken) : r.scheduled;
    const fields = { requested_time: r.requestedIso, ...scheduledFields(at, ctx) };
    // outside business hours etc.: the alternative is already a free time, so it isn't moved again when agreed
    if (r.kind === "alternative") return alternative(r.why, r.reason, fields, at, ctx, false);
    if (at.getTime() > r.scheduled.getTime()) return alternative(CALLBACK_TAKEN_WHY, "taken", fields, at, ctx, false);
    const check = checkTime(at, ctx, false);
    if (check) return check;
    return { ok: true, status: "accepted", ...fields, ...closing(saidBack(at, ctx) ? activeSentences.closing("booked") : sayCallback(at, ctx.now(), tz(ctx))), confirm_he: confirmHe(at, ctx, false) };
  },

  // The rep calls back the number on file, at the time the customer chose (none = as soon as possible).
  // Nothing else to ask (the bot once invented a "which department?" question). Part 4: a note on the lead.
  async request_human(input, ctx) {
    // every study day the customer chose goes into the rep's note (bot_tool_event); an unknown id is just left out
    // (a private customer who wants a rep to take the payment, Eden 15.12: the rep sees which days)
    const chosen = [input.day_id, ...(input.more_day_ids ?? [])].flatMap((id) => (id ? [ctx.knowledge.days.get(id)].filter((d) => !!d) : []));
    const dayNote = chosen.length ? { day_he: [...new Set(chosen.map((d) => dayNoteHe(d!)))].join(" + ") } : {};
    if (input.reason === "other") {
      // an open question: the rep answers it later, the call itself goes on (flow step 4)
      return {
        ok: true,
        status: "handed_to_rep",
        ...dayNote,
        message_he: "נרשם שנציג יחזור ללקוח עם תשובה לשאלה הזו. לומר את זה ללקוח במשפט אחד (\"נציג יחזור עם תשובה.\") ולהמשיך בשיחה – השאלה לא סוגרת את השיחה.",
      };
    }
    const rules = await ctx.repRules?.().catch(() => null) ?? null;
    if (input.reason === "course_interest") return courseInterest(input, ctx, rules, dayNote);
    if (input.asap) {
      // the first free time (from the next business day when that rule is on); the sentence stays "בהקדם"
      const at = rules ? repCallbackTime(asapBase(ctx, rules), ctx.now(), ctx.settings.business_hours, rules) : null;
      return { ok: true, status: "handed_to_rep", ...dayNote, ...(at ? scheduledFields(at, ctx) : {}), ...closing(activeSentences.closing("handed_to_rep")) };
    }
    if (input.day_only !== undefined) {
      // a day without an hour ("ביום ראשון"): the caller says the hour - not one Gemini makes up (16.12: 09:00)
      const [y, m, d] = input.day_only.split("-").map(Number);
      const day = fromLocal(y!, m!, d!, 12, 0, tz(ctx));
      const today = rules?.nextDayOnly && day.getTime() < nextBusinessDayStart(ctx.now(), ctx.settings.business_hours).getTime();
      if (today && !ctx.sentDays?.has(ASKED_TODAY)) {
        ctx.sentDays?.add(ASKED_TODAY);
        return askAnotherDay();
      }
      // a day the reps don't work (Friday): the caller hears their days and hours and picks again (Guy, 16.12)
      if (closedReason(day, ctx.settings.business_hours) && !ctx.sentDays?.has(ASKED_HOURS)) {
        ctx.sentDays?.add(ASKED_HOURS);
        return askWithinHours(ctx);
      }
      return {
        ok: true,
        status: "ask_hour",
        say_he: `באיזו שעה נוח שנציג יחזור ${dayHe(day, ctx.now(), tz(ctx))}?`,
        message_he:
          "עוד לא נרשם. לומר ללקוח את המשפט שב-say_he, מילה במילה, ולחכות לתשובה. " +
          "אחרי שענה – לקרוא שוב עם requested_time (היום הזה והשעה שאמר), או עם asap אם לא משנה לו.",
      };
    }
    if (input.requested_time === undefined && input.in_minutes === undefined) {
      // no time yet: on a real call the bot asked "when?" and handed off in the same breath, then hung up
      return {
        ok: true,
        status: "waiting_for_time",
        message_he:
          "עוד לא נרשם. קודם לשאול את הלקוח מתי נוח שהנציג יחזור ולחכות לתשובה שלו. אם כבר שאלת – לא לומר כלום עכשיו, רק לחכות. " +
          "אחרי שענה – לקרוא שוב עם המועד, או עם asap אם אמר שלא משנה לו.",
      };
    }
    const r = resolveRequested(input, ctx);
    if (r.kind === "response") return r.response;
    const fields = (at: Date) => ({ requested_time: r.requestedIso, ...scheduledFields(at, ctx) });
    if (!rules) {
      if (r.kind === "alternative") return alternative(r.why, r.reason, fields(r.scheduled), r.scheduled, ctx);
      const check = checkTime(r.scheduled, ctx);
      if (check) return check;
      return { ok: true, status: "handed_to_rep", ...dayNote, ...fields(r.scheduled), ...closing(saidBack(r.scheduled, ctx) ? activeSentences.closing("booked") : sayHandedToRepAt(r.scheduled, ctx.now(), tz(ctx))), confirm_he: confirmHe(r.scheduled, ctx) };
    }
    // today ("עוד 5 דקות", also after 17:00): the caller says which day - checked before the hours, so it isn't
    // moved to tomorrow at 9:00 on its own (16.12 17:43)
    const requested = parseRequestedTime(r.requestedIso, tz(ctx));
    if (rules.nextDayOnly && requested && sameLocalDay(requested, ctx.now(), tz(ctx)) && !ctx.sentDays?.has(ASKED_TODAY)) {
      ctx.sentDays?.add(ASKED_TODAY);
      return askAnotherDay();
    }
    // a day or hour the reps don't work (Friday, 20:00): the caller hears the real days and hours and picks again -
    // the bot once said Friday was fine, then the line moved it to Sunday 9:00 with no reason (16.12)
    if (r.kind === "alternative" && (r.reason === "outside_business_hours" || r.reason === "non_working_day") && !ctx.sentDays?.has(ASKED_HOURS)) {
      ctx.sentDays?.add(ASKED_HOURS);
      return askWithinHours(ctx);
    }
    const at = repCallbackTime(r.scheduled, ctx.now(), ctx.settings.business_hours, rules);
    // outside business hours etc.: the alternative already keeps the rep rules, so the next call isn't moved again
    if (r.kind === "alternative") return alternative(r.why, r.reason, fields(at), at, ctx);
    const dayMoved = rules.nextDayOnly && r.scheduled.getTime() < nextBusinessDayStart(ctx.now(), ctx.settings.business_hours).getTime();
    const shift = at.getTime() - r.scheduled.getTime();
    // only the day moved (an hour said for today, the rep calls from the next business day): booked at that hour on
    // that day, said in the closing sentence. Asking "מחר ב-11:30, מתאים?" in its own words, the bot's voice said
    // "אחת ורבע", and the caller's "לא" went round (16.12 10:11) - and today isn't possible anyway.
    const clock = (t: Date) => {
      const p = toLocalParts(t, tz(ctx));
      return p.hour * 60 + p.minute;
    };
    // asked for today ("עוד כמה דקות"): first asked for another day (said once - not again in the closing, 16.12
    // 15:54); today again after that - that hour on the next business day
    if (dayMoved && !ctx.sentDays?.has(ASKED_TODAY)) {
      // today isn't possible: the caller says when tomorrow or another day suits them - the line doesn't pick the hour
      // ("עוד 10 דקות" became tomorrow at that hour, which may not suit them: Guy, 16.12)
      ctx.sentDays?.add(ASKED_TODAY);
      return askAnotherDay();
    }
    if (shift === 0 || (dayMoved && clock(at) === clock(r.scheduled))) {
      const check = checkTime(at, ctx);
      if (check) return check;
      return { ok: true, status: "handed_to_rep", ...dayNote, ...fields(at), ...closing(saidBack(at, ctx) ? activeSentences.closing("booked") : sayHandedToRepAt(at, ctx.now(), tz(ctx))), confirm_he: confirmHe(at, ctx) };
    }
    // the time is taken, even by a few minutes: the caller hears that and agrees to the new time first (Guy, 16.12)
    return alternative(REP_TAKEN_WHY, "taken", fields(at), at, ctx);
  },

  // The model often calls the tools first and speaks after their results (ElevenLabs always does), so
  // this answer is where the closing sentence gets said: the customer must never be dropped in silence.
  end_call(input) {
    if (input.reason === "voicemail") return { ok: true, status: "ending", message_he: "משיבון – לא לומר דבר." };
    return { ok: true, status: "ending", say_he: endCallSentence(input.reason ?? "completed"), message_he: END_CALL_SAY_GOODBYE };
  },
};

const tz = (ctx: ToolContext) => ctx.settings.business_hours.timezone;

const CALLBACK_TAKEN_WHY = "בשעה הזו כבר קבועות שיחות אחרות.";

const REP_TAKEN_WHY = "במועד הזה הנציגים כבר תפוסים.";
const REP_NEXT_DAY_SAY = "נציג חוזר רק מיום העסקים הבא";
/** Today isn't possible: the caller says when tomorrow or another day suits them (the line plays it: fixed-lines.js). */
const askAnotherDay = (): ToolResponse => ({
  ok: true,
  status: "ask_another_day",
  say_he: `${REP_NEXT_DAY_SAY}. מתי נוח שיחזור – מחר, או ביום אחר?`,
  message_he: "עוד לא נרשם. לומר ללקוח את המשפט שב-say_he, מילה במילה, ולחכות לתשובה. אחרי שענה – לקרוא שוב עם המועד שאמר, או עם asap אם לא משנה לו.",
});
const ASKED_TODAY = "#rep-asked-today";
const ASKED_HOURS = "#rep-asked-hours";
const askWithinHours = (ctx: ToolContext): ToolResponse => ({
  ok: true,
  status: "ask_within_hours",
  say_he: `${repHoursHe(ctx.settings.business_hours)}. מתי נוח שיחזרו?`,
  message_he: "עוד לא נרשם. לומר ללקוח את המשפט שב-say_he, מילה במילה, ולחכות לתשובה. אחרי שענה – לקרוא שוב עם המועד שאמר, או עם asap אם לא משנה לו.",
});
const sameLocalDay = (a: Date, b: Date, zone: string) => {
  const x = toLocalParts(a, zone);
  const y = toLocalParts(b, zone);
  return x.year === y.year && x.month === y.month && x.day === y.day;
};

/** "As soon as possible": the first business time after the minimum lead - the next business day's opening when
 * the rule says so (not the same hour tomorrow). */
function asapBase(ctx: ToolContext, rules: RepRules | null): Date {
  const bh = ctx.settings.business_hours;
  const soon = nextOpenSlot(ceilToMinutes(new Date(ctx.now().getTime() + ctx.settings.callback.min_lead_minutes * 60_000), 5), bh);
  if (!rules?.nextDayOnly) return soon;
  const first = nextBusinessDayStart(ctx.now(), bh);
  return soon.getTime() < first.getTime() ? first : soon;
}

const scheduledFields = (at: Date, ctx: ToolContext) => ({
  scheduled_time: formatLocalIso(at, tz(ctx)),
  scheduled_time_he: formatHebrew(at, tz(ctx)),
});

type Resolved =
  | { kind: "response"; response: ToolResponse }
  | { kind: "accepted"; scheduled: Date; requestedIso: string }
  | { kind: "alternative"; scheduled: Date; requestedIso: string; why: string; reason: string };

/**
 * The customer's callback time (schedule_callback, request_human): accepted, an alternative to propose (with the real
 * reason), or the whole tool answer (invalid, too far).
 */
function resolveRequested(input: { requested_time?: string; in_minutes?: number }, ctx: ToolContext): Resolved {
  const { settings, now } = ctx;
  const zone = tz(ctx);
  const asked =
    input.in_minutes !== undefined
      ? new Date(now().getTime() + input.in_minutes * 60_000) // our clock, not the model's
      : parseRequestedTime(input.requested_time ?? "", zone);
  const fixed = input.in_minutes === undefined && asked ? exactClock(asked, ctx) : null;
  const requested = fixed ?? asked;
  if (!requested) {
    return {
      kind: "response",
      response: { ok: false, error: "invalid_time", message_he: "המועד לא בפורמט תקין. לשלוח ISO, למשל 2026-11-17T10:00:00." },
    };
  }
  const r = resolveCallback(requested, now(), settings.business_hours, settings.callback);
  if (r.status === "error") {
    return {
      kind: "response",
      response: {
        ok: false,
        error: r.error,
        message_he: `אפשר לתאם שיחה חוזרת עד ${settings.callback.max_days_ahead} ימים קדימה. לבקש מועד קרוב יותר.`,
      },
    };
  }
  const requestedIso = fixed ? formatLocalIso(fixed, zone) : (input.requested_time ?? formatLocalIso(requested, zone));
  if (r.status === "accepted") return { kind: "accepted", scheduled: r.scheduled, requestedIso };
  // the real reason: "in 10 minutes" at 12:13 was once refused as "outside business hours"
  return { kind: "alternative", scheduled: r.scheduled, requestedIso, why: ALTERNATIVE_WHY[r.reason](hoursHe(settings.business_hours)), reason: r.reason };
}

/**
 * ElevenLabs heard one clear time in digits ("ב-12:30") and the bot sent another (2:30, 17.12 23:06): ElevenLabs'
 * time, on the bot's day. "2:30" is 14:30 or 02:30 - the one in business hours, else the one nearest the bot's hour.
 * null: no fix (no exact words, no time in them or more than one, the same time).
 */
function exactClock(asked: Date, ctx: ToolContext): Date | null {
  const exact = ctx.exactWords?.trim();
  if (!exact) return null;
  const clocks = [...new Set([...exact.matchAll(/(?:^|\D)(\d{1,2}):(\d{2})(?!\d)/g)].map((m) => `${Number(m[1])}:${m[2]}`))];
  if (clocks.length !== 1) return null;
  const [h, m] = clocks[0]!.split(":").map(Number) as [number, number];
  if (h > 23 || m > 59) return null;
  const zone = tz(ctx);
  const p = toLocalParts(asked, zone);
  const bh = ctx.settings.business_hours;
  const mins = (hhmm: string) => {
    const [a, b] = hhmm.split(":").map(Number);
    return a! * 60 + b!;
  };
  const open = (hour: number) => hour * 60 + m >= mins(bh.open) && hour * 60 + m < mins(bh.close);
  const hours = h >= 13 ? [h] : [h % 12, (h % 12) + 12];
  const hour = hours.find(open) ?? hours.reduce((a, b) => (Math.abs(b - p.hour) < Math.abs(a - p.hour) ? b : a));
  if (hour === p.hour && m === p.minute) return null;
  return fromLocal(p.year, p.month, p.day, hour, m, zone);
}

/**
 * Every callback time is said back before it is booked (Guy, 17.12): "רק לוודא – נציג יחזור ביום שני בשתים עשרה וחצי,
 * נכון?" - in the server's words, the time in words (its voice once said "אחת ורבע" for 11:30). The time is the
 * caller's exact words' (ElevenLabs, exactClock) when they have one. "כן": the same time again is booked (TIME_SAID);
 * another time: said back once too. A time the server proposed (alternative, "זה מתאים?") is booked when agreed.
 */
const TIME_SAID = "#time:";
const saidBack = (at: Date, ctx: ToolContext) => !!ctx.sentDays?.has(TIME_SAID + at.toISOString());
const confirmHe = (at: Date, ctx: ToolContext, rep = true) => `רק לוודא – ${rep ? "נציג יחזור" : "נדבר"} ${whenHe(at, ctx.now(), tz(ctx))}, נכון?`;
function checkTime(at: Date, ctx: ToolContext, rep = true): ToolResponse | null {
  if (!ctx.sentDays || ctx.sentDays.has(TIME_SAID + at.toISOString())) return null;
  ctx.sentDays.add(TIME_SAID + at.toISOString());
  return {
    ok: true,
    status: "confirm_time",
    requested_time: formatLocalIso(at, tz(ctx)), // the time said back (ElevenLabs' when it was clear): agreed - this one
    say_he: confirmHe(at, ctx, rep),
    message_he:
      "עוד לא נרשם. לומר ללקוח את המשפט שב-say_he, מילה במילה, בלי לכתוב את השעה בספרות, ולחכות לתשובה. " +
      "אם אישר – לקרוא שוב לאותו כלי עם requested_time שבתשובה הזו. אם אמר מועד אחר – לקרוא שוב עם המועד שאמר.",
  };
}

/** A time to propose to the customer instead of the one asked for. */
function alternative(why: string, reason: string, fields: Record<string, string>, at: Date, ctx: ToolContext, rep = true): ToolResponse {
  ctx.sentDays?.add(TIME_SAID + at.toISOString()); // the customer agreeing to it is the check (checkTime)
  return {
    ok: true,
    status: "alternative",
    reason,
    ...fields,
    // the time in words, said as is: in its own words the bot wrote "ב-11:30" and its voice said "אחת ורבע" (16.12 10:11)
    say_he:
      reason === "taken"
        ? `השעה הזאת תפוסה, אז אפשר להזיז: ${rep ? "נציג יחזור" : "נדבר"} ${whenHe(at, ctx.now(), tz(ctx))}. זה מתאים?`
        : `${rep ? "נציג יכול לחזור" : "אפשר לדבר"} ${whenHe(at, ctx.now(), tz(ctx))}, זה מתאים?`,
    message_he:
      `עוד לא נרשם. ${why} לומר ללקוח את המשפט שב-say_he, מילה במילה, בלי לשנות ובלי לכתוב את השעה בספרות. ` +
      "אם מסכים – לקרוא שוב עם המועד הזה. אם לא – לשאול \"מתי נוח?\".",
  };
}

/**
 * Another course (Guy, 13.12): a rep calls back about it, and the call goes on - the customer may still register for
 * a study day (the link or the company form). The time they gave is kept (by the rep rules, without asking again);
 * no time: the first free one. Never "when should the rep call?" in the middle of a registration.
 */
function courseInterest(
  input: { requested_time?: string; in_minutes?: number; customer_said?: string },
  ctx: ToolContext,
  rules: RepRules | null,
  dayNote: { day_he?: string },
): ToolResponse {
  const r = input.requested_time !== undefined || input.in_minutes !== undefined ? resolveRequested(input, ctx) : null;
  const asked = r && r.kind !== "response" ? r.scheduled : null;
  const base = asked ?? asapBase(ctx, rules);
  const at = rules ? repCallbackTime(base, ctx.now(), ctx.settings.business_hours, rules) : base;
  // a time the customer gave is checked against their exact words, as for any rep (checkTime)
  const check = asked ? checkTime(at, ctx) : null;
  if (check) return check;
  const when = asked ? ` ${whenHe(at, ctx.now(), tz(ctx))}` : "";
  return {
    ok: true,
    status: "handed_to_rep",
    ...dayNote,
    ...(asked || rules ? scheduledFields(at, ctx) : {}),
    message_he:
      `נרשם שנציג יחזור ללקוח${when} לגבי הקורס. אם עוד לא אמרת לו – לומר את זה במשפט אחד${when ? ", עם המועד" : ""}, ולהמשיך בשיחה: ` +
      "אם הוא רוצה להירשם ליום עיון – להמשיך ברישום (פרטי – קישור, דרך החברה – טופס). לא לשאול מתי נוח שהנציג יחזור – זה לא סוגר את השיחה.",
  };
}

/**
 * After an action that closes the call: the fixed closing sentence (say_he) and the next step. `closing: true`
 * tells the phone line to hang up after that sentence even if end_call never comes (it often didn't).
 * The words here are instructions only - nothing in them is meant to be said ("I'm ending the call" was).
 */
// No end_call after it: speech and a tool call in the same answer made Gemini Live say the sentence twice (Nov
// 2026, twice on real calls); the line hangs up by itself once the sentence played (`closing`).
export const CLOSE_NEXT =
  "לומר ללקוח רק את המשפט שב-say_he, מילה במילה, בלי להוסיף ובלי לשנות. לא לקרוא ל-end_call – הקו מנתק לבד אחרי המשפט. אם הלקוח מבקש עוד משהו – לענות לו.";

const closing = (say_he: string) => ({ closing: true, say_he, message_he: CLOSE_NEXT });

/** end_call answer (not voicemail): the line drops after the bot's next sentence. */
export const END_CALL_SAY_GOODBYE =
  "אם מאז הדברים האחרונים של הלקוח עוד לא נפרדת ממנו – לומר עכשיו את המשפט שב-say_he, מילה במילה, ולא שום דבר אחר. אם כבר נפרדת – לא לומר כלום.";

/** Why the requested callback time was moved (the bot repeats it to the customer). */
const ALTERNATIVE_WHY: Record<"in_past" | "too_soon" | ClosedReason, (hours: string) => string> = {
  in_past: () => "המועד שביקש כבר עבר.",
  too_soon: () => "המועד קרוב מדי.",
  outside_business_hours: (h) => `המועד מחוץ לשעות הפעילות (${h}).`,
  non_working_day: (h) => `באותו יום אין פעילות (שעות הפעילות: ${h}).`,
  holiday: () => "באותו יום חג ואין פעילות.",
};

const DAY_HE: Record<string, string> = { sun: "א׳", mon: "ב׳", tue: "ג׳", wed: "ד׳", thu: "ה׳", fri: "ו׳", sat: "שבת" };

/** "א׳–ה׳ 09:00–17:00" from settings, so the bot quotes the real hours instead of guessing them. */
export function hoursHe(bh: { days: readonly string[]; open: string; close: string }): string {
  const d = bh.days.map((x) => DAY_HE[x] ?? x);
  const days = d.length > 2 ? `${d[0]}–${d[d.length - 1]}` : d.join(", ");
  return `${days} ${bh.open}–${bh.close}`;
}

/** end_call's sentence: the dashboard's version for the editable ones (sentences.ts), else the original. */
function endCallSentence(reason: keyof typeof SAY_END_CALL): string {
  return reason === "completed" ? SAY_END_CALL.completed : activeSentences.closing(reason);
}
