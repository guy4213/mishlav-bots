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
  it("today -> booked at the same hour on the next business day, said in the closing (16.12 10:11: no 'מתאים?')", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, ctx({}));
    expect(r).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T14:00:00+02:00" });
    expect(r.say_he).toContain("מחר בשתיים");
  });

  it("today, and that hour tomorrow is taken long after: offered first", async () => {
    const busy = Array.from({ length: 8 }, (_, i) => local(12, 14, 14, i * 5));
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, ctx({ taken: busy }));
    expect(r).toMatchObject({ status: "alternative", reason: "next_day_only", scheduled_time: "2026-12-14T14:40:00+02:00" });
    expect(r.say_he).toMatch(/^נציג יכול לחזור מחר בשתיים וארבעים .*, זה מתאים\?$/); // the time in words, said as is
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

// The bot's own callbacks (Guy, 14.12): one line, one call at a time - never two customers promised the same minutes.
describe("the bot's callback time", () => {
  const booked: Date[] = [];
  const botCtx = (taken: Date[] | null | "fails"): ToolContext =>
    ({
      knowledge: { days: new Map(), general: "" },
      settings,
      now: () => NOW,
      botCallbacks: async () => {
        if (taken === "fails") throw new Error("Supabase down");
        return taken;
      },
    }) as unknown as ToolContext;
  const callback = async (input: R, c: ToolContext) => (await toolHandlers.schedule_callback(input as never, c)) as unknown as R;

  it("ten customers ask for 12:00: 12:00, 12:05 ... each told the real time; past half an hour it is offered first", async () => {
    booked.length = 0;
    const times: string[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await callback({ requested_time: "2026-12-14T12:00:00" }, botCtx(booked));
      expect(r).toMatchObject({ status: "accepted", closing: true });
      times.push(String(r.scheduled_time));
      booked.push(new Date(String(r.scheduled_time))); // bot_tool_event books it (bot_state.callback_at)
    }
    expect(times).toEqual(["00", "05", "10", "15", "20", "25", "30"].map((m) => `2026-12-14T12:${m}:00+02:00`));
    // the sentence says the time it was booked for, not the one asked for
    const second = await callback({ requested_time: "2026-12-14T12:00:00" }, botCtx([local(12, 14, 12)]));
    expect(second.say_he).toContain("שתים עשרה וחמש");
    // the 8th: 12:35 is more than half an hour off - offered to the customer, nothing booked yet
    const eighth = await callback({ requested_time: "2026-12-14T12:00:00" }, botCtx(booked));
    expect(eighth).toMatchObject({ status: "alternative", reason: "taken", scheduled_time: "2026-12-14T12:35:00+02:00" });
    expect(eighth.message_he).toContain("כבר קבועות שיחות אחרות");
    expect(eighth).not.toHaveProperty("closing");
    // they agree: the bot calls again with 12:35 - free, booked
    const agreed = await callback({ requested_time: "2026-12-14T12:35:00" }, botCtx(booked));
    expect(agreed).toMatchObject({ status: "accepted", scheduled_time: "2026-12-14T12:35:00+02:00" });
  });

  it("outside business hours: the alternative is already a free time", async () => {
    const r = await callback({ requested_time: "2026-12-13T20:00:00" }, botCtx([local(12, 14, 9)]));
    expect(r).toMatchObject({ status: "alternative", reason: "outside_business_hours", scheduled_time: "2026-12-14T09:05:00+02:00" });
  });

  it("the booked times can't be read: the time as asked (the call isn't stuck on it)", async () => {
    for (const c of [botCtx("fails"), botCtx(null)]) {
      const r = await callback({ requested_time: "2026-12-14T12:00:00" }, c);
      expect(r).toMatchObject({ status: "accepted", scheduled_time: "2026-12-14T12:00:00+02:00" });
    }
  });
});

// Guy, 16.12: no saying back - the time the bot heard is checked against the customer's exact words (ElevenLabs)
describe("the customer's time is checked against their exact words before it is booked", () => {
  const onCall = (rules: Partial<RepRules> | null, exactWords: string | null = "מחר באחת עשרה וחצי") =>
    ({ ...ctx(rules), sentDays: new Set<string>(), exactWords }) as ToolContext;

  it("other words than the bot's: not booked, the bot gets them once - then its next call is booked", async () => {
    const c = onCall({});
    const heard = { reason: "wants_human", requested_time: "2026-12-14T13:30:00", customer_said: "מחר באחת וחצי" };
    const first = await ask(heard, c);
    expect(first).toMatchObject({ ok: true, status: "check_time", when_he: "מחר באחת וחצי בצהריים", exact_words: "מחר באחת עשרה וחצי" });
    expect(first.message_he).toContain("«מחר באחת עשרה וחצי»");
    expect(first).not.toHaveProperty("closing");
    expect(first).not.toHaveProperty("say_he"); // nothing is said back to the customer
    const fixed = { ...heard, requested_time: "2026-12-14T11:30:00" };
    expect(await ask(fixed, c)).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T11:30:00+02:00" });
  });

  it("the same words as the bot understood them: booked at once", async () => {
    const c = onCall({});
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T11:30:00", customer_said: "מחר, באחת עשרה וחצי." }, c);
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:30:00+02:00" });
  });

  it("no exact words (no transcription on the call): booked as the bot heard it - never said back", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T11:00:00" }, onCall({}, null));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:00:00+02:00" });
  });

  it("a time the server proposed (outside business hours): ours - booked at once", async () => {
    const c = onCall({ taken: [local(12, 14, 9)] }, "כן, מתאים");
    const alt = await ask({ reason: "wants_human", requested_time: "2026-12-13T20:00:00" }, c);
    expect(alt).toMatchObject({ status: "alternative", scheduled_time: "2026-12-14T09:05:00+02:00" });
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-14T09:05:00" }, c)).toMatchObject({ status: "handed_to_rep" });
  });

  it("another course with a time: checked the same way, then noted (the call goes on)", async () => {
    const c = onCall({});
    const input = { reason: "course_interest", requested_time: "2026-12-14T11:00:00" };
    expect(await ask(input, c)).toMatchObject({ status: "check_time" });
    expect(await ask(input, c)).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:00:00+02:00" });
  });

  it("a callback from the bot: checked the same way", async () => {
    const c = { ...onCall(null), botCallbacks: async () => [] } as ToolContext;
    const input = { requested_time: "2026-12-14T11:00:00" };
    expect(await toolHandlers.schedule_callback(input as never, c)).toMatchObject({ status: "check_time" });
    expect(await toolHandlers.schedule_callback(input as never, c)).toMatchObject({ status: "accepted", closing: true });
  });
});
