import { join } from "node:path";
import { findRepoRoot } from "@mishlav/shared";
import { describe, expect, it } from "vitest";
import { loadKnowledge } from "../src/knowledge";
import { contactEvent, oneTime } from "../src/routes/tools";
import { CATALOG_SENT, REP_REQUESTED, toolHandlers, type ToolContext } from "../src/tools/handlers";
import {
  docTemplateValues,
  type LinkTemplateValues,
  linkTemplateValues,
  TexterWhatsApp,
  type WhatsAppSender,
  whatsappSenderFromEnv,
} from "../src/whatsapp";
import { testConfig } from "./helpers";

const root = findRepoRoot(__dirname);
const kb = loadKnowledge(join(root, "config", "knowledge"), join(root, "tests", "fixtures", "days"));
const PREFIX = "https://example.com/mishlav/purchase/";
const zoom = kb.days.get("2027-02-21-zoom")!;
const hotel = kb.days.get("2027-05-17-hotel")!;

describe("the WhatsApp template's values", () => {
  it("{{1}} first name, {{2}} the topic, {{3}} dates · Zoom/place · hours · price; the button gets the end of the link", () => {
    expect(linkTemplateValues(zoom, "גיא", PREFIX)).toEqual({
      body: ["גיא", "דיני עבודה ומס הכנסה", `21–22.2.2027 · בזום · ${zoom.start}–${zoom.end} בכל מפגש · 370 ₪ כולל מע"מ`],
      buttonPayload: "2027-02-21-zoom",
    });
    const h = linkTemplateValues(hotel, null, PREFIX)!;
    expect(h.body[0]).toBe("שלום"); // no name: "היי שלום, תודה על השיחה!"
    expect(h.body[2]).toBe(`17.5.2027 · מלון דן פנורמה, תל אביב · ${hotel.start}–${hotel.end} · 790 ₪ כולל מע"מ`);
    expect(linkTemplateValues(zoom, "x", "https://other.example/")).toBeNull(); // the button's prefix must match
  });

  it("no line breaks or tabs in a value (WhatsApp refuses them)", () => {
    expect(linkTemplateValues({ ...zoom, title: "שורה\nשנייה\tו  רווחים" }, "גיא", PREFIX)!.body[1]).toBe("שורה שנייה ו רווחים");
  });
});

describe("Texter", () => {
  const values: LinkTemplateValues = { body: ["גיא", "דיני עבודה", "21–22.2.2027"], buttonPayload: "slug-2021-07-26/" };

  it("sends the approved template: name, language, body values, the URL button's payload, bearer token", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response(JSON.stringify({ success: true, messageId: "m1", text: "..." }));
    }) as unknown as typeof fetch;
    const t = new TexterWhatsApp({ project: "mishlav", token: "tok", template: "mishlav_purchase_link", language: "he", fetchImpl, log: () => {} });
    expect(await t.sendLink("+972534271418", values)).toEqual({ ok: true, provider: "texter", sent: true });
    expect(sent[0]!.url).toBe("https://mishlav.texterchat.com/server/api/v2/whatsapp/templates/send");
    expect((sent[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      templateName: "mishlav_purchase_link",
      to: "+972534271418",
      language: "he",
      body: ["גיא", "דיני עבודה", "21–22.2.2027"],
      buttons: [{ type: "url", payload: "slug-2021-07-26/" }],
    });
  });

  it("HTTP 200 with success:false (e.g. unsubscribed) is a failure; so is an HTTP error", async () => {
    const reply = (r: Response) => (async () => r) as unknown as typeof fetch;
    const opts = { project: "p", token: "t", template: "x", language: "he", log: () => {} };
    const skipped = new TexterWhatsApp({ ...opts, fetchImpl: reply(new Response(JSON.stringify({ success: false, error: "Recipient unsubscribed" }))) });
    expect(await skipped.sendLink("+972501234567", values)).toEqual({ ok: false, provider: "texter", error: "Recipient unsubscribed" });
    const bad = new TexterWhatsApp({ ...opts, fetchImpl: reply(new Response(JSON.stringify({ error: 'Template "x" not found' }), { status: 400 })) });
    expect(await bad.sendLink("+972501234567", values)).toMatchObject({ ok: false, error: 'Template "x" not found' });
  });

  it("the morning report: the Excel goes in the template's document header", async () => {
    let sentBody: unknown;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sentBody = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ success: true }));
    }) as unknown as typeof fetch;
    const t = new TexterWhatsApp({ project: "p", token: "t", template: "x", language: "he", fetchImpl, log: () => {} });
    await t.sendLink("+972501234567", { template: "mishlav_daily_report", body: ["חמישי 24.12", "2"], document: { url: "https://s/bot.xlsx?token=1", filename: "bot.xlsx" } });
    expect(sentBody).toMatchObject({ templateName: "mishlav_daily_report", header: { type: "document", url: "https://s/bot.xlsx?token=1", filename: "bot.xlsx" } });
  });

  it("Texter slow to answer: as sent, not failed (8.12 19:34: 'failed' and the list arrived); its late answer is logged", async () => {
    const logs: string[] = [];
    const later = (r: Response, ms: number) => (async () => new Promise<Response>((ok) => setTimeout(() => ok(r), ms))) as unknown as typeof fetch;
    const opts = { project: "p", token: "t", template: "x", language: "he", timeoutMs: 30, log: (t: string) => logs.push(t) };
    const slow = new TexterWhatsApp({ ...opts, fetchImpl: later(new Response(JSON.stringify({ success: true })), 80) });
    expect(await slow.sendLink("+972501234567", values)).toEqual({ ok: true, provider: "texter", sent: true });
    expect(logs[0]).toContain("texter slow");
    await new Promise((r) => setTimeout(r, 100));
    expect(logs[1]).toContain("sent via texter");
    // a refusal in time is still a failure (Ofer, unsubscribed: 1-2 s)
    const refused = new TexterWhatsApp({ ...opts, fetchImpl: later(new Response(JSON.stringify({ success: false, error: "Recipient unsubscribed" })), 5) });
    expect(await refused.sendLink("+972501234567", values)).toMatchObject({ ok: false, error: "Recipient unsubscribed" });
  });

  it("from the environment: project + token (a full address is fine); otherwise log only - never an SMS", () => {
    const tpl = { template: "mishlav_purchase_link", language: "he" };
    expect(whatsappSenderFromEnv({}, tpl).live).toBe(false); // log only: nothing is sent
    expect(whatsappSenderFromEnv({ TEXTER_PROJECT: "mishlav" }, tpl).live).toBe(false);
    const t = whatsappSenderFromEnv({ TEXTER_PROJECT: "https://mishlav.texterchat.com/", TEXTER_API_TOKEN: "t" }, tpl) as TexterWhatsApp;
    expect(t.url).toBe("https://mishlav.texterchat.com/server/api/v2/whatsapp/templates/send");
  });
});

describe("send_purchase_link on WhatsApp", () => {
  class FakeWa implements WhatsAppSender {
    readonly provider = "fake-wa";
    readonly live = true;
    sent: [string, LinkTemplateValues][] = [];
    fail = false;
    async sendLink(to: string, v: LinkTemplateValues) {
      this.sent.push([to, v]);
      return this.fail ? { ok: false as const, provider: this.provider, error: "down" } : { ok: true as const, provider: this.provider, sent: true };
    }
  }
  const ctx = (wa: FakeWa, extra: Partial<ToolContext> = {}): ToolContext => {
    const settings = testConfig().settings;
    settings.whatsapp = { ...settings.whatsapp, template: "mishlav_purchase_link", language: "he", url_prefix: PREFIX };
    return { knowledge: kb, settings, now: () => new Date("2026-11-26T10:00:00Z"), whatsapp: wa, recipient: "+972534271418", recipientName: "גיא", ...extra };
  };

  it("waits for Texter and answers once: 'sent' with the goodbye (the bot said 'שולחת…' before calling)", async () => {
    const wa = new FakeWa();
    const r = await toolHandlers.send_purchase_link({ day_id: "2027-02-21-zoom", registration: "private" }, ctx(wa));
    expect(r).toMatchObject({ ok: true, status: "sent", closing: true, say_he: "הקישור נשלח בוואטסאפ. יום נעים, להתראות." });
    expect(wa.sent[0]![0]).toBe("+972534271418");
    expect(wa.sent[0]![1]).toMatchObject({ body: ["גיא", "דיני עבודה ומס הכנסה", expect.stringContaining("בזום")], buttonPayload: "2027-02-21-zoom" });
  });

  it("private or company first (Eden, 30.11): no answer -> nothing sent, ask; company -> the company form", async () => {
    const wa = new FakeWa();
    // the model may still leave it out (an older tools list): nothing goes
    expect(await toolHandlers.send_purchase_link({ day_id: "2027-02-21-zoom" } as never, ctx(wa))).toMatchObject({ ok: false, error: "ask_private_or_company" });
    expect(await toolHandlers.send_purchase_link({ day_id: "2027-02-21-zoom", registration: "company" }, ctx(wa))).toMatchObject({
      ok: false,
      error: "company_registration",
      message_he: expect.stringContaining("send_company_form"),
    });
    expect(wa.sent).toHaveLength(0);
  });

  it("'just send the link' without saying who pays (9.12): the first time nothing goes and the bot asks once; again -> a private link", async () => {
    const wa = new FakeWa();
    const c = ctx(wa, { sentDays: new Set() });
    const ask = { day_id: "2027-02-21-zoom", registration: "not_answered" as const };
    expect(await toolHandlers.send_purchase_link(ask, c)).toMatchObject({ ok: false, error: "who_pays_not_answered", message_he: expect.stringContaining("מי משלם") });
    expect(wa.sent).toHaveLength(0);
    expect(await toolHandlers.send_purchase_link(ask, c)).toMatchObject({ ok: true, status: "sent", say_he: expect.stringContaining("קישור להרשמה פרטית") });
    expect(wa.sent).toHaveLength(1);
  });

  it("no number, or a link the button can't take: not sent, and the bot offers a rep", async () => {
    const wa = new FakeWa();
    expect(await toolHandlers.send_purchase_link({ day_id: "2027-02-21-zoom", registration: "private" }, ctx(wa, { recipient: null }))).toMatchObject({ ok: false, error: "no_phone" });
    const other = ctx(new FakeWa());
    other.settings.whatsapp.url_prefix = "https://other.example/";
    expect(await toolHandlers.send_purchase_link({ day_id: "2027-02-21-zoom", registration: "private" }, other)).toMatchObject({ ok: false, error: "link_not_in_template" });
  });

  it("a Texter failure: the bot says a rep will bring the link, and onLinkFailed opens the rep task", async () => {
    const wa = new FakeWa();
    wa.fail = true;
    const failed: [string, string][] = [];
    const r = await toolHandlers.send_purchase_link({ day_id: "2027-02-21-zoom", registration: "private" }, ctx(wa, { onLinkFailed: (e, d) => failed.push([e, d]) }));
    expect(r).toMatchObject({ ok: false, error: "whatsapp_failed", say_he: expect.stringContaining("נציג יחזור עם הקישור") });
    expect(failed).toEqual([["down", "דיני עבודה ומס הכנסה – 21–22.2.2027 · בזום"]]);
  });
});

describe("a fixed document's template (the study-day list, the company form)", () => {
  const CANVA = "https://www.canva.com/design/abc/view";
  it("not set up: null; the link in the button (its prefix) or in the body's {{2}}", () => {
    expect(docTemplateValues({ template: "", url: CANVA, button_prefix: "" }, "גיא")).toBeNull();
    expect(docTemplateValues({ template: "t1", url: "", button_prefix: "" }, "גיא")).toBeNull();
    expect(docTemplateValues({ template: "t1", url: CANVA, button_prefix: "" }, null)).toEqual({ template: "t1", body: ["שלום", CANVA] });
    expect(docTemplateValues({ template: "t1", url: CANVA, button_prefix: "https://www.canva.com/design/" }, "גיא")).toEqual({
      template: "t1",
      body: ["גיא"],
      buttonPayload: "abc/view",
    });
    expect(docTemplateValues({ template: "t1", url: CANVA, button_prefix: "https://other.example/" }, "גיא")).toBeNull();
  });

  it("Texter: another template, and no buttons when there is no button payload", async () => {
    const sent: RequestInit[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(init);
      return new Response(JSON.stringify({ success: true }));
    }) as unknown as typeof fetch;
    const t = new TexterWhatsApp({ project: "p", token: "t", template: "mishlav_purchase_link", language: "he", fetchImpl, log: () => {} });
    await t.sendLink("+972501234567", { template: "mishlav_catalog", body: ["גיא", CANVA] });
    expect(JSON.parse(sent[0]!.body as string)).toEqual({ templateName: "mishlav_catalog", to: "+972501234567", language: "he", body: ["גיא", CANVA] });
  });
});

describe("send_catalog and send_company_form", () => {
  class FakeWa implements WhatsAppSender {
    readonly provider = "fake-wa";
    readonly live = true;
    sent: [string, LinkTemplateValues][] = [];
    fail = false;
    async sendLink(to: string, v: LinkTemplateValues) {
      this.sent.push([to, v]);
      return this.fail ? { ok: false as const, provider: this.provider, error: "down" } : { ok: true as const, provider: this.provider, sent: true };
    }
  }
  const doc = { template: "mishlav_doc", url: "https://www.canva.com/design/abc/view", button_prefix: "" };
  // Thursday 26.11.2026, 12:00 in Israel: two business days later is Monday 30.11 (Friday, Saturday skipped)
  const NOW = new Date("2026-11-26T10:00:00Z");
  const ctx = (wa: FakeWa, setUp = true, extra: Partial<ToolContext> = {}): ToolContext => {
    const settings = testConfig().settings;
    // not set up: no template (the real settings have them since 2.12)
    const off = { ...doc, template: "" };
    settings.whatsapp = setUp
      ? { ...settings.whatsapp, catalog: doc, company_form: { ...doc, template: "mishlav_company" } }
      : { ...settings.whatsapp, catalog: off, company_form: off };
    return { knowledge: kb, settings, now: () => NOW, whatsapp: wa, recipient: "+972534271418", recipientName: "גיא", sentDays: new Set(), ...extra };
  };

  it("the list: sent, the line lets the customer look (wait_s), a callback two business days later if undecided", async () => {
    const wa = new FakeWa();
    const c = ctx(wa);
    const r = await toolHandlers.send_catalog({}, c);
    expect(r).toMatchObject({ ok: true, status: "sent", wait_s: 90, callback_if_undecided: { requested_time: "2026-11-30T12:00:00+02:00" } });
    expect(r.closing).toBeUndefined(); // the call goes on
    // both options in one fixed sentence before any silence: look now (the bot waits), or a callback in two days
    expect(r.say_he).toBe(
      "הרשימה של כל ימי העיון נשלחה עכשיו בוואטסאפ. אפשר לומר לי איזה יום עיון מתאים? אני ממתינה על הקו " +
        "ואם צריך זמן לחשוב, אחזור ביום שני, 30 בנובמבר, בשתים עשרה בצהריים. מה מעדיפים?",
    );
    expect(wa.sent[0]![1]).toEqual({ template: "mishlav_doc", body: ["גיא", doc.url] });
    expect(await toolHandlers.send_catalog({}, c)).toMatchObject({ ok: true, status: "already_sent" }); // not twice
    expect(wa.sent).toHaveLength(1);
  });

  it("the list with relevant notes (from_notes): only the first sentence, then the offer from the notes (11.12)", async () => {
    const r = await toolHandlers.send_catalog({ from_notes: true }, ctx(new FakeWa()));
    expect(r).toMatchObject({ ok: true, status: "sent", say_he: "הרשימה של כל ימי העיון נשלחה עכשיו בוואטסאפ." });
    expect(r.message_he).toContain("ראיתי ש");
    expect(r.callback_if_undecided).toBeDefined(); // undecided: still a callback in two days
  });

  it("the list after the customer asked for a rep: only that it was sent, no waiting, no callback (29.12, 11:01)", async () => {
    const short = "הרשימה של כל ימי העיון נשלחה עכשיו בוואטסאפ.";
    const r = await toolHandlers.send_catalog({ rep_requested: true }, ctx(new FakeWa()));
    expect(r).toMatchObject({ ok: true, status: "sent", say_he: short });
    expect(r.message_he).toContain("request_human");
    expect(r.callback_if_undecided).toBeUndefined();
    // request_human already done in this call (the route marks it): the same, without the flag
    const c = ctx(new FakeWa());
    c.sentDays = new Set([REP_REQUESTED]);
    expect(await toolHandlers.send_catalog({}, c)).toMatchObject({ say_he: short });
  });

  it("the list not set up: not 'sent' - the bot goes on with Zoom or hotel", async () => {
    expect(await toolHandlers.send_catalog({}, ctx(new FakeWa(), false))).toMatchObject({ ok: false, error: "not_configured", message_he: expect.stringContaining("זום") });
  });

  it("the list doesn't wait for Texter (15.12 20:06: 4.9 s); Texter down -> the bot is told later, and it may send again", async () => {
    const wa = new FakeWa();
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const send = wa.sendLink.bind(wa);
    wa.sendLink = async (to, v) => {
      await slow;
      return send(to, v);
    };
    wa.fail = true;
    const failed: string[] = [];
    const c = ctx(wa, true, { onDocFailed: (e) => failed.push(e) });
    expect(await toolHandlers.send_catalog({}, c)).toMatchObject({ ok: true, status: "sent" }); // before Texter answered
    expect(failed).toEqual([]);
    release();
    await new Promise((r) => setTimeout(r, 5));
    expect(failed).toEqual(["down"]);
    expect(c.sentDays?.has(CATALOG_SENT)).toBe(false); // not sent: a second try sends
  });

  it("a customer who unsubscribed: the bot is told before it says 'sent' (27.12: 'sent', then 'it didn't arrive')", async () => {
    const wa = new FakeWa();
    wa.sendLink = async () => ({ ok: false as const, provider: "fake-wa", error: "Recipient unsubscribed from template messages on Tue Aug 06 2024" });
    const failed: string[] = [];
    const c = ctx(wa, true, { onDocFailed: (e) => failed.push(e) });
    const r = await toolHandlers.send_catalog({}, c);
    expect(r).toMatchObject({ ok: false, error: "unsubscribed", message_he: expect.stringContaining("לא לומר שנשלחה") });
    expect(r.say_he).toBeUndefined();
    expect(failed).toEqual([]); // told now - no late "it didn't arrive"
    expect(c.sentDays?.has(CATALOG_SENT)).toBe(false);
  });

  it("the company form: sent + handed to a rep, with the day; not set up: still handed to a rep, who brings the form", async () => {
    const wa = new FakeWa();
    const r = await toolHandlers.send_company_form({ day_id: "2027-02-21-zoom" }, ctx(wa));
    expect(r).toMatchObject({ ok: true, status: "handed_to_rep", form_sent: true, closing: true, day_he: expect.stringContaining("21–22.2.2027") });
    expect(r.say_he).toBe("טופס הרישום לחברות נשלח בוואטסאפ, בבקשה למלא אותו ולשלוח למייל שרשום בטופס כולל חותמת חברה. יום נעים, להתראות.");
    expect(wa.sent[0]![1]).toMatchObject({ template: "mishlav_company" });
    // several days through the company: one call, every day in the rep's note (9.12: called once per day)
    const second = [...kb.days.keys()].find((id) => id !== "2027-02-21-zoom")!;
    const both = await toolHandlers.send_company_form({ day_id: "2027-02-21-zoom", more_day_ids: [second] }, ctx(new FakeWa()));
    expect(String(both.day_he)).toContain(" + ");
    const notSetUp = await toolHandlers.send_company_form({}, ctx(new FakeWa(), false));
    expect(notSetUp).toMatchObject({ ok: true, status: "handed_to_rep", form_sent: false, say_he: expect.stringContaining("השליחה של הטופס לא הצליחה") });
  });
});

describe("what the new tools write on the contact", () => {
  const ok = { ok: true as const };
  it("the company form is a rep task (company_purchase) saying whether it went; the list writes nothing", () => {
    expect(contactEvent("send_company_form", { day_id: "d1" }, { ...ok, form_sent: true }, undefined)).toEqual({
      tool: "request_human",
      params: { reason: "company_purchase", day_id: "d1", note: "נשלח טופס רישום לחברות בוואטסאפ" },
    });
    expect(contactEvent("send_company_form", { note: "5 עובדים" }, { ...ok, form_sent: false }, undefined)!.params).toMatchObject({
      note: "לשלוח ללקוח טופס רישום לחברות (לא נשלח בוואטסאפ) · 5 עובדים",
    });
    expect(contactEvent("send_catalog", {}, ok, undefined)).toBeNull();
  });

  it("a callback after the list says the list went", () => {
    const sent = new Set([CATALOG_SENT]);
    expect(contactEvent("schedule_callback", { requested_time: "x" }, ok, sent)!.params).toEqual({ requested_time: "x", note: "נשלחה רשימת ימי העיון בוואטסאפ" });
    expect(contactEvent("schedule_callback", { requested_time: "x" }, ok, new Set())!.params).toEqual({ requested_time: "x" });
  });
});

describe("one callback time (16.12 08:32: asap + an hour it made up, refused twice, no rep noted)", () => {
  it("asap with an hour: asap; an hour with in_minutes: the hour; other tools untouched", () => {
    expect(oneTime("request_human", { reason: "pay_via_rep", asap: true, requested_time: "2026-12-17T08:30:00+02:00" })).toEqual({ reason: "pay_via_rep", asap: true });
    expect(oneTime("schedule_callback", { requested_time: "2026-12-17T08:30:00+02:00", in_minutes: 10 })).toEqual({ requested_time: "2026-12-17T08:30:00+02:00" });
    expect(oneTime("request_human", { reason: "other", in_minutes: 10 })).toEqual({ reason: "other", in_minutes: 10 });
    const link = { day_id: "d", asap: true, requested_time: "x" };
    expect(oneTime("send_purchase_link", link)).toBe(link);
  });
});
