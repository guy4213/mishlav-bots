/**
 * The business hours from the dashboard (Guy, 27.12): the days and the opening/closing time kept in dialer_control
 * (biz_days, biz_open, biz_close; null = settings.yaml). Applied in place to the one settings object every part reads
 * at the moment it needs it - the dialer, the retries, the reps' callbacks, the bot's words about the hours, the
 * morning report - so a change holds everywhere within a minute (at once on this server). Holidays, half days and
 * the time zone stay in settings.yaml.
 */
import type { Settings } from "@mishlav/shared";

type BusinessHours = Settings["business_hours"];
export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export interface HoursOverride {
  biz_open: string | null;
  biz_close: string | null;
  biz_days: string | null;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

/** settings.yaml's hours, kept before the first override (to go back to them) */
export function fileHours(bh: BusinessHours): Pick<BusinessHours, "open" | "close" | "days"> {
  return { open: bh.open, close: bh.close, days: [...bh.days] };
}

/** The override on the shared settings: each field that is set, else the file's. */
export function applyHours(bh: BusinessHours, file: Pick<BusinessHours, "open" | "close" | "days">, o: Partial<HoursOverride> | null | undefined) {
  const days = (o?.biz_days ?? "").split(",").map((d) => d.trim()).filter((d): d is (typeof WEEKDAYS)[number] => (WEEKDAYS as readonly string[]).includes(d));
  bh.open = o?.biz_open && HHMM.test(o.biz_open) ? o.biz_open : file.open;
  bh.close = o?.biz_close && HHMM.test(o.biz_close) ? o.biz_close : file.close;
  bh.days = days.length ? days : [...file.days];
}

/** What an admin sends, checked: Hebrew reasons. `midday` (dialing) splits the retries' morning and afternoon. */
export function checkHours(open: string, close: string, days: string[], midday: string): string | null {
  if (!HHMM.test(open) || !HHMM.test(close)) return "שעה לא תקינה (HH:MM)";
  if (minutes(open) >= minutes(close)) return "שעת הסיום חייבת להיות אחרי שעת ההתחלה";
  if (!(minutes(open) < minutes(midday) && minutes(midday) < minutes(close))) return `השעות חייבות לכלול את ${midday} (חצי היום של הניסיונות החוזרים)`;
  if (!days.length || days.some((d) => !(WEEKDAYS as readonly string[]).includes(d))) return "צריך לבחור לפחות יום אחד";
  return null;
}
