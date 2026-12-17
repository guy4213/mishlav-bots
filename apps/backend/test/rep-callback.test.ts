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
  it("today ('עוד 10 דקות'): not booked - the caller is asked when tomorrow or another day suits (Guy, 16.12)", async () => {
    const c = { ...ctx({}), sentDays: new Set<string>() } as ToolContext;
    const r = await ask({ reason: "wants_human", in_minutes: 10 }, c);
    expect(r).toMatchObject({ status: "ask_another_day", say_he: "נציג חוזר רק מיום העסקים הבא. מתי נוח שיחזור – מחר, או ביום אחר?" });
    expect(r).not.toHaveProperty("scheduled_time");
    // they say tomorrow at 15:00: booked
    const ok = await ask({ reason: "wants_human", requested_time: "2026-12-14T15:00:00" }, c);
    expect(ok).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T15:00:00+02:00" });
  });

  it("today again after being asked: that hour on the next business day, the closing says why", async () => {
    const c = { ...ctx({}), sentDays: new Set<string>() } as ToolContext;
    await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, c);
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, c);
    expect(r).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T14:00:00+02:00" });
    expect(r.say_he).toMatch(/^מעולה, נציג יחזור מחר בשתיים .*, כמו שסיכמנו\./); // the next business day was said already
  });

  it("a day without an hour ('ביום ראשון'): not booked, the caller is asked the hour (16.12: 09:00 was made up)", async () => {
    const c = { ...ctx({}), sentDays: new Set<string>() } as ToolContext;
    const r = await ask({ reason: "pay_via_rep", day_only: "2026-12-20" }, c);
    expect(r).toMatchObject({ status: "ask_hour" });
    expect(r.say_he).toMatch(/^באיזו שעה נוח שנציג יחזור ביום ראשון, 20 בדצמבר\?$/);
    expect(r).not.toHaveProperty("scheduled_time");
    expect((await ask({ reason: "pay_via_rep", day_only: "2026-12-14" }, c)).say_he).toBe("באיזו שעה נוח שנציג יחזור מחר?");
    // today: from the next business day first
    expect(await ask({ reason: "pay_via_rep", day_only: "2026-12-13" }, c)).toMatchObject({ status: "ask_another_day" });
  });

  it("tomorrow asked for itself: no 'from the next business day'", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({}));
    expect(r.say_he).toMatch(/^מעולה, נציג יחזור מחר בשתיים/);
  });

  it("today again, and that hour tomorrow is taken: offered first, said as taken", async () => {
    const c = { ...ctx({ taken: [local(12, 14, 14)] }), sentDays: new Set<string>() } as ToolContext;
    await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, c); // asked for another day first
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-13T14:00:00" }, c);
    expect(r).toMatchObject({ status: "alternative", reason: "taken", scheduled_time: "2026-12-14T14:05:00+02:00" });
    expect(r.say_he).toMatch(/^השעה הזאת תפוסה, אז אפשר להזיז: נציג יחזור מחר בשתיים וחמש .*\. זה מתאים\?$/); // in words, said as is
  });

  it("tomorrow at a free time: booked, the sentence says when", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({}));
    expect(r).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T14:00:00+02:00" });
  });

  it("the time is taken, even by five minutes: offered first (Guy, 16.12); agreed - booked", async () => {
    const taken = [local(12, 14, 14)];
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({ taken }));
    expect(r).toMatchObject({ status: "alternative", reason: "taken", scheduled_time: "2026-12-14T14:05:00+02:00" });
    const agreed = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:05:00" }, ctx({ taken }));
    expect(agreed).toMatchObject({ status: "handed_to_rep", closing: true, scheduled_time: "2026-12-14T14:05:00+02:00" });
    expect(agreed.say_he).toContain("שתיים וחמש");
    const busy = Array.from({ length: 8 }, (_, i) => local(12, 14, 14, i * 5));
    const far = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:00:00" }, ctx({ taken: busy }));
    expect(far).toMatchObject({ status: "alternative", reason: "taken", scheduled_time: "2026-12-14T14:40:00+02:00" });
  });

  it("outside business hours: the reps' days and hours first (Guy, 16.12); again - the alternative keeps the rep rules", async () => {
    const c = { ...ctx({ taken: [local(12, 15, 9)] }), sentDays: new Set<string>() } as ToolContext;
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T20:00:00" }, c);
    expect(r).toMatchObject({ status: "ask_within_hours" });
    expect(r.say_he).toBe("הנציגים עובדים בימים ראשון עד חמישי, מתשע בבוקר עד חמש אחר הצהריים. מתי נוח שיחזרו?");
    expect(r).not.toHaveProperty("scheduled_time");
    const again = await ask({ reason: "wants_human", requested_time: "2026-12-14T20:00:00" }, c);
    expect(again).toMatchObject({ status: "alternative", reason: "outside_business_hours", scheduled_time: "2026-12-15T09:05:00+02:00" });
  });

  it("Friday: the reps' days and hours, not booked on its own (16.12: the bot said Friday was fine)", async () => {
    const c = { ...ctx({}), sentDays: new Set<string>() } as ToolContext;
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-18T14:00:00" }, c)).toMatchObject({ status: "ask_within_hours" });
    const day = { ...ctx({}), sentDays: new Set<string>() } as ToolContext;
    expect(await ask({ reason: "wants_human", day_only: "2026-12-18" }, day)).toMatchObject({ status: "ask_within_hours" });
  });

  it("today after closing time ('עוד 5 דקות' at 17:43): asked for another day, not moved to tomorrow at 9:00", async () => {
    const late = { ...ctx({}), now: () => local(12, 13, 17, 43), sentDays: new Set<string>() } as ToolContext;
    expect(await ask({ reason: "wants_human", in_minutes: 5 }, late)).toMatchObject({ status: "ask_another_day" });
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

  it("12:00 is taken: offered 12:05 first, said as taken (Guy, 16.12); agreed - booked", async () => {
    const r = await callback({ requested_time: "2026-12-14T12:00:00" }, botCtx([local(12, 14, 12)]));
    expect(r).toMatchObject({ status: "alternative", reason: "taken", scheduled_time: "2026-12-14T12:05:00+02:00" });
    expect(r.say_he).toMatch(/^השעה הזאת תפוסה, אז אפשר להזיז: נדבר מחר בשתים עשרה וחמש .*\. זה מתאים\?$/);
    expect(r).not.toHaveProperty("closing");
    const agreed = await callback({ requested_time: "2026-12-14T12:05:00" }, botCtx([local(12, 14, 12)]));
    expect(agreed).toMatchObject({ status: "accepted", closing: true, scheduled_time: "2026-12-14T12:05:00+02:00" });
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

  it("other words, and the bot sends the same time again: the caller confirms it in our words (17.12: 12:30 booked as 2:30)", async () => {
    const c = onCall({}, "עשרה מטר וחצי.");
    const heard = { reason: "wants_human", requested_time: "2026-12-14T14:30:00", customer_said: "אני אשתדל מ-2:30." };
    expect(await ask(heard, c)).toMatchObject({ status: "check_time" });
    const again = await ask(heard, c);
    expect(again).toMatchObject({ status: "confirm_time", say_he: "רק לוודא – מחר בשתיים וחצי בצהריים, נכון?" });
    expect(again).not.toHaveProperty("scheduled_time");
    // "לא, שתים עשרה וחצי": that time is booked
    const other = { ...onCall({}, "עשרה מטר וחצי."), sentDays: c.sentDays } as ToolContext;
    expect(await ask({ ...heard, requested_time: "2026-12-14T12:30:00", customer_said: "לא, שתים עשרה וחצי" }, other)).toMatchObject({
      status: "handed_to_rep",
      scheduled_time: "2026-12-14T12:30:00+02:00",
    });
  });

  it("ElevenLabs heard one clear time ('12:30'), the bot another (2:30): ElevenLabs' time is booked at once", async () => {
    const c = onCall({}, "תחזרו אליי בבקשה ב-12:30 בצהריים מחר.");
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T14:30:00", customer_said: "ב-2:30" }, c);
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T12:30:00+02:00", requested_time: "2026-12-14T12:30:00+02:00" });
    // "ב-2:30": 14:30 (in business hours), not 02:30; two times in the words: no fix, checked as before
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-14T11:00:00" }, onCall({}, "מחר ב-2:30"))).toMatchObject({ scheduled_time: "2026-12-14T14:30:00+02:00" });
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-14T11:00:00", customer_said: "x" }, onCall({}, "בין 12:00 ל-14:00"))).toMatchObject({ status: "check_time" });
  });

  it("confirmed ('כן'): the same time is booked", async () => {
    const c = onCall({}, "עשרה מטר וחצי.");
    const heard = { reason: "wants_human", requested_time: "2026-12-14T14:30:00", customer_said: "מ-2:30" };
    await ask(heard, c);
    await ask(heard, c);
    expect(await ask(heard, c)).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T14:30:00+02:00" });
  });

  it("the same words as the bot understood them: booked at once", async () => {
    const c = onCall({});
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T11:30:00", customer_said: "מחר, באחת עשרה וחצי." }, c);
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:30:00+02:00" });
  });

  it("other words, but the same hour in digits: booked at once (16.12 15:54: asking again only added a delay)", async () => {
    const c = onCall({}, "אה, בואי נעשה מחר ב-11:30 בבוקר, זה אפשרי?");
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T11:30:00", customer_said: "בואנה, מחר ב-11:30" }, c);
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:30:00+02:00" });
    // afternoon, said "4:30": the same hour too; "1:30" is not 11:30
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-14T16:30:00", customer_said: "x" }, onCall({}, "מחר ב-4:30"))).toMatchObject({ status: "handed_to_rep" });
    // "1:30" is not 11:30: ElevenLabs' time wins (13:30, in business hours)
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-14T11:30:00", customer_said: "x" }, onCall({}, "מחר ב-1:30"))).toMatchObject({ scheduled_time: "2026-12-14T13:30:00+02:00" });
  });

  it("no exact words (no transcription on the call): booked as the bot heard it - never said back", async () => {
    const r = await ask({ reason: "wants_human", requested_time: "2026-12-14T11:00:00" }, onCall({}, null));
    expect(r).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:00:00+02:00" });
  });

  it("a time the server proposed (outside business hours): ours - booked at once", async () => {
    const c = onCall({ taken: [local(12, 15, 9)] }, "כן, מתאים");
    c.sentDays?.add("#rep-asked-hours"); // the reps' hours were said already
    const alt = await ask({ reason: "wants_human", requested_time: "2026-12-14T20:00:00" }, c);
    expect(alt).toMatchObject({ status: "alternative", scheduled_time: "2026-12-15T09:05:00+02:00" });
    expect(await ask({ reason: "wants_human", requested_time: "2026-12-15T09:05:00" }, c)).toMatchObject({ status: "handed_to_rep" });
  });

  it("another course with a time: checked the same way, then noted (the call goes on)", async () => {
    const c = onCall({});
    const input = { reason: "course_interest", requested_time: "2026-12-14T11:00:00" };
    expect(await ask(input, c)).toMatchObject({ status: "check_time" });
    expect(await ask(input, c)).toMatchObject({ status: "confirm_time" });
    expect(await ask(input, c)).toMatchObject({ status: "handed_to_rep", scheduled_time: "2026-12-14T11:00:00+02:00" });
  });

  it("a callback from the bot: checked the same way", async () => {
    const c = { ...onCall(null), botCallbacks: async () => [] } as ToolContext;
    const input = { requested_time: "2026-12-14T11:00:00" };
    expect(await toolHandlers.schedule_callback(input as never, c)).toMatchObject({ status: "check_time" });
    expect(await toolHandlers.schedule_callback(input as never, c)).toMatchObject({ status: "confirm_time" });
    expect(await toolHandlers.schedule_callback(input as never, c)).toMatchObject({ status: "accepted", closing: true });
  });
});
