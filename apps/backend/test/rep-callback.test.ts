// Rep callbacks (Guy, 13.12): from the next business day (an admin switch), never two customers on the same minutes,
// and "another course" no longer closes the call - the customer can still register for a study day.
import { join } from "node:path";
import { findRepoRoot, fromLocal, loadSettings, type RepRules } from "@mishlav/shared";
import { describe, expect, it } from "vitest";
import { toolHandlers, type ToolContext } from "../src/tools/handlers";

const settings = loadSettings(join(findRepoRoot(), "config", "settings.yaml"));
const TZ = settings.business_hours.timezone;
const local = (m: number, d: number, h: number, mi = 0) => fromLocal(2026, m, d, h, mi, TZ);
const NOW = local(12, 13, 11); // Sunday 11:00

const ctx = (rules: Partial<RepRules> | null): ToolContext =>
  ({
    knowledge: { days: new Map(), general: "" },
    settings,
    now: () => NOW,
    repRules: async () => (rules ? { nextDayOnly: true, slotMinutes: 5, parallel: 1, taken: [], ...rules } : null),
  }) as unknown as ToolContext;

type R = Record<string, unknown>;
const ask = async (input: R, c: ToolContext) => (await toolHandlers.request_human(input as never, c)) as unknown as R;

describe("a rep's callback time", () => {
  it("today -> the same hour on the next business day, offered to the customer first", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, ctx({}));
    expect(r).toMatchObject({ status: "alternative", reason: "next_day_only", scheduled_time: "2026-12-14T14:00:00+02:00" });
    expect(r.message_he).toContain("רק מיום העסקים הבא");
    expect(r).not.toHaveProperty("closing");
  });

  it("tomorrow at a free time: booked, the sentence says when", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({}));
    expect(r).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T14:00:00+02:00" });
  });

  it("the time is taken: a few minutes later is just booked; much later is offered", async () => {
    const taken = [local(12, 14, 14)];
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({ taken }));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T14:05:00+02:00" });
    expect(r.say_he).toContain("שתיים וחמש");
    const busy = Array.from({ length: 8 }, (_, i) => local(12, 14, 14, i * 5));
    const far = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({ taken: busy }));
    expect(far).toMatchObject({ status: "alternative", reason: "taken", scheduled_time: "2026-12-14T14:40:00+02:00" });
  });

  it("outside business hours: the alternative already keeps the rep rules", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T20:00:00" }, ctx({ taken: [local(12, 14, 9)] }));
    expect(r).toMatchObject({ status: "alternative", reason: "outside_business_hours", scheduled_time: "2026-12-14T09:05:00+02:00" });
  });

  it("asap: the first free time is noted, the sentence stays 'בהקדם'", async () => {
    const r = await ask({ reason: "discount_request", asap: true }, ctx({ taken: [local(12, 14, 9)] }));
    expect(r).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T09:05:00+02:00" });
    expect(r.say_he).toContain("בהקדם");
  });

  it("the rule off: today is fine", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, ctx({ nextDayOnly: false }));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-13T14:00:00+02:00" });
  });

  it("no rules (no Supabase): the time as asked, asap without a time", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, ctx(null));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-13T14:00:00+02:00" });
    expect(await ask({ reason: "wants_human", asap: true }, ctx(null))).not.toHaveProperty("scheduled_time");
  });
});

describe("another course: the rep calls back, the call goes on (16:06 call, 13.12)", () => {
  it("'register me, and a rep should call me tomorrow at 2': noted with the time, the call isn't closed", async () => {
    const r = await ask({ reason: "course_interest", requested_time: "2026-12-14T14:00:00" }, ctx({ taken: [local(12, 14, 14)] }));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T14:05:00+02:00" });
    expect(r).not.toHaveProperty("closing");
    expect(r).not.toHaveProperty("say_he");
    expect(r.message_he).toContain("להמשיך ברישום");
  });

  it("no time given: never asks when, the first free time is noted", async () => {
    const r = await ask({ reason: "course_interest" }, ctx({}));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T09:00:00+02:00" });
    expect(r).not.toHaveProperty("closing");
  });
});
