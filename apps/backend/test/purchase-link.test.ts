import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { CallLimits, ContactRecord, ContactStore } from "../src/contacts";
import { loadKnowledge } from "../src/knowledge";
import { buildServer } from "../src/server";
import { toolHandlers } from "../src/tools/handlers";
import { type LinkTemplateValues, LogOnlyWhatsApp, type WhatsAppResult, type WhatsAppSender } from "../src/whatsapp";
import { AUTH, FIXED_NOW, testConfig } from "./helpers";

// The purchase link goes ONLY by WhatsApp (Mishlav: never by SMS). Who it goes to comes from the call, never the bot.
const DAY = "2027-02-21-zoom";
const PREFIX = "https://example.com/mishlav/purchase/"; // the test days' links

/** A WhatsApp provider that records what it would send. */
class FakeWa implements WhatsAppSender {
  readonly provider = "fake";
  readonly live = true;
  sent: [string, LinkTemplateValues][] = [];
  fail = false;
  async sendLink(to: string, values: LinkTemplateValues): Promise<WhatsAppResult> {
    this.sent.push([to, values]);
    return this.fail ? { ok: false, provider: this.provider, error: "Recipient unsubscribed" } : { ok: true, provider: this.provider, sent: true };
  }
}

class FakeStore implements ContactStore {
  numbers = new Map<string, string>();
  failNumber = false;
  tools: [string, string, unknown][] = [];
  async list(): Promise<ContactRecord[]> {
    return [];
  }
  async get() {
    return null;
  }
  async callStarted() {}
  async toolEvent(callId: string, tool: string, _params: unknown, result: unknown) {
    this.tools.push([callId, tool, (result as { ok: boolean }).ok]);
    return null;
  }
  async callEnded(_c: string, _s: number, _n: Date[], _l: CallLimits) {
    return null;
  }
  async goldChanges() {
    return { until: "", contacts: [] };
  }
  async callNumber(callId: string) {
    if (this.failNumber) throw new Error("supabase down");
    return this.numbers.get(callId) ?? null;
  }
}

/** The line, with a scenario call "call-line" to +972501234567 on it. */
class FakeLine extends EventEmitter {
  recent = [];
  notes: [string, string][] = []; // what the server told the bot on the call (line.notify)
  notify(callId: string, text: string) {
    this.notes.push([callId, text]);
    return true;
  }
  status() {
    return { registered: true, busy: true };
  }
  numberFor(callId: string) {
    return callId === "call-line" ? "+972501234567" : null;
  }
  nameFor(callId: string) {
    return callId === "call-line" ? "דנה" : null;
  }
}

async function setup(whatsapp: WhatsAppSender = new FakeWa()) {
  const store = new FakeStore();
  const line = new FakeLine();
  const config = testConfig();
  config.settings.whatsapp.url_prefix = PREFIX;
  const app = await buildServer(config, {
    now: () => FIXED_NOW,
    logger: false,
    env: {},
    contacts: store,
    phone: { line: line as never, reason: null },
    whatsapp,
  });
  const send = async (callId?: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/tools/send_purchase_link",
        headers: { ...AUTH, ...(callId && { "x-call-id": callId }) },
        payload: { day_id: DAY, registration: "private" },
      })
    ).json();
  const rawLog = () => readFileSync(join(config.logDir, "tool-calls.jsonl"), "utf8");
  return { store, whatsapp, send, rawLog, line };
}

const settle = () => new Promise((r) => setTimeout(r, 50));

describe("send_purchase_link sends the WhatsApp to the number on the call", () => {
  it("a contact's call: sent to its phone in Supabase, then the goodbye; Gold gets 'link sent'; no full number in the log", async () => {
    const { store, whatsapp, send, rawLog } = await setup();
    store.numbers.set("call-1", "053-4271418");
    const r = await send("call-1");
    expect(r).toMatchObject({ ok: true, status: "sent", day_id: DAY, closing: true, say_he: "הקישור נשלח בוואטסאפ. יום נעים, להתראות." });
    const [to, values] = (whatsapp as FakeWa).sent[0]!;
    expect(to).toBe("+972534271418");
    expect(values).toMatchObject({ body: ["שלום", "דיני עבודה ומס הכנסה", expect.stringContaining("21–22.2.2027")], buttonPayload: DAY });
    expect(r.day_he).toBe("דיני עבודה ומס הכנסה – 21–22.2.2027 · בזום"); // the note in Gold
    await settle();
    expect(store.tools).toEqual([["call-1", "send_purchase_link", true]]); // Gold: "נשלח קישור"
    const log = rawLog();
    expect(log).toContain('"recipient":"+97253***1418"');
    expect(log).not.toMatch(/534271418|4271418/);
  });

  it("a scenario call (no contact): the number the line dialed, and the name it was given", async () => {
    const { whatsapp, send, rawLog } = await setup();
    expect(await send("call-line")).toMatchObject({ ok: true, status: "sent" });
    expect((whatsapp as FakeWa).sent[0]![0]).toBe("+972501234567");
    expect((whatsapp as FakeWa).sent[0]![1].body[0]).toBe("דנה");
    expect(rawLog()).not.toContain("501234567");
  });

  it("Supabase down: falls back to the number on the line", async () => {
    const { store, whatsapp, send } = await setup();
    store.failNumber = true;
    expect(await send("call-line")).toMatchObject({ ok: true });
    expect((whatsapp as FakeWa).sent[0]![0]).toBe("+972501234567");
  });

  it("no number for the call: no_phone, nothing sent, the bot offers a rep", async () => {
    const { whatsapp, send } = await setup();
    for (const callId of ["unknown-call", undefined]) {
      const r = await send(callId);
      expect(r).toMatchObject({ ok: false, error: "no_phone" });
      expect(r.message_he).toContain("נציג");
    }
    expect((whatsapp as FakeWa).sent).toEqual([]);
  });

  it("Texter refuses it: the bot says a rep will bring the link, a rep task opens (Gold never gets 'link sent')", async () => {
    const wa = new FakeWa();
    wa.fail = true;
    const { store, send } = await setup(wa);
    store.numbers.set("call-1", "053-4271418");
    const r = await send("call-1");
    expect(r).toMatchObject({ ok: false, error: "whatsapp_failed", say_he: "אי אפשר לשלוח לך הודעות בוואטסאפ, אז נציג יחזור אליך עם הקישור בהקדם. יום נעים, להתראות." }); // an unsubscribed customer (27.12)
    await settle();
    // the failed send (ignored by Gold) and the rep task, in either order
    expect(store.tools).toHaveLength(2);
    expect(store.tools).toEqual(expect.arrayContaining([["call-1", "send_purchase_link", false], ["call-1", "request_human", true]]));
  });

  it("asked again on the same call (after a cut-in): sent once; the bot is told it went and not to ask again", async () => {
    const { store, whatsapp, send } = await setup();
    store.numbers.set("call-1", "053-4271418");
    await send("call-1");
    const again = await send("call-1");
    expect(again).toMatchObject({ ok: true, status: "already_sent", say_he: "הקישור נשלח בוואטסאפ. יום נעים, להתראות." });
    expect(again.message_he).toContain("לא לשאול שוב");
    await settle();
    expect((whatsapp as FakeWa).sent).toHaveLength(1);
    expect(store.tools).toEqual([["call-1", "send_purchase_link", true]]); // Gold: one "נשלח קישור"
  });

  it("Texter not configured: a real customer is never told 'sent' (a rep sends it); a text run without a number goes through", async () => {
    const lines: string[] = [];
    const { store, send } = await setup(new LogOnlyWhatsApp((t) => lines.push(t)));
    store.numbers.set("call-1", "053-4271418");
    const real = await send("call-1");
    expect(real).toMatchObject({ ok: false, error: "whatsapp_not_configured" });
    expect(real.message_he).toContain("נציג");
    expect(await send()).toMatchObject({ ok: true, whatsapp: { sent: false, provider: "log" } });
    expect(lines).toHaveLength(1); // written down, sent to nobody
    expect(lines[0]).toContain("NOT sent");
    expect(lines.join("\n")).not.toContain("4271418");
  });

  it("a day without purchase_url: no_purchase_url, nothing sent", async () => {
    const config = testConfig();
    const knowledge = loadKnowledge(config.knowledgeDir, config.offlineDaysDir);
    knowledge.days.set(DAY, { ...knowledge.days.get(DAY)!, purchase_url: undefined });
    const wa = new FakeWa();
    const r = await toolHandlers.send_purchase_link({ day_id: DAY, registration: "private" }, { knowledge, settings: config.settings, now: () => FIXED_NOW, whatsapp: wa, recipient: "+972501234567" });
    expect(r).toMatchObject({ ok: false, error: "no_purchase_url" });
    expect(r.ok === false && r.message_he).toContain("נציג");
    expect(wa.sent).toEqual([]);
  });

  it("several study days (Guy, 1.12): one call sends a link for each, one sentence at the end - no second call needed", async () => {
    const config = testConfig();
    config.settings.whatsapp.url_prefix = PREFIX;
    const knowledge = loadKnowledge(config.knowledgeDir, config.offlineDaysDir);
    const second = "2027-05-17-hotel";
    expect(knowledge.days.has(second)).toBe(true);
    const wa = new FakeWa();
    const sentDays = new Set<string>();
    const ctx = { knowledge, settings: config.settings, now: () => FIXED_NOW, whatsapp: wa, recipient: "+972501234567", sentDays };
    const r = await toolHandlers.send_purchase_link({ day_id: DAY, more_day_ids: [second, DAY], registration: "private" }, ctx);
    expect(r).toMatchObject({ ok: true, status: "sent", day_ids: [DAY, second], closing: true });
    expect(r.ok && r.say_he).toBe("הקישורים נשלחו בוואטסאפ, קישור לכל יום עיון. יום נעים, להתראות."); // once, no "לך"
    expect(wa.sent.map(([, v]) => v.buttonPayload)).toEqual([DAY, second]); // a message each; the repeated day once
    expect(r.ok && String(r.day_he)).toContain(" + "); // the note in Gold names both
    // asked again after a "הלו": nothing is sent twice
    const again = await toolHandlers.send_purchase_link({ day_id: second, registration: "private" }, ctx);
    expect(again).toMatchObject({ ok: true, status: "already_sent" });
    expect(wa.sent).toHaveLength(2);
  });

  it("several study days: one closed or unknown day sends nothing at all; one failing link says so and a rep sends it", async () => {
    const config = testConfig();
    config.settings.whatsapp.url_prefix = PREFIX;
    const knowledge = loadKnowledge(config.knowledgeDir, config.offlineDaysDir);
    const second = "2027-05-17-hotel";
    const wa = new FakeWa();
    const base = { knowledge, settings: config.settings, now: () => FIXED_NOW, whatsapp: wa, recipient: "+972501234567" };
    expect(await toolHandlers.send_purchase_link({ day_id: DAY, more_day_ids: ["no-such-day"], registration: "private" }, base)).toMatchObject({ ok: false, error: "unknown_day_id" });
    knowledge.days.set(second, { ...knowledge.days.get(second)!, open_for_registration: false });
    expect(await toolHandlers.send_purchase_link({ day_id: DAY, more_day_ids: [second], registration: "private" }, base)).toMatchObject({ ok: false, error: "registration_closed" });
    expect(wa.sent).toEqual([]); // not a half-sent list
    // the second link fails: the first went, a rep sends the rest
    knowledge.days.set(second, { ...knowledge.days.get(second)!, open_for_registration: true });
    let n = 0;
    const flaky: WhatsAppSender = { provider: "fake", live: true, sendLink: async () => (++n === 2 ? { ok: false, provider: "fake", error: "x" } : { ok: true, provider: "fake", sent: true }) };
    const failed: string[] = [];
    const r = await toolHandlers.send_purchase_link({ day_id: DAY, more_day_ids: [second], registration: "private" }, { ...base, whatsapp: flaky, onLinkFailed: (_e, dayHe) => failed.push(dayHe) });
    expect(r).toMatchObject({ ok: true, status: "partly_sent", day_ids: [DAY], closing: true });
    expect(r.ok && r.say_he).toContain("חלק מהקישורים נשלחו");
    expect(failed).toHaveLength(1);
    // both fail: ONE rep task with both days (28.12: a task for each day, two identical tasks)
    const down: WhatsAppSender = { provider: "fake", live: true, sendLink: async () => ({ ok: false, provider: "fake", error: "Recipient unsubscribed" }) };
    const both: string[] = [];
    await toolHandlers.send_purchase_link({ day_id: DAY, more_day_ids: [second], registration: "private" }, { ...base, whatsapp: down, onLinkFailed: (_e, daysHe) => both.push(daysHe) });
    expect(both).toHaveLength(1);
    expect(both[0]).toContain(" · ");
  });

  it("every study day has an https purchase_url (placeholders until Mishlav sends the real ones)", () => {
    for (const d of loadKnowledge(testConfig().knowledgeDir, testConfig().offlineDaysDir).days.values()) expect(d.purchase_url).toMatch(/^https:\/\//);
  });
});
