import { describe, expect, it } from "vitest";
import { loadKnowledge } from "../src/knowledge";
import { type ToolContext, toolHandlers } from "../src/tools/handlers";
import type { LinkTemplateValues, WhatsAppSender } from "../src/whatsapp";
import { FIXED_NOW, testConfig } from "./helpers";

const ZOOM = "2027-02-21-zoom";
const HOTEL = "2027-05-17-hotel";

class FakeWa implements WhatsAppSender {
  readonly provider = "fake";
  readonly live = true;
  sent: string[] = [];
  async sendLink(_to: string, v: LinkTemplateValues) {
    this.sent.push(String(v.buttonPayload));
    return { ok: true as const, provider: this.provider, sent: true };
  }
}

/** One call: the days chosen are kept in its set (the route keeps one per call). */
function call() {
  const config = testConfig();
  const wa = new FakeWa();
  const ctx: ToolContext = {
    knowledge: loadKnowledge(config.knowledgeDir, config.offlineDaysDir),
    settings: config.settings,
    now: () => FIXED_NOW,
    whatsapp: wa,
    recipient: "+972501234567",
    sentDays: new Set(),
  };
  ctx.settings.whatsapp.url_prefix = "https://example.com/mishlav/purchase/"; // the test days' links
  return { ctx, wa };
}

// 11.12 (שירה): "תרצי להירשם ליום עיון נוסף?" before any day was chosen, and "ככה את משלימה את כל ההשתלמות" on one day.
// The server keeps the days chosen; its answer names the sentence for that point.
describe("the call's stages: days chosen, days closed", () => {
  it("one day: the 'יום נוסף' sentence with that day; a second day: 'ימים סגורים' with both, and the days are closed", () => {
    const { ctx } = call();
    expect(toolHandlers.choose_day({ day_id: ZOOM }, ctx)).toMatchObject({
      ok: true,
      status: "day_chosen",
      sentence: "יום נוסף",
      chosen_he: "יום העיון בזום בפברואר",
    });
    const two = toolHandlers.choose_day({ day_id: HOTEL }, ctx);
    expect(two).toMatchObject({
      ok: true,
      status: "days_closed",
      days_closed: true,
      sentence: "ימים סגורים",
      chosen_he: "יום העיון בזום בפברואר, ויום העיון הפרונטלי במאי", // as Eden wrote it
    });
    // the same day again (a "הלו"): no sentence again
    expect(toolHandlers.choose_day({ day_id: HOTEL }, ctx)).toMatchObject({ ok: true, status: "already_chosen" });
  });

  it("no other day: close_days asks who pays; before any day it refuses", () => {
    const { ctx } = call();
    expect(toolHandlers.close_days({}, ctx)).toMatchObject({ ok: false, error: "no_day_chosen" });
    toolHandlers.choose_day({ day_id: ZOOM }, ctx);
    expect(toolHandlers.close_days({}, ctx)).toMatchObject({
      ok: true,
      status: "days_closed",
      days_closed: true,
      say_he: "ההרשמה תתבצע באופן פרטי או דרך החברה?",
    });
  });

  it("a link or the company form before the days are closed: nothing goes, and the bot is told where it stands", async () => {
    const { ctx, wa } = call();
    const link = { day_id: ZOOM, registration: "private" as const };
    expect(await toolHandlers.send_purchase_link(link, ctx)).toMatchObject({ ok: false, error: "no_day_chosen" });
    toolHandlers.choose_day({ day_id: ZOOM }, ctx);
    expect(await toolHandlers.send_purchase_link(link, ctx)).toMatchObject({ ok: false, error: "days_not_closed" });
    expect(await toolHandlers.send_company_form({ day_id: ZOOM }, ctx)).toMatchObject({ ok: false, error: "days_not_closed" });
    expect(wa.sent).toEqual([]);
    toolHandlers.close_days({}, ctx);
    expect(await toolHandlers.send_purchase_link(link, ctx)).toMatchObject({ ok: true, status: "sent" });
    expect(wa.sent).toEqual([ZOOM]);
  });

  it("the links go to the days the customer chose, not to the ones the bot passed", async () => {
    const { ctx, wa } = call();
    toolHandlers.choose_day({ day_id: ZOOM }, ctx);
    toolHandlers.choose_day({ day_id: HOTEL }, ctx);
    const r = await toolHandlers.send_purchase_link({ day_id: HOTEL, registration: "private" }, ctx); // more_day_ids forgotten
    expect(r).toMatchObject({ ok: true, status: "sent", day_ids: [ZOOM, HOTEL] });
    expect(wa.sent).toEqual([ZOOM, HOTEL]);
  });

  it("changed their mind ('לא פברואר, עדיף מאי'): the new day replaces the old, still one day", () => {
    const { ctx } = call();
    toolHandlers.choose_day({ day_id: ZOOM }, ctx);
    expect(toolHandlers.choose_day({ day_id: HOTEL, instead_of_day_id: ZOOM }, ctx)).toMatchObject({
      status: "day_chosen",
      sentence: "יום נוסף",
      chosen_he: "יום העיון הפרונטלי במאי",
    });
  });

  it("already registered: that day counts, no link for it; no other day -> nothing to send", async () => {
    const { ctx, wa } = call();
    expect(toolHandlers.choose_day({ day_id: ZOOM, already_registered: true }, ctx)).toMatchObject({
      status: "already_registered",
      already_registered: true,
      sentence: "יום נוסף",
    });
    expect(toolHandlers.close_days({}, ctx)).toMatchObject({ ok: false, error: "only_registered", message_he: expect.stringContaining("already_registered") });
    expect(toolHandlers.choose_day({ day_id: HOTEL }, ctx)).toMatchObject({ status: "days_closed", sentence: "ימים סגורים" });
    const r = await toolHandlers.send_purchase_link({ day_id: ZOOM, more_day_ids: [HOTEL], registration: "private" }, ctx);
    expect(r).toMatchObject({ ok: true, day_ids: [HOTEL] });
    expect(wa.sent).toEqual([HOTEL]); // not the day they already have
  });

  it("a day closed for registration is said at once, not at the link", () => {
    const { ctx } = call();
    ctx.knowledge.days.set(ZOOM, { ...ctx.knowledge.days.get(ZOOM)!, open_for_registration: false });
    expect(toolHandlers.choose_day({ day_id: ZOOM }, ctx)).toMatchObject({ ok: false, error: "registration_closed" });
  });
});
