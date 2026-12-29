import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findRepoRoot, formatLocalIso, fromLocal, loadSettings, noAnswerRetryTimes } from "../src";

// the real settings: business hours, holidays, half days and the retry list as they are in config/settings.yaml
const settings = loadSettings(join(findRepoRoot(__dirname), "config", "settings.yaml"));
const bh = settings.business_hours;
const TZ = bh.timezone;
const local = (y: number, m: number, d: number, h: number, mi = 0) => fromLocal(y, m, d, h, mi, TZ);
// the schedule's logic on a fixed list of every kind of rule (the real list changes with Mishlav's decisions)
const RULES = { midday: "13:00", no_answer_retry: [{ after_hours: 6 }, { business_days: 1 }, { business_days: 2 }] };
const retries = (failedAt: Date) => noAnswerRetryTimes(failedAt, bh, RULES).map((t) => formatLocalIso(t, TZ));

describe("no-answer retry schedule (streak 1, 2, 3)", () => {
  it("settings (Guy, 27.12 - new contacts every day, no pressing): 3 calls, gaps of 2 and 3 business days", () => {
    expect(settings.dialing.no_answer_retry).toEqual([{ business_days: 2 }, { business_days: 3 }]);
    expect(settings.dialing).toMatchObject({ no_answer_streak_max: 3, max_total_calls: 8, midday: "10:30", daily_retry_limit: 20, retry_every: 0 });
  });

  it("settings (Guy, 29.12 - no waiting for 13:00): a retry is due from the next opening", () => {
    const real = (at: Date) => noAnswerRetryTimes(at, bh, settings.dialing).map((t) => formatLocalIso(t, TZ));
    expect(real(local(2026, 12, 29, 10, 45))[0]).toBe("2026-12-31T09:00:00+02:00"); // Tuesday 10:45 -> Thursday's opening
  });

  it("a morning failure: the afternoons of the next business days", () => {
    expect(retries(local(2026, 11, 17, 10))).toEqual([ // Tuesday 10:00
      "2026-11-17T16:00:00+02:00", // 6 h later, the same day
      "2026-11-18T13:00:00+02:00",
      "2026-11-19T13:00:00+02:00",
    ]);
  });

  it("an afternoon failure: the mornings", () => {
    expect(retries(local(2026, 11, 17, 14))).toEqual([ // Tuesday 14:00 -> 19:00 is closed
      "2026-11-18T09:00:00+02:00",
      "2026-11-18T09:00:00+02:00",
      "2026-11-19T09:00:00+02:00",
    ]);
  });

  it("late in the day, and late in the morning", () => {
    expect(retries(local(2026, 11, 17, 16, 30))[0]).toBe("2026-11-18T09:00:00+02:00");
    expect(retries(local(2026, 11, 17, 12, 1))).toEqual([ // still morning: the afternoons
      "2026-11-18T09:00:00+02:00", // 18:01 is closed -> the next opening
      "2026-11-18T13:00:00+02:00",
      "2026-11-19T13:00:00+02:00",
    ]);
  });

  it("Thursday -> Sunday (no Friday / Saturday)", () => {
    expect(retries(local(2026, 11, 19, 10))).toEqual([
      "2026-11-19T16:00:00+02:00", // Thursday 16:00
      "2026-11-22T13:00:00+02:00",
      "2026-11-23T13:00:00+02:00",
    ]);
    expect(retries(local(2026, 11, 19, 15))).toEqual([
      "2026-11-22T09:00:00+02:00",
      "2026-11-22T09:00:00+02:00",
      "2026-11-23T09:00:00+02:00",
    ]);
  });

  it("before Pesach: the erev-chag half day has no afternoon, the holiday is skipped", () => {
    // Tue 20.4.2027 morning; Wed 21.4 closes at 13:00 (half day), Thu 22.4 is Pesach
    expect(retries(local(2027, 4, 20, 10))).toEqual([
      "2027-04-20T16:00:00+03:00", // Tuesday 16:00
      "2027-04-25T09:00:00+03:00", // the half day's afternoon -> the next business day's morning
      "2027-04-25T13:00:00+03:00", // 2 business days = Wed 21, Sun 25
    ]);
    // a failure on the half day itself: 16:00 is closed, Thursday is the holiday
    expect(retries(local(2027, 4, 21, 11))).toEqual([
      "2027-04-25T09:00:00+03:00", // 17:00 - the half day closed at 13:00, Thursday is the holiday
      "2027-04-25T13:00:00+03:00",
      "2027-04-26T13:00:00+03:00",
    ]);
  });

  it("across the switch to summer time (Fri 26.3.2027)", () => {
    expect(retries(local(2027, 3, 25, 15))).toEqual([
      "2027-03-28T09:00:00+03:00",
      "2027-03-28T09:00:00+03:00",
      "2027-03-29T09:00:00+03:00",
    ]);
  });

  it("a call outside business hours (dialed by hand at night) -> the next opening", () => {
    expect(retries(local(2026, 11, 17, 21))[0]).toBe("2026-11-18T09:00:00+02:00");
  });
});
