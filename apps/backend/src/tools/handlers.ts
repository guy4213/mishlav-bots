import {
  businessDaysLater,
  type ClosedReason,
  formatHebrew,
  formatLocalIso,
  parseRequestedTime,
  resolveCallback,
  type Settings,
  type ToolInputSchemas,
  type ToolName,
} from "@mishlav/shared";
import type { z } from "zod";
import { datesHe, FORMAT_HE, type KnowledgeBase, MONTHS_HE, type StudyDay, timeRangeHe } from "../knowledge";
import { docTemplateValues, type LinkTemplateValues, linkTemplateValues, type WhatsAppDoc, type WhatsAppSender } from "../whatsapp";
import {
  SAY_COMPANY_FORM_FAILED,
  SAY_COMPANY_FORM_SENT,
  SAY_END_CALL,
  SAY_HANDED_TO_REP,
  SAY_LINK_FAILED,
  SAY_LINK_SENT,
  SAY_LINK_SENT_UNANSWERED,
  SAY_LINKS_PARTLY_SENT,
  SAY_LINKS_SENT,
  sayCallback,
  sayCatalogSent,
  SAY_CATALOG_SENT_SHORT,
  SAY_WHO_PAYS,
  sayHandedToRepAt,
  whenHe,
} from "./closings";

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
  /** the WhatsApp failed: a rep task opens, so a person sends the link */
  onLinkFailed?: (error: string, dayHe: string) => void;
  /**
   * Who is on this call (+972...), resolved by the server from x-call-id - never from the bot: a contact's call ->
   * its phone in Supabase; a scenario call on the line -> the number dialed. null: unknown.
   */
  recipient?: string | null;
}

export type ToolResponse = { ok: true; [k: string]: unknown } | { ok: false; error: string; message_he: string; [k: string]: unknown };

/** When the link can't go out, the customer still gets it: from a rep (request_human). */
const LINK_BY_REP = "להציע ללקוח שנציג יחזור אליו עם הקישור.";

/** Keys in sentDays for the fixed documents (a study day's id never starts with "#"). */
export const CATALOG_SENT = "#catalog";
export const COMPANY_FORM_SENT = "#company_form";
/** The customer asked for the link without saying who pays, and was asked once (send_purchase_link, not_answered). */
export const ASKED_WHO_PAYS = "#asked_who_pays";

/*
 * The call's stages (Guy, 11.12): which study days the customer confirmed (choose_day) and whether they want no more
 * (close_days). Kept here, not left to the model: on a real call it said "יום נוסף" before any day was chosen and
 * "ימים סגורים" on one day. A link or the company form goes only once the days are closed, and only to those days.
 */
const CHOSEN = "#chosen:";
const REGISTERED = "#registered:";
export const DAYS_CLOSED = "#days_closed";
const idsWith = (prefix: string, s?: Set<string>) => (s ? [...s].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)) : []);
/** The days the customer chose on this call, in order, and those of them they are already registered for. */
export const chosenDays = (s?: Set<string>) => ({ chosen: idsWith(CHOSEN, s), registered: idsWith(REGISTERED, s) });

/** A study day as said in Eden's sentences: "יום העיון בזום ביוני", "יום העיון הפרונטלי בנובמבר". */
export const dayLabelHe = (d: StudyDay) => `יום העיון ${d.format === "zoom" ? "בזום" : "הפרונטלי"} ב${MONTHS_HE[Number(d.date.slice(5, 7)) - 1]}`;
/** "א", "א, וב", "א, ב, וג" (Eden: "יום העיון בזום ביוני, ויום העיון הפרונטלי בנובמבר"). */
const andHe = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")}, ו${xs.at(-1)}`);
const labelsHe = (ids: string[], kb: KnowledgeBase) => andHe(ids.flatMap((id) => (kb.days.get(id) ? [dayLabelHe(kb.days.get(id)!)] : [])));

const AFTER_DAYS_CLOSED = "ואז לחכות לתשובה: משלם בעצמו – `send_purchase_link` עם registration: private; החברה משלמת – `send_company_form`.";

/** A link or the company form before the customer closed their days: nothing goes, and the bot is told where it is. */
function daysNotClosed(sentDays: Set<string> | undefined): ToolResponse | null {
  if (!sentDays) return null; // no call (a test without a call id): nothing is kept
  const { chosen } = chosenDays(sentDays);
  if (!chosen.length) {
    return {
      ok: false,
      error: "no_day_chosen",
      message_he: "עוד לא נשלח כלום: הלקוח עוד לא אישר יום עיון. להציע יום ולשאול אם מתאים; כשאישר – `choose_day`, בלי לומר כלום לפני.",
    };
  }
  if (!sentDays.has(DAYS_CLOSED)) {
    return {
      ok: false,
      error: "days_not_closed",
      message_he:
        "עוד לא נשלח כלום: הלקוח עוד לא ענה אם הוא רוצה יום עיון נוסף. לשאול אותו את זה בקצרה ולחכות: רוצה – להציע יום, וכשאישר – `choose_day`; " +
        "לא רוצה – `close_days`.",
    };
  }
  return null;
}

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

  // The customer confirmed a day: the answer has the sentence for that point (the line puts Eden's exact words for
  // the customer's gender in say_he). One day: "יום נוסף" - another day is offered. Two or more: "ימים סגורים".
  choose_day(input, { knowledge, sentDays }) {
    const day = knowledge.days.get(input.day_id);
    if (!day) return unknownDay(knowledge);
    const registered = input.already_registered === true;
    if (!registered && !day.open_for_registration) {
      return { ok: false, error: "registration_closed", message_he: `ההרשמה ל${dayLabelHe(day)} סגורה. לומר את זה ללקוח ולהציע יום אחר מהקטלוג.` };
    }
    if (input.instead_of_day_id) {
      sentDays?.delete(CHOSEN + input.instead_of_day_id);
      sentDays?.delete(REGISTERED + input.instead_of_day_id);
    }
    const before = chosenDays(sentDays).chosen;
    if (before.includes(day.id)) {
      return {
        ok: true,
        status: "already_chosen",
        day_ids: before,
        chosen_he: labelsHe(before, knowledge),
        message_he: "היום הזה כבר נבחר בשיחה הזו – לא לחזור על המשפט. לחזור בקצרה לשאלה הפתוחה של השלב.",
      };
    }
    sentDays?.add(CHOSEN + day.id);
    if (registered) sentDays?.add(REGISTERED + day.id);
    const ids = [...before, day.id];
    const chosen_he = labelsHe(ids, knowledge);
    if (ids.length === 1) {
      sentDays?.delete(DAYS_CLOSED);
      return {
        ok: true,
        status: registered ? "already_registered" : "day_chosen",
        day_ids: ids,
        chosen_he,
        sentence: "יום נוסף",
        already_registered: registered,
        message_he:
          (registered
            ? `לומר עכשיו: "איזה יופי, ראיתי שנרשמת ל${chosen_he}." ואחריו את המשפט "יום נוסף" מלשון הפנייה בלי "אז סיכמנו על…" – `
            : `לומר עכשיו את המשפט "יום נוסף" מלשון הפנייה, עם "${chosen_he}" במקום <היום שבחר> – `) +
          "כשיש say_he, זה המשפט: מילה במילה, בלי להוסיף. התור נגמר איתו – לחכות לתשובה. " +
          "רוצה יום נוסף – להציע יום, וכשאישר – שוב `choose_day`. " +
          (registered ? "לא רוצה – `end_call` עם already_registered." : "לא רוצה – `close_days`, בלי לומר כלום לפני."),
      };
    }
    sentDays?.add(DAYS_CLOSED);
    return {
      ok: true,
      status: "days_closed",
      days_closed: true,
      day_ids: ids,
      chosen_he,
      sentence: "ימים סגורים",
      message_he:
        `לומר עכשיו את המשפט "ימים סגורים" מלשון הפנייה, עם "${chosen_he}" במקום <הימים שבחר> – כשיש say_he, זה המשפט: מילה במילה, בלי להוסיף. ` +
        AFTER_DAYS_CLOSED,
    };
  },

  // The customer wants no other day: the days are closed, and the question who pays comes next.
  close_days(_input, { knowledge, sentDays }) {
    const { chosen, registered } = chosenDays(sentDays);
    if (sentDays && !chosen.length) {
      return { ok: false, error: "no_day_chosen", message_he: "עוד לא נבחר יום. להציע יום ולשאול אם מתאים; כשאישר – `choose_day`." };
    }
    const toBuy = chosen.filter((id) => !registered.includes(id));
    if (sentDays && !toBuy.length) {
      return {
        ok: false,
        error: "only_registered",
        message_he: "הלקוח כבר רשום ליום שלו ולא רוצה יום נוסף – אין מה לשלוח. `end_call` עם already_registered, בלי לומר כלום לפני.",
      };
    }
    const again = !!sentDays?.has(DAYS_CLOSED);
    sentDays?.add(DAYS_CLOSED);
    return {
      ok: true,
      status: again ? "already_closed" : "days_closed",
      days_closed: true,
      day_ids: toBuy,
      chosen_he: labelsHe(toBuy, knowledge),
      say_he: SAY_WHO_PAYS,
      message_he: `לומר ללקוח רק את השאלה שב-say_he, מילה במילה. ${AFTER_DAYS_CLOSED}`,
    };
  },

  async send_purchase_link(input, { knowledge, settings, whatsapp, recipient, recipientName, sentDays, onLinkFailed }) {
    const notClosed = daysNotClosed(sentDays);
    if (notClosed) return notClosed;
    // A customer registering for several study days (Guy, 1.12): one call, a link for each. A second call never came:
    // the first answer closes the conversation. On a call the days are the ones the customer chose (choose_day), not
    // the ones the bot passed - minus a day they are already registered for.
    const { chosen, registered } = chosenDays(sentDays);
    const toBuy = chosen.filter((id) => !registered.includes(id));
    const ids = toBuy.length ? toBuy : [...new Set([input.day_id, ...(input.more_day_ids ?? [])])];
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
          '"זה כדי לשלוח לך את הדבר הנכון: אם אתה משלם בעצמך יש קישור לתשלום, ואם החברה משלמת – טופס אחר. מי משלם, אתה או החברה?" ' +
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
        ...closing(days.length > 1 ? SAY_LINKS_SENT : SAY_LINK_SENT),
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
        ...closing(unanswered ? SAY_LINK_SENT_UNANSWERED : todo.length > 1 ? SAY_LINKS_SENT : SAY_LINK_SENT),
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
        onLinkFailed?.(r.error, dayNoteHe(day)); // a rep task: a person sends this link
      }
    }
    if (!sent.length) {
      return {
        ok: false,
        error: "whatsapp_failed",
        day_he: sentHe,
        say_he: SAY_LINK_FAILED,
        message_he: `ההודעה לא נשלחה בגלל תקלה, ונפתחה משימה לנציג. ${CLOSE_NEXT}`,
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
      ...closing(unanswered ? SAY_LINK_SENT_UNANSWERED : sent.length > 1 ? SAY_LINKS_SENT : SAY_LINK_SENT),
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
    const say_he = fromNotes ? SAY_CATALOG_SENT_SHORT : sayCatalogSent(callback.when_he);
    const next =
      "אחרי המשפט – לחכות לתשובה, גם אם יש שקט (הלקוח מסתכל ברשימה). אמר איזה יום – להמשיך משם. " +
      "רוצה זמן לחשוב / לא יודע / אין תשובה ברורה – `schedule_callback` עם requested_time של callback_if_undecided. " +
      "ביקש מועד אחר – לפי המועד שביקש.";
    if (sentDays?.has(CATALOG_SENT)) {
      return { ok: true, status: "already_sent", callback_if_undecided: callback, message_he: `הרשימה כבר נשלחה בשיחה הזו – לא לשלוח שוב ולא לחזור על המשפט. ${next}` };
    }
    const r = await sendDoc(settings.whatsapp.catalog, ctx);
    if (!r.sent) {
      return {
        ok: false,
        error: r.error,
        message_he: fromNotes
          ? "אי אפשר לשלוח את הרשימה כרגע. לא לומר שנשלחה. להמשיך להצעה לפי ההערות: \"ראיתי ש…\" והצעת יום אחת שמתאימה להן, ולשאול אם מתאים."
          : "אי אפשר לשלוח את הרשימה כרגע. לא לומר שנשלחה. להמשיך כרגיל: לשאול מה נוח לו יותר – זום או יום במלון – ולהציע את המועד הקרוב.",
      };
    }
    sentDays?.add(CATALOG_SENT);
    return {
      ok: true,
      status: "sent",
      wait_s: CATALOG_WAIT_S,
      callback_if_undecided: callback,
      say_he,
      message_he: fromNotes
        ? `לומר ללקוח את המשפט שב-say_he, מילה במילה, ומיד אחריו, באותו תור – לפי ההערות: "ראיתי ש…" (מה שכתוב בהן, במילים שלך) ` +
          `והצעת יום אחת שמתאימה להן, בפורמט של הצעת יום, ולשאול אם מתאים. ${next}`
        : `לומר ללקוח את המשפט שב-say_he, מילה במילה, בלי להוסיף ובלי לשנות. ${next}`,
    };
  },

  // The company pays (Eden, 30.11): the registration form for companies on WhatsApp, and a rep completes it. The
  // route records it as a rep task (request_human, company_purchase) whether the form went out or not.
  async send_company_form(input, ctx) {
    const notClosed = daysNotClosed(ctx.sentDays);
    if (notClosed) return notClosed;
    // every day the customer chose goes into the rep's note (an unknown id is just left out); on a call, the days
    // chosen with choose_day
    const stage = chosenDays(ctx.sentDays);
    const stageIds = stage.chosen.filter((id) => !stage.registered.includes(id));
    const askedIds = stageIds.length ? stageIds : [input.day_id, ...(input.more_day_ids ?? [])];
    const chosen = askedIds.flatMap((id) => (id ? [ctx.knowledge.days.get(id)].filter((d) => !!d) : []));
    const dayNote = chosen.length ? { day_he: [...new Set(chosen.map((d) => dayNoteHe(d!)))].join(" + ") } : {};
    if (ctx.sentDays?.has(COMPANY_FORM_SENT)) {
      return { ok: true, status: "already_sent", form_sent: true, ...dayNote, ...closing(SAY_COMPANY_FORM_SENT) };
    }
    const r = await sendDoc(ctx.settings.whatsapp.company_form, ctx);
    if (r.sent) ctx.sentDays?.add(COMPANY_FORM_SENT);
    return {
      ok: true,
      status: "handed_to_rep",
      form_sent: r.sent,
      ...(r.sent ? {} : { form_error: r.error }),
      ...dayNote,
      ...closing(r.sent ? SAY_COMPANY_FORM_SENT : SAY_COMPANY_FORM_FAILED),
    };
  },

  schedule_callback(input, ctx) {
    const t = resolveTime(input, ctx);
    if (!t.ok) return t.response;
    return { ok: true, status: "accepted", ...t.fields, ...closing(sayCallback(t.scheduled, ctx.now(), tz(ctx))) };
  },

  // The rep calls back the number on file, at the time the customer chose (none = as soon as possible).
  // Nothing else to ask (the bot once invented a "which department?" question). Part 4: a note on the lead.
  request_human(input, ctx) {
    // the study day the customer chose goes into the rep's note (bot_tool_event); an unknown id is just left out
    const chosen = input.day_id ? ctx.knowledge.days.get(input.day_id) : undefined;
    const dayNote = chosen ? { day_he: dayNoteHe(chosen) } : {};
    if (input.reason === "other") {
      // an open question: the rep answers it later, the call itself goes on (flow step 4)
      return {
        ok: true,
        status: "handed_to_rep",
        ...dayNote,
        message_he: "נרשם שנציג יחזור ללקוח עם תשובה לשאלה הזו. לומר לו את זה ולהמשיך בשיחה – השאלה לא סוגרת את השיחה.",
      };
    }
    if (input.asap) return { ok: true, status: "handed_to_rep", ...dayNote, ...closing(SAY_HANDED_TO_REP) };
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
    const t = resolveTime(input, ctx);
    if (!t.ok) return t.response;
    return { ok: true, status: "handed_to_rep", ...dayNote, ...t.fields, ...closing(sayHandedToRepAt(t.scheduled, ctx.now(), tz(ctx))) };
  },

  // The model often calls the tools first and speaks after their results (ElevenLabs always does), so
  // this answer is where the closing sentence gets said: the customer must never be dropped in silence.
  end_call(input) {
    if (input.reason === "voicemail") return { ok: true, status: "ending", message_he: "משיבון – לא לומר דבר." };
    return { ok: true, status: "ending", say_he: SAY_END_CALL[input.reason ?? "completed"], message_he: END_CALL_SAY_GOODBYE };
  },
};

const tz = (ctx: ToolContext) => ctx.settings.business_hours.timezone;

/**
 * The customer's callback time (schedule_callback, request_human): accepted -> the booked time; otherwise the
 * whole tool answer (invalid, too far, or an alternative to propose - with the real reason).
 */
function resolveTime(
  input: { requested_time?: string; in_minutes?: number },
  ctx: ToolContext,
): { ok: true; scheduled: Date; fields: Record<string, string> } | { ok: false; response: ToolResponse } {
  const { settings, now } = ctx;
  const zone = tz(ctx);
  const requested =
    input.in_minutes !== undefined
      ? new Date(now().getTime() + input.in_minutes * 60_000) // our clock, not the model's
      : parseRequestedTime(input.requested_time ?? "", zone);
  if (!requested) {
    return {
      ok: false,
      response: { ok: false, error: "invalid_time", message_he: "המועד לא בפורמט תקין. לשלוח ISO, למשל 2026-11-17T10:00:00." },
    };
  }
  const r = resolveCallback(requested, now(), settings.business_hours, settings.callback);
  if (r.status === "error") {
    return {
      ok: false,
      response: {
        ok: false,
        error: r.error,
        message_he: `אפשר לתאם שיחה חוזרת עד ${settings.callback.max_days_ahead} ימים קדימה. לבקש מועד קרוב יותר.`,
      },
    };
  }
  const fields = {
    requested_time: input.requested_time ?? formatLocalIso(requested, zone),
    scheduled_time: formatLocalIso(r.scheduled, zone),
    scheduled_time_he: formatHebrew(r.scheduled, zone),
  };
  if (r.status === "accepted") return { ok: true, scheduled: r.scheduled, fields };
  return {
    ok: false,
    response: {
      ok: true,
      status: "alternative",
      reason: r.reason,
      ...fields,
      // the real reason: "in 10 minutes" at 12:13 was once refused as "outside business hours"
      message_he: `${ALTERNATIVE_WHY[r.reason](hoursHe(settings.business_hours))} המועד הקרוב האפשרי: ${whenHe(r.scheduled, now(), zone)}. להציע אותו ללקוח, ואם מסכים – לקרוא שוב עם המועד הזה.`,
    },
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
