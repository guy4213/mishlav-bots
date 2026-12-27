import { join } from "node:path";
import { findRepoRoot, fromLocal, loadSettings } from "@mishlav/shared";
import { describe, expect, it } from "vitest";
import type { ContactRecord } from "../src/contacts";
import { dayLabel, reportCounts, reportDay, runDailyReport, sendReportTest } from "../src/daily-report";
import type { LinkTemplateValues } from "../src/whatsapp";

const settings = loadSettings(join(findRepoRoot(__dirname), "config", "settings.yaml"));
const bh = settings.business_hours;
const at = (y: number, m: number, d: number, h: number, mi = 0) => fromLocal(y, m, d, h, mi, bh.timezone);
const day = (t: Date) => {
  const d = reportDay(t, bh, "08:00");
  return d && `${d.year}-${d.month}-${d.day}`;
};

const contact = (id: string, bot_status: string, ever_answered: boolean) =>
  ({ gold_record_id: id, full_name: id, bot_state: { bot_status, ever_answered } }) as unknown as ContactRecord;

describe("the morning report (Guy, 26.12)", () => {
  it("which day: the business day before, from 08:00 on a business day only", () => {
    expect(day(at(2026, 12, 29, 8, 0))).toBe("2026-12-28"); // Tuesday 08:00 -> Monday
    expect(day(at(2026, 12, 29, 7, 59))).toBeNull(); // too early
    expect(day(at(2026, 12, 27, 9))).toBe("2026-12-24"); // Sunday -> Thursday
    expect(day(at(2026, 12, 26, 9))).toBeNull(); // Saturday: nothing
    expect(day(at(2027, 4, 25, 9))).toBe("2027-4-21"); // after Pesach (Thu 22.4) -> the half day before it
    expect(dayLabel({ year: 2026, month: 12, day: 24 })).toBe("חמישי 24.12");
  });

  it("the numbers, by where each contact stands now", () => {
    expect(
      reportCounts([
        contact("a", "link_sent", true),
        contact("b", "queued", false),
        contact("c", "hot_lead", true),
        contact("d", "do_not_call", true),
        contact("e", "not_interested", true),
      ]),
    ).toEqual({ contacts: 5, answered: 4, links: 1, rep: 1, removed: 2 });
  });

  const setup = (o: { ids?: string[]; phones?: string | null; claimed?: boolean; now?: Date; template?: string } = {}) => {
    const sent: { to: string; values: LinkTemplateValues }[] = [];
    const finished: unknown[] = [];
    const asked: unknown[] = [];
    const deps = {
      admin: {
        activityIds: async (from: Date | null, to: Date | null) => {
          asked.push([from?.toISOString(), to?.toISOString()]);
          return o.ids ?? ["a", "b"];
        },
        contactsExport: async ({ ids }: { ids?: string[] }) => (ids ?? []).map((id) => contact(id, id === "a" ? "link_sent" : "queued", id === "a")),
        adminSettings: async () => ({ report_phones: o.phones === undefined ? "+972509093117,+972500000000" : o.phones }) as never,
      },
      reports: {
        claimReport: async () => o.claimed ?? true,
        finishReport: async (d: string, r: unknown) => void finished.push([d, r]),
        saveReportFile: async (name: string) => `https://storage.example/${name}?token=x`,
      },
      whatsapp: {
        provider: "fake",
        live: true,
        sendLink: async (to: string, values: LinkTemplateValues) => {
          sent.push({ to, values });
          return { ok: true as const, provider: "fake", sent: true };
        },
      },
      bh,
      template: o.template ?? "mishlav_daily_report",
      sendAt: "08:00",
      xlsx: async () => Buffer.from("x"),
      now: () => o.now ?? at(2026, 12, 27, 8, 5), // Sunday morning
      log: () => {},
    };
    return { deps, sent, finished, asked };
  };

  it("sends Thursday's contacts on Sunday at 08:00: the summary, and the Excel attached, to every phone", async () => {
    const { deps, sent, finished, asked } = setup();
    expect(await runDailyReport(deps)).toBe("sent");
    // Thursday in Israel, midnight to midnight
    expect(asked).toEqual([["2026-12-23T22:00:00.000Z", "2026-12-24T22:00:00.000Z"]]);
    expect(sent.map((s) => s.to)).toEqual(["+972509093117", "+972500000000"]);
    expect(sent[0]!.values).toEqual({
      template: "mishlav_daily_report",
      body: ["חמישי 24.12", "2", "1", "1", "0", "0"],
      document: { url: "https://storage.example/bot-2026-12-24.xlsx?token=x", filename: "bot-2026-12-24.xlsx" },
    });
    expect(finished).toEqual([["2026-12-24", { contacts: 2, sent_to: 2, error: null }]]);
  });

  it("a test from the settings: now, to the admin only, also on a day without activity; not the day's report", async () => {
    const t = setup({ ids: [], now: at(2026, 12, 27, 7, 0) }); // before 08:00 too
    // today's calls so far (Sunday 27.12), not the last business day's (Guy, 27.12)
    expect(await sendReportTest(t.deps, "+972500000000")).toEqual({ day: "ראשון 27.12", contacts: 0 });
    expect(t.sent).toEqual([{ to: "+972500000000", values: { template: "mishlav_daily_report", body: ["ראשון 27.12", "0", "0", "0", "0", "0"], document: { url: "https://storage.example/bot-2026-12-27-test.xlsx?token=x", filename: "bot-2026-12-27-test.xlsx" } } }]);
    expect(t.finished).toEqual([]);
    await expect(sendReportTest(setup({ template: "" }).deps, "+972500000000")).rejects.toThrow("report_template");
    // on a day off (Saturday): the last business day
    const sat = setup({ ids: [], now: at(2026, 12, 26, 9, 0) });
    expect(await sendReportTest(sat.deps, "+972500000000")).toEqual({ day: "חמישי 24.12", contacts: 0 });
  });

  it("never an empty message, never twice, nothing before it is set up", async () => {
    const empty = setup({ ids: [] });
    expect(await runDailyReport(empty.deps)).toBe("empty");
    expect(empty.sent).toEqual([]);
    expect(empty.finished).toEqual([["2026-12-24", { contacts: 0, sent_to: 0, error: null }]]);

    const taken = setup({ claimed: false }); // another server (or before a restart) already has the day
    expect(await runDailyReport(taken.deps)).toBe("taken");
    expect(taken.sent).toEqual([]);

    expect(await runDailyReport(setup({ template: "" }).deps)).toBe("no_template");
    expect(await runDailyReport(setup({ phones: null }).deps)).toBe("no_phones");
    expect(await runDailyReport(setup({ now: at(2026, 12, 26, 10) }).deps)).toBe("not_due"); // Saturday
  });
});
