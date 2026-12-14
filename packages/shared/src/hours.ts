import { addDays, dateKey, fromLocal, toLocalParts, WEEKDAYS, type Weekday } from "./time";

export interface BusinessHours {
  timezone: string;
  days: Weekday[];
  open: string; // "HH:MM"
  close: string; // "HH:MM", exclusive
  holidays: string[]; // "YYYY-MM-DD"
  half_days: { date: string; close: string }[];
}

export const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

export type ClosedReason = "holiday" | "non_working_day" | "outside_business_hours";

/** Business window for a calendar date, or why the day is closed. */
export function dayWindow(
  date: { year: number; month: number; day: number },
  bh: BusinessHours,
): { open: number; close: number } | { closed: "holiday" | "non_working_day" } {
  const key = dateKey(date);
  if (bh.holidays.includes(key)) return { closed: "holiday" };
  const weekday = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  if (!bh.days.includes(WEEKDAYS[weekday]!)) return { closed: "non_working_day" };
  const half = bh.half_days.find((h) => h.date === key);
  return { open: toMinutes(bh.open), close: toMinutes(half?.close ?? bh.close) };
}

/** null when open, otherwise why it's closed. */
export function closedReason(t: Date, bh: BusinessHours): ClosedReason | null {
  const p = toLocalParts(t, bh.timezone);
  const w = dayWindow(p, bh);
  if ("closed" in w) return w.closed;
  const minute = p.hour * 60 + p.minute + (p.second > 0 ? 1 / 60 : 0);
  return minute >= w.open && minute < w.close ? null : "outside_business_hours";
}

export function isWithinBusinessHours(t: Date, bh: BusinessHours): boolean {
  return closedReason(t, bh) === null;
}

/** `t` if open, otherwise the start of the next business window. */
export function nextOpenSlot(t: Date, bh: BusinessHours): Date {
  if (isWithinBusinessHours(t, bh)) return t;
  const p = toLocalParts(t, bh.timezone);
  const minuteNow = p.hour * 60 + p.minute;
  for (let i = 0; i < 60; i++) {
    const d = addDays(p, i);
    const w = dayWindow(d, bh);
    if ("closed" in w) continue;
    if (i === 0 && minuteNow >= w.open) continue; // already past opening today (and not open) -> tomorrow
    return fromLocal(d.year, d.month, d.day, Math.floor(w.open / 60), w.open % 60, bh.timezone);
  }
  throw new Error("No business day found in the next 60 days — check business_hours settings");
}

/** Round up to the next multiple of `minutes` (keeps alternatives easy to say). */
export function ceilToMinutes(t: Date, minutes: number): Date {
  const step = minutes * 60000;
  return new Date(Math.ceil(t.getTime() / step) * step);
}

export type CallbackResolution =
  | { status: "accepted"; scheduled: Date }
  | { status: "alternative"; scheduled: Date; reason: "in_past" | "too_soon" | ClosedReason }
  | { status: "error"; error: "too_far" };

export interface CallbackPolicy {
  min_lead_minutes: number;
  max_days_ahead: number;
}

/** Decide the callback time: requested if valid, otherwise the nearest valid alternative. */
export function resolveCallback(requested: Date, now: Date, bh: BusinessHours, policy: CallbackPolicy): CallbackResolution {
  if (requested.getTime() > now.getTime() + policy.max_days_ahead * 86400000) {
    return { status: "error", error: "too_far" };
  }
  const earliest = new Date(now.getTime() + policy.min_lead_minutes * 60000);
  if (requested.getTime() < earliest.getTime()) {
    return {
      status: "alternative",
      reason: requested.getTime() < now.getTime() ? "in_past" : "too_soon",
      scheduled: nextOpenSlot(ceilToMinutes(earliest, 5), bh),
    };
  }
  const closed = closedReason(requested, bh);
  if (closed) return { status: "alternative", reason: closed, scheduled: nextOpenSlot(requested, bh) };
  // whole minutes: "in 10 minutes" at 12:13:40 is 12:23, as the customer counts it
  return { status: "accepted", scheduled: new Date(Math.floor(requested.getTime() / 60000) * 60000) };
}

/**
 * Rep callbacks (Guy, 13.12). Mishlav's CRM is updated only at the end of each business day (while it is being built),
 * so a rep may be asked to call back from the next business day on (`nextDayOnly`, an admin switch in the dashboard).
 * And no two customers share the same minutes: each callback takes `slotMinutes`, at most `parallel` reps at once,
 * against the open rep tasks' times (`taken`).
 */
export interface RepRules {
  nextDayOnly: boolean;
  slotMinutes: number;
  parallel: number;
  /** callback times of the open rep tasks */
  taken: Date[];
}

/** The opening of the first business day after `now`'s date. */
export function nextBusinessDayStart(now: Date, bh: BusinessHours): Date {
  const d = addDays(toLocalParts(now, bh.timezone), 1);
  return nextOpenSlot(fromLocal(d.year, d.month, d.day, 0, 0, bh.timezone), bh);
}

/**
 * When a rep calls back, given the time asked for (`t`, already a valid business time or "as soon as possible"):
 * before the next business day (when the rule is on) -> the same hour on that day (its opening if earlier); then the
 * first free slot from there. `t` itself when nothing stands in the way.
 */
export function repCallbackTime(t: Date, now: Date, bh: BusinessHours, rules: RepRules): Date {
  let at = t;
  if (rules.nextDayOnly) {
    const first = nextBusinessDayStart(now, bh);
    if (at.getTime() < first.getTime()) {
      const day = toLocalParts(first, bh.timezone);
      const hm = toLocalParts(at, bh.timezone);
      const same = fromLocal(day.year, day.month, day.day, hm.hour, hm.minute, bh.timezone);
      at = same.getTime() < first.getTime() ? first : same;
    }
  }
  return firstFreeSlot(at, bh, rules.slotMinutes, rules.parallel, rules.taken);
}

/**
 * The first business time from `t` that has room: fewer than `parallel` of the `taken` times within `slotMinutes` of
 * it. Ten customers asking for 12:00 get 12:00, 12:05, 12:10... (a rep's callback, and the bot's own - one line).
 */
export function firstFreeSlot(t: Date, bh: BusinessHours, slotMinutes: number, parallel: number, taken: readonly Date[]): Date {
  const slot = Math.max(1, slotMinutes) * 60000;
  const room = Math.max(1, parallel);
  let at = nextOpenSlot(t, bh);
  for (let i = 0; i < 1000; i++) {
    const busy = taken.filter((x) => Math.abs(x.getTime() - at.getTime()) < slot);
    if (busy.length < room) return at;
    // the earliest of them ends first: try right after it
    at = nextOpenSlot(new Date(Math.min(...busy.map((x) => x.getTime() + slot))), bh);
  }
  return at;
}
