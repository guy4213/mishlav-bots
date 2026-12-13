import { describe, expect, it } from "vitest";
import {
  buildToolInputSchemas,
  formatLocalIso,
  fromLocal,
  nextOpenSlot,
  parseRequestedTime,
  repCallbackTime,
  resolveCallback,
  toolDefinitions,
  type BusinessHours,
} from "../src";

const TZ = "Asia/Jerusalem";
const bh: BusinessHours = {
  timezone: TZ,
  days: ["sun", "mon", "tue", "wed", "thu"],
  open: "09:00",
  close: "17:00",
  holidays: ["2027-04-22"],
  half_days: [{ date: "2027-04-21", close: "13:00" }],
};
const policy = { min_lead_minutes: 5, max_days_ahead: 60 };
const local = (y: number, m: number, d: number, h: number, mi = 0) => fromLocal(y, m, d, h, mi, TZ);
const iso = (d: Date) => formatLocalIso(d, TZ);

describe("time zone", () => {
  it("converts winter and summer wall time correctly (DST)", () => {
    expect(local(2026, 11, 17, 10).toISOString()).toBe("2026-11-17T08:00:00.000Z"); // UTC+2
    expect(local(2027, 4, 1, 10).toISOString()).toBe("2027-04-01T07:00:00.000Z"); // UTC+3
    expect(iso(local(2027, 4, 1, 10))).toBe("2027-04-01T10:00:00+03:00");
  });

  it("parses requested times with and without offset", () => {
    expect(parseRequestedTime("2026-11-17T10:00:00", TZ)?.toISOString()).toBe("2026-11-17T08:00:00.000Z");
    expect(parseRequestedTime("2026-11-17T10:00", TZ)?.toISOString()).toBe("2026-11-17T08:00:00.000Z");
    expect(parseRequestedTime("2026-11-17T10:00:00Z", TZ)?.toISOString()).toBe("2026-11-17T10:00:00.000Z");
    expect(parseRequestedTime("2026-11-17T10:00:00+02:00", TZ)?.toISOString()).toBe("2026-11-17T08:00:00.000Z");
  });

  it("rejects invalid dates", () => {
    expect(parseRequestedTime("2026-02-31T10:00:00", TZ)).toBeNull();
    expect(parseRequestedTime("next tuesday at 10", TZ)).toBeNull();
    expect(parseRequestedTime("2026-11-17T25:00:00", TZ)).toBeNull();
  });
});

describe("business hours / callback", () => {
  const now = local(2026, 11, 8, 10); // Sunday 10:00

  it("accepts a valid time", () => {
    const r = resolveCallback(local(2026, 11, 10, 10), now, bh, policy); // Tuesday 10:00
    expect(r).toMatchObject({ status: "accepted" });
  });

  it("moves Friday to Sunday 09:00", () => {
    const r = resolveCallback(local(2026, 11, 13, 11), now, bh, policy);
    expect(r.status).toBe("alternative");
    if (r.status === "alternative") {
      expect(r.reason).toBe("non_working_day");
      expect(iso(r.scheduled)).toBe("2026-11-15T09:00:00+02:00");
    }
  });

  it("moves after-hours to the next morning, early morning to the same day", () => {
    const late = resolveCallback(local(2026, 11, 9, 18), now, bh, policy);
    expect(late.status === "alternative" && iso(late.scheduled)).toBe("2026-11-10T09:00:00+02:00");
    const early = resolveCallback(local(2026, 11, 9, 7, 30), now, bh, policy);
    expect(early.status === "alternative" && iso(early.scheduled)).toBe("2026-11-09T09:00:00+02:00");
    const atClose = resolveCallback(local(2026, 11, 9, 17), now, bh, policy);
    expect(atClose.status).toBe("alternative"); // close is exclusive
  });

  it("skips holidays and honours half days", () => {
    const n = local(2027, 4, 18, 10);
    const holiday = resolveCallback(local(2027, 4, 22, 10), n, bh, policy);
    expect(holiday.status === "alternative" && holiday.reason).toBe("holiday");
    expect(holiday.status === "alternative" && iso(holiday.scheduled)).toBe("2027-04-25T09:00:00+03:00"); // Thu holiday -> Sun
    const half = resolveCallback(local(2027, 4, 21, 14), n, bh, policy);
    expect(half.status === "alternative" && iso(half.scheduled)).toBe("2027-04-25T09:00:00+03:00");
    expect(resolveCallback(local(2027, 4, 21, 12), n, bh, policy).status).toBe("accepted");
  });

  it("proposes a rounded time when the request is in the past or too soon", () => {
    const n = local(2026, 11, 8, 10, 7);
    const past = resolveCallback(local(2026, 11, 8, 9), n, bh, policy);
    expect(past.status === "alternative" && past.reason).toBe("in_past");
    expect(past.status === "alternative" && iso(past.scheduled)).toBe("2026-11-08T10:15:00+02:00");
    const soon = resolveCallback(local(2026, 11, 8, 10, 9), n, bh, policy);
    expect(soon.status === "alternative" && soon.reason).toBe("too_soon");
  });

  it("'in 10 minutes' at 12:13 is 12:23, not 12:30 'outside business hours' (real call, Nov 2026)", () => {
    const n = new Date(local(2026, 11, 16, 12, 13).getTime() + 40_000); // 12:13:40
    const r = resolveCallback(new Date(n.getTime() + 10 * 60_000), n, bh, policy);
    expect(r.status).toBe("accepted");
    expect(iso(r.status === "accepted" ? r.scheduled : new Date(0))).toBe("2026-11-16T12:23:00+02:00");
  });

  it("refuses times too far ahead", () => {
    expect(resolveCallback(local(2027, 3, 1, 10), now, bh, policy)).toEqual({ status: "error", error: "too_far" });
  });

  it("nextOpenSlot returns the same time when open", () => {
    const t = local(2026, 11, 10, 12);
    expect(nextOpenSlot(t, bh).getTime()).toBe(t.getTime());
  });
});

describe("tool schemas", () => {
  it("rejects a phone on send_purchase_link (no link to another number)", () => {
    const s = buildToolInputSchemas({ captureDictatedDetails: true });
    expect(s.send_purchase_link.safeParse({ day_id: "x", registration: "private", phone: "0501111111" }).success).toBe(false);
    expect(s.send_purchase_link.safeParse({ day_id: "x", registration: "not_answered" }).success).toBe(true);
  });

  it("allows request_human.phone only in capture mode", () => {
    const test = buildToolInputSchemas({ captureDictatedDetails: true });
    const prod = buildToolInputSchemas({ captureDictatedDetails: false });
    const input = { reason: "wants_human", phone: "0527384915" };
    expect(test.request_human.safeParse(input).success).toBe(true);
    expect(prod.request_human.safeParse(input).success).toBe(false);
    expect(prod.request_human.safeParse({ reason: "bogus" }).success).toBe(false);
  });

  it("end_call accepts an empty body and a closed-list reason", () => {
    const s = buildToolInputSchemas({ captureDictatedDetails: false });
    expect(s.end_call.safeParse({}).success).toBe(true);
    expect(s.end_call.safeParse({ reason: "do_not_call" }).success).toBe(true);
    expect(s.end_call.safeParse({ reason: "whatever" }).success).toBe(false);
  });

  it("exports JSON Schema; day_id has no fixed enum (the days change in the dashboard)", () => {
    const defs = toolDefinitions({ captureDictatedDetails: false });
    expect(defs.map((d) => d.name)).toEqual([
      "get_day_info",
      "send_purchase_link",
      "send_catalog",
      "send_company_form",
      "schedule_callback",
      "request_human",
      "end_call",
    ]);
    const props = defs[0]!.parameters.properties as Record<string, { enum?: string[] }>;
    expect(props.day_id!.enum).toBeUndefined();
    expect(defs[0]!.parameters.additionalProperties).toBe(false);
  });
});

describe("customer_said: what the bot understood, on every action (13.12)", () => {
  const s = buildToolInputSchemas({ captureDictatedDetails: false });
  it("is accepted on the actions and optional", () => {
    expect(s.send_purchase_link.safeParse({ day_id: "d", registration: "private", customer_said: "באופן פרטי, תשלחי" }).success).toBe(true);
    expect(s.send_purchase_link.safeParse({ day_id: "d", registration: "private" }).success).toBe(true);
    expect(s.end_call.safeParse({ reason: "not_interested", customer_said: "לא מעוניין, תודה" }).success).toBe(true);
    expect(s.schedule_callback.safeParse({ in_minutes: 10, customer_said: "תתקשרי בעוד עשר דקות" }).success).toBe(true);
    expect(s.request_human.safeParse({ reason: "wants_human", asap: true, customer_said: "אני רוצה נציג" }).success).toBe(true);
    expect(s.send_company_form.safeParse({ customer_said: "דרך החברה" }).success).toBe(true);
    expect(s.send_catalog.safeParse({ customer_said: "כן, תשלחי את הרשימה" }).success).toBe(true);
  });
});

describe("rep callbacks: next business day, no two customers on the same minutes (13.12)", () => {
  const rules = (o: Partial<{ nextDayOnly: boolean; slotMinutes: number; parallel: number; taken: Date[] }> = {}) => ({
    nextDayOnly: true,
    slotMinutes: 5,
    parallel: 1,
    taken: [],
    ...o,
  });
  const now = local(2026, 12, 13, 11); // Sunday

  it("today -> the same hour on the next business day; tomorrow stays", () => {
    expect(iso(repCallbackTime(local(2026, 12, 13, 14), now, bh, rules()))).toBe("2026-12-14T14:00:00+02:00");
    expect(iso(repCallbackTime(local(2026, 12, 14, 10, 30), now, bh, rules()))).toBe("2026-12-14T10:30:00+02:00");
  });

  it("Thursday -> Sunday (no Friday / Saturday)", () => {
    const thu = local(2026, 12, 17, 12);
    expect(iso(repCallbackTime(local(2026, 12, 17, 12, 10), thu, bh, rules()))).toBe("2026-12-20T12:10:00+02:00");
  });

  it("the rule off: today is fine", () => {
    expect(iso(repCallbackTime(local(2026, 12, 13, 14), now, bh, rules({ nextDayOnly: false })))).toBe("2026-12-13T14:00:00+02:00");
  });

  it("a taken slot -> the next free one, past every customer already booked", () => {
    const taken = [local(2026, 12, 14, 9), local(2026, 12, 14, 9, 5), local(2026, 12, 14, 9, 12)];
    expect(iso(repCallbackTime(local(2026, 12, 14, 9), now, bh, rules({ taken })))).toBe("2026-12-14T09:17:00+02:00");
    expect(iso(repCallbackTime(local(2026, 12, 14, 9, 30), now, bh, rules({ taken })))).toBe("2026-12-14T09:30:00+02:00");
  });

  it("two reps: two customers on the same time, the third moves", () => {
    const taken = [local(2026, 12, 14, 9)];
    expect(iso(repCallbackTime(local(2026, 12, 14, 9), now, bh, rules({ taken, parallel: 2 })))).toBe("2026-12-14T09:00:00+02:00");
    const two = [...taken, local(2026, 12, 14, 9)];
    expect(iso(repCallbackTime(local(2026, 12, 14, 9), now, bh, rules({ taken: two, parallel: 2 })))).toBe("2026-12-14T09:05:00+02:00");
  });

  it("the day's last slot taken -> the next business day's opening", () => {
    const taken = [local(2026, 12, 14, 16, 55)];
    expect(iso(repCallbackTime(local(2026, 12, 14, 16, 55), now, bh, rules({ taken })))).toBe("2026-12-15T09:00:00+02:00");
  });
});
