/**
 * The morning report (Guy, 26.12): every business day at settings.whatsapp.report_time (08:00), the last business
 * day's contacts - the bot's activity screen for that day - go by WhatsApp to the phones in the admins' settings
 * (report_phones): a short summary, and the same Excel the dashboard exports attached.
 *   - Nothing is sent for a day without activity (no empty messages), nor before the template is set (report_template).
 *   - The day is claimed in the database before sending (daily_reports): two servers or a restart never send it twice.
 *   - The Excel holds customers' details: it goes to a private bucket, and WhatsApp gets a link that expires in 3 days.
 */
import { addDays, type BusinessHours, dayWindow, fromLocal, toLocalParts, toMinutes } from "@mishlav/shared";
import type { AdminStore, ContactRecord, ContactStore, ReportStore } from "./contacts";
import type { WhatsAppSender } from "./whatsapp";

type Day = { year: number; month: number; day: number };
const key = (d: Day) => `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
const WEEKDAY_HE = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];

/**
 * The day to report at `now`: on a business day from `sendAt` on, the business day before it (Sunday -> Thursday,
 * after a holiday -> the day before it). null: not a business day, or too early.
 */
export function reportDay(now: Date, bh: BusinessHours, sendAt: string): Day | null {
  const p = toLocalParts(now, bh.timezone);
  if ("closed" in dayWindow(p, bh)) return null;
  if (p.hour * 60 + p.minute < toMinutes(sendAt)) return null;
  for (let i = 1; i <= 30; i++) {
    const d = addDays(p, -i);
    if (!("closed" in dayWindow(d, bh))) return { year: d.year, month: d.month, day: d.day };
  }
  return null;
}

/** "חמישי 24.12" */
export const dayLabel = (d: Day) => `${WEEKDAY_HE[new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay()]} ${d.day}.${d.month}`;

/** The summary's numbers, by where each contact stands now. */
export function reportCounts(rows: ContactRecord[]) {
  const status = (c: ContactRecord) => c.bot_state?.bot_status ?? "new";
  return {
    contacts: rows.length,
    answered: rows.filter((c) => c.bot_state?.ever_answered).length,
    links: rows.filter((c) => status(c) === "link_sent").length,
    rep: rows.filter((c) => status(c) === "hot_lead" || status(c) === "human_followup").length,
    removed: rows.filter((c) => status(c) === "do_not_call" || status(c) === "not_interested").length,
  };
}

/** The template submitted to Texter (Guy, 26.12): the settings' test uses it before report_template is set. */
export const REPORT_TEMPLATE = "mishlav_daily_report";

export interface DailyReportDeps {
  admin: Pick<AdminStore, "activityIds" | "contactsExport"> & Pick<ContactStore, "adminSettings">;
  reports: ReportStore;
  whatsapp: WhatsAppSender;
  bh: BusinessHours;
  template: string;
  sendAt: string;
  xlsx: (rows: ContactRecord[]) => Promise<Buffer>;
  now: () => Date;
  log: (text: string) => void;
}

/** One check: sends the report if it is due and not sent yet. Returns what it did (for the log and the tests). */
export async function runDailyReport(d: DailyReportDeps): Promise<"not_due" | "no_template" | "no_phones" | "taken" | "empty" | "sent"> {
  if (!d.template) return "no_template";
  const day = reportDay(d.now(), d.bh, d.sendAt);
  if (!day) return "not_due";
  const phones = ((await d.admin.adminSettings?.())?.report_phones ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  if (!phones.length) return "no_phones";
  if (!(await d.reports.claimReport(key(day)))) return "taken";

  const tz = d.bh.timezone;
  const next = addDays(day, 1);
  let contacts = 0;
  let sentTo = 0;
  try {
    const ids = await d.admin.activityIds!(fromLocal(day.year, day.month, day.day, 0, 0, tz), fromLocal(next.year, next.month, next.day, 0, 0, tz));
    contacts = ids.length;
    if (!ids.length) {
      d.log(`morning report ${key(day)}: no activity - nothing sent`);
      await d.reports.finishReport(key(day), { contacts: 0, sent_to: 0, error: null });
      return "empty";
    }
    const rows = await d.admin.contactsExport!({ ids });
    const filename = `bot-${key(day)}.xlsx`;
    const url = await d.reports.saveReportFile(filename, await d.xlsx(rows));
    const n = reportCounts(rows);
    const body = [dayLabel(day), n.contacts, n.answered, n.links, n.rep, n.removed].map(String);
    const errors: string[] = [];
    for (const to of phones) {
      const r = await d.whatsapp.sendLink(to, { template: d.template, body, document: { url, filename } });
      if (r.ok) sentTo++;
      else errors.push(r.error);
    }
    d.log(`morning report ${key(day)}: ${rows.length} contacts, sent to ${sentTo} of ${phones.length}${errors.length ? ` - ${errors[0]}` : ""}`);
    await d.reports.finishReport(key(day), { contacts, sent_to: sentTo, error: errors[0] ?? null });
    return "sent";
  } catch (err) {
    const message = (err as Error).message;
    d.log(`morning report ${key(day)} failed: ${message}`);
    await d.reports.finishReport(key(day), { contacts, sent_to: sentTo, error: message }).catch(() => {});
    throw err;
  }
}

/**
 * A test of the morning report (Guy, 26.12): the report now, to one phone (the admin who asked), also on a day without
 * activity (zeros and an empty file) - to see the template and the file arrive. Not counted as the day's report.
 * Today's calls so far (Guy, 27.12: to see a full report on the first day); a day off: the last business day.
 */
export async function sendReportTest(d: Omit<DailyReportDeps, "sendAt">, to: string): Promise<{ day: string; contacts: number }> {
  if (!d.template) throw new Error("התבנית של דוח הבוקר עוד לא הוגדרה (report_template) – אחרי שטקסטר מאשר");
  const p = toLocalParts(d.now(), d.bh.timezone);
  let day: Day | null = null;
  for (let i = 0; i <= 30 && !day; i++) {
    const x = addDays(p, -i);
    if (!("closed" in dayWindow(x, d.bh))) day = { year: x.year, month: x.month, day: x.day };
  }
  if (!day) throw new Error("לא נמצא יום עבודה קודם");
  const tz = d.bh.timezone;
  const next = addDays(day, 1);
  const ids = await d.admin.activityIds!(fromLocal(day.year, day.month, day.day, 0, 0, tz), fromLocal(next.year, next.month, next.day, 0, 0, tz));
  const rows = ids.length ? await d.admin.contactsExport!({ ids }) : [];
  const filename = `bot-${key(day)}-test.xlsx`;
  const url = await d.reports.saveReportFile(filename, await d.xlsx(rows));
  const n = reportCounts(rows);
  const r = await d.whatsapp.sendLink(to, { template: d.template, body: [dayLabel(day), n.contacts, n.answered, n.links, n.rep, n.removed].map(String), document: { url, filename } });
  d.log(`morning report test ${key(day)}: ${rows.length} contacts${r.ok ? "" : ` - ${r.error}`}`);
  if (!r.ok) throw new Error(r.error);
  return { day: dayLabel(day), contacts: rows.length };
}
