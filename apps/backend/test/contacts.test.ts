import type { CallJudge } from "../src/call-verdict";
import type { NotesSummarizer } from "../src/notes";
import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { mayCall } from "../src/access";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CallInfo,
  type CallLimits,
  type Contact,
  ContactEvents,
  type ContactRecord,
  type ContactStore,
  firstName,
  SupabaseContacts,
  isPlaceholderPhone,
  toE164,
  statusFilter,
  toGoldRecord,
} from "../src/contacts";
import { buildServer } from "../src/server";
import { AUTH, FIXED_NOW, testConfig } from "./helpers";

const GOLD: Contact = {
  gold_record_id: "a000000000000001demo",
  national_id: "000012344",
  company: null,
  full_name: "רועי כהן",
  email: "roi.cohen@example.com",
  phone: "053-4271418",
  phone2: "054 1112222",
  phone3: null,
  notes: "ביקש שיחזרו אחרי 16:00",
  city: "תל אביב-יפו",
  address: null,
  address2: null,
  department: "ימי עיון",
  requested_course: "יום עיון חשבונאות",
  source: "אתר מישלב",
  status: null,
};
const CONTACT: ContactRecord = {
  ...GOLD,
  bot_state: {
    bot_status: "new",
    attempts: 0,
    no_answer_streak: 0,
    ever_answered: false,
    next_call_at: null,
    callback_at: null,
    last_call_at: null,
    last_outcome: null,
    interested_day_id: null,
    customer_gender: null,
    phone_index: 1,
    gold_changed_at: null,
  },
};
const ID = CONTACT.gold_record_id;

/** Records what the bot would write to Supabase, in order. */
class FakeStore implements ContactStore {
  log: unknown[][] = [];
  failTools = false;
  contacts = new Map([[ID, CONTACT]]);
  changes: Contact[] = [{ ...GOLD, notes: `${GOLD.notes}\n[הערת הבוט] 08.11.2026 10:00 – נשלח קישור לרכישה: d`, status: "נשלח קישור" }];
  async list() {
    return [...this.contacts.values()];
  }
  async get(id: string) {
    return this.contacts.get(id) ?? null;
  }
  async callStarted(callId: string, goldRecordId: string, origin?: string) {
    await new Promise((r) => setTimeout(r, 30)); // slower than the tool calls after it: order must still hold
    this.log.push(["started", callId, goldRecordId, origin]);
  }
  async toolEvent(callId: string, tool: string, params: unknown, result: unknown) {
    if (this.failTools) throw new Error("supabase down");
    this.log.push(["tool", callId, tool, params, (result as { status?: string }).status]);
    return null;
  }
  durations: number[] = [];
  answeredAtEnd: boolean[] = [];
  async callEnded(callId: string, sec: number, nextCallAt: Date[], limits: CallLimits, answered = false) {
    this.durations.push(sec);
    this.answeredAtEnd.push(answered);
    this.log.push(["ended", callId, nextCallAt, limits]);
    return null;
  }
  /** the phone of each contact call (bot_call_number) */
  callNumbers = new Map<string, string>();
  failNumber = false;
  async callNumber(callId: string) {
    if (this.failNumber) throw new Error("supabase down");
    return this.callNumbers.get(callId) ?? null;
  }
  recordings: [string, string][] = [];
  voice: string | null = null;
  async botVoice() {
    return this.voice;
  }
  async setBotVoice(voice: string | null) {
    this.voice = voice;
  }
  model: string | null = null;
  async botModel() {
    return this.model;
  }
  async setBotModel(model: string | null) {
    this.model = model;
  }
  async saveRecording(callId: string, file: string) {
    this.recordings.push([callId, file]);
  }
  /** the AI's readings of talked calls (call-verdict.ts) */
  verdicts: [string, string, string][] = [];
  async aiVerdict(callId: string, verdict: string, note: string) {
    this.verdicts.push([callId, verdict, note]);
    return null;
  }
  /** the status read again from the better transcript (bot_ai_reverdict), and the call's outcome / summary */
  reverdicts: [string, string][] = [];
  async aiReverdict(callId: string, note: string) {
    this.reverdicts.push([callId, note]);
    return "hot_lead";
  }
  outcome: string | null = null;
  async callOutcome() {
    return this.outcome;
  }
  callSummaries: string[] = [];
  async saveCallSummary(_callId: string, text: string) {
    this.callSummaries.push(text);
  }
  async saveBetterTranscript() {}
  async saveTranscriptStatus() {}
  /** summary lines ADDED to a contact's notes (notes.ts) */
  summaries: [string, string][] = [];
  async appendBotSummary(id: string, text: string) {
    this.log.push(["summary", id]);
    this.summaries.push([id, text]);
  }
  /** test calls without a contact (calls rows of their own), and each call's own details */
  testCalls: [string, CallInfo][] = [];
  callInfo: [string, CallInfo][] = [];
  async testCallStarted(callId: string, info: CallInfo) {
    this.testCalls.push([callId, info]);
  }
  async saveCallInfo(callId: string, info: CallInfo) {
    this.callInfo.push([callId, info]);
  }
  async goldChanges(since?: string) {
    this.log.push(["gold", since]);
    return { until: "2026-11-08T08:00:00+00:00", contacts: this.changes };
  }
}

/** The phone line as the tools server sees it: dial() -> call_id, then 'ended'. */
class FakeLine extends EventEmitter {
  dialed: unknown[] = [];
  async dial(number: string, opts: unknown) {
    this.dialed.push([number, opts]);
    return { call_id: "call-1" };
  }
  status() {
    return { registered: true, busy: false };
  }
  /** someone calling the line: call id -> their number */
  callers = new Map<string, string>();
  numberFor(callId: string) {
    if (this.callers.has(callId)) return this.callers.get(callId)!;
    const last = this.dialed.at(-1) as [string, unknown] | undefined;
    return callId === "call-1" ? (last?.[0] ?? null) : null;
  }
  recent = [];
}

async function setup(
  env: NodeJS.ProcessEnv = {},
  summarizeNotes?: NotesSummarizer,
  judgeCall?: CallJudge,
  extra: Partial<Parameters<typeof buildServer>[1]> = {},
) {
  const store = new FakeStore();
  const line = new FakeLine();
  const config = testConfig();
  const app = await buildServer(config, {
    now: () => FIXED_NOW,
    logger: false,
    env,
    summarizeNotes,
    judgeCall,
    ...extra,
    contacts: store,
    phone: { line: line as never, reason: null },
  });
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, headers: { ...AUTH, ...headers }, payload: body as object });
  return { app, store, line, post, config };
}

const settle = () => new Promise((r) => setTimeout(r, 80));

describe("Supabase contacts: which record, when", () => {
  it("dialing a contact uses its phone (as +972), full name (the context finds the first name) and gender, and links the call to it", async () => {
    const { store, line, post } = await setup();
    const r = await post("/test/phone/call", { contact_id: ID });
    expect(r.json()).toMatchObject({ ok: true, call_id: "call-1", contact_id: ID });
    // every call rings at most dialing.ring_timeout_s, then ends like a no-answer
    expect(line.dialed).toEqual([["+972534271418", { name: "רועי כהן", notes: "ביקש שיחזרו אחרי 16:00", ringTimeoutMs: 40_000 }]]); // its notes reach the bot
    await settle();
    expect(store.log).toEqual([["started", "call-1", ID, "manual"]]);
  });

  it("after a wrong number it dials the next phone (bot_state.phone_index)", async () => {
    const { store, line, post } = await setup();
    store.contacts.set(ID, { ...CONTACT, bot_state: { ...CONTACT.bot_state!, phone_index: 2 } });
    await post("/test/phone/call", { contact_id: ID });
    expect(line.dialed).toEqual([["+972541112222", { name: "רועי כהן", notes: "ביקש שיחזרו אחרי 16:00", ringTimeoutMs: 40_000 }]]); // its notes reach the bot
  });

  it("every tool of that call updates the same contact, in order, and the end closes it", async () => {
    const { store, line, post } = await setup();
    await post("/test/phone/call", { contact_id: ID });
    // the bot's tools come with the call id (x-call-id), right after the dial - before callStarted finished
    await post("/tools/request_human", { reason: "wants_human" }, { "x-call-id": "call-1" });
    await post("/tools/request_human", { reason: "wants_human", in_minutes: 30 }, { "x-call-id": "call-1" }); // said back
    await post("/tools/request_human", { reason: "wants_human", in_minutes: 30 }, { "x-call-id": "call-1" }); // booked
    await post("/tools/end_call", { reason: "completed" }, { "x-call-id": "call-1" });
    line.emit("ended", { call_id: "call-1", reason: "local" });
    await settle();
    expect(store.log.map((l) => l.slice(0, 3).concat(l[0] === "tool" ? [l[4]] : []))).toEqual([
      ["started", "call-1", ID],
      ["tool", "call-1", "request_human", "waiting_for_time"],
      ["tool", "call-1", "request_human", "confirm_time"],
      ["tool", "call-1", "request_human", "handed_to_rep"],
      ["tool", "call-1", "end_call", "ending"],
      ["ended", "call-1", expect.any(Array)],
    ]);
    // the next call for a streak of 1, 2, 3 (settings: dialing.no_answer_retry) and the two limits
    const [, , nextCallAt, limits] = store.log[5] as [string, string, Date[], CallLimits];
    expect(nextCallAt).toHaveLength(2);
    expect(nextCallAt.every((t) => t.getTime() > Date.now())).toBe(true);
    expect(limits).toEqual({ noAnswerStreakMax: 3, maxTotalCalls: 8 });
  });

  it("the bot's notes piled up: at the call's end a summary line is ADDED (after the call's own updates)", async () => {
    const asked: string[][] = [];
    const { store, line, post } = await setup({}, async ({ lines }) => (asked.push(lines), ["רוצה מרץ בזום", "נשלח קישור"]));
    const many = Array.from({ length: 10 }, (_, i) => `[הערת הבוט] ${i}.11.2026 10:00 – ביקש שנחזור אליו מחר, התעניין במרץ בזום`);
    store.contacts.set(ID, { ...CONTACT, notes: ["ביקש שיחזרו אחרי 16:00", ...many].join("\n") });
    await post("/test/phone/call", { contact_id: ID });
    line.emit("ended", { call_id: "call-1", reason: "local" });
    await settle();
    expect(store.log.map((l) => l[0])).toEqual(["started", "ended", "summary"]);
    expect(store.summaries).toEqual([[ID, "✓ רוצה מרץ בזום · ✓ נשלח קישור"]]);
    expect(asked[0]).toEqual(many); // only the bot's lines - never the rep's note
  });

  it("the call's duration is its talk time, from the answer - as the recording (28.11: 36 s for a 21 s call)", async () => {
    const { store, line, post } = await setup();
    await post("/test/phone/call", { contact_id: ID });
    line.emit("ended", { call_id: "call-1", reason: "local", talk_sec: 21 });
    await settle();
    expect(store.durations).toEqual([21]);
  });

  it("a contact's call is answered when the customer said something, even with no tool (27.12: 'לא', 'זום', 'לא', hung up)", async () => {
    const { store, line, post, config } = await setup();
    await post("/test/phone/call", { contact_id: ID });
    mkdirSync(join(config.logDir, "transcripts"), { recursive: true });
    const lines = [{ ts: "t1", role: "assistant", text: "היי רועי" }, { ts: "t2", role: "user", text: "לא" }];
    writeFileSync(join(config.logDir, "transcripts", "call-1.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    line.emit("ended", { call_id: "call-1", reason: "remote", talk_sec: 58 });
    await settle();
    expect(store.answeredAtEnd).toEqual([true]);
  });

  it("picked up and hung up in silence at the opening: answered (Guy, 27.12: 31 of 80)", async () => {
    const { store, line, post } = await setup();
    await post("/test/phone/call", { contact_id: ID });
    line.emit("ended", { call_id: "call-1", reason: "remote", talk_sec: 9 });
    await settle();
    expect(store.answeredAtEnd).toEqual([true]);
  });

  it("a talked call is read by the AI after it ends (Guy, 27.12: interest -> a rep); a silent one is not", async () => {
    const asked: string[][] = [];
    const judge: CallJudge = async (lines) => {
      asked.push(lines.map((l) => l.text));
      return { verdict: "interested", note: "ביקשה את הרשימה" };
    };
    const { store, line, post, config } = await setup({}, undefined, judge);
    await post("/test/phone/call", { contact_id: ID });
    mkdirSync(join(config.logDir, "transcripts"), { recursive: true });
    const lines = [{ ts: "t1", role: "assistant", text: "היי רועי" }, { ts: "t2", role: "user", text: "תשלחי" }];
    writeFileSync(join(config.logDir, "transcripts", "call-1.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    line.emit("ended", { call_id: "call-1", reason: "remote", talk_sec: 20 });
    await settle();
    expect(asked).toEqual([["היי רועי", "תשלחי"]]);
    expect(store.verdicts).toEqual([["call-1", "interested", "ביקשה את הרשימה"]]);
    expect(store.log.map((l) => l[0]).indexOf("ended")).toBeGreaterThanOrEqual(0); // after the call's end was written

    const silent = await setup({}, undefined, judge);
    await silent.post("/test/phone/call", { contact_id: ID });
    silent.line.emit("ended", { call_id: "call-1", reason: "remote", talk_sec: 9 });
    await settle();
    expect(silent.store.verdicts).toEqual([]);
  });

  it("the status from the recording's transcript (Guy, 31.12): a 'not interested' the bot misheard goes to a rep", async () => {
    const live = [{ ts: "t1", role: "assistant", text: "אפשר לשלוח לך את התוכנית?" }, { ts: "t2", role: "user", text: "אני לא יודע." }];
    const right = [live[0]!, { ts: "t2", role: "user", text: "כן, בטח, תשלחי לי." }];
    const run = async (better: typeof live, outcome: string) => {
      const judged: string[][] = [];
      const judge: CallJudge = async (lines) => {
        judged.push(lines.filter((l) => l.role === "user").map((l) => l.text));
        return lines === live ? { verdict: "not_interested", note: "" } : { verdict: "interested", note: "ביקשה את התוכנית" };
      };
      const t = await setup({}, undefined, judge, {
        improveTranscript: async () => better,
        summarizeCall: async (lines) => `סיכום: ${lines.at(-1)!.text}`,
      });
      t.store.outcome = outcome;
      await t.post("/test/phone/call", { contact_id: ID });
      mkdirSync(join(t.config.logDir, "transcripts"), { recursive: true });
      writeFileSync(join(t.config.logDir, "transcripts", "call-1.jsonl"), `${live.map((l) => JSON.stringify(l)).join("\n")}\n`);
      const rec = join(t.config.logDir, "call-1.mp3");
      writeFileSync(rec, "mp3");
      t.line.emit("ended", { call_id: "call-1", reason: "remote", talk_sec: 30, recording: rec });
      await settle();
      return { ...t, judged };
    };
    // the recording says she wanted it: read again, a rep calls back, and the summary is made from the right words
    const misheard = await run(right, "NOT_INTERESTED");
    expect(misheard.judged).toEqual([["אני לא יודע."], ["כן, בטח, תשלחי לי."]]);
    expect(misheard.store.reverdicts).toEqual([["call-1", "ביקשה את התוכנית"]]);
    expect(misheard.store.callSummaries.at(-1)).toBe("סיכום: כן, בטח, תשלחי לי.");
    // the same words in the recording: nothing read again
    const same = await run(live, "NOT_INTERESTED");
    expect(same.judged).toEqual([["אני לא יודע."]]);
    expect(same.store.reverdicts).toEqual([]);
    // another result (a link sent, a callback): the status stays, only the summary is made again
    const other = await run(right, "LINK_SENT");
    expect(other.judged).toEqual([["אני לא יודע."]]);
    expect(other.store.reverdicts).toEqual([]);
    expect(other.store.callSummaries.at(-1)).toBe("סיכום: כן, בטח, תשלחי לי.");
  });

  it("nobody answered: 0 seconds (the ringing is no talk)", async () => {
    const { store, line, post } = await setup();
    await post("/test/phone/call", { contact_id: ID });
    line.emit("ended", { call_id: "call-1", reason: "no answer (40s)" });
    await settle();
    expect(store.durations).toEqual([0]);
    expect(store.answeredAtEnd).toEqual([false]); // nobody picked up
  });

  it("short notes: no summary", async () => {
    const { store, line, post } = await setup({}, async () => ["x"]);
    await post("/test/phone/call", { contact_id: ID });
    line.emit("ended", { call_id: "call-1", reason: "local" });
    await settle();
    expect(store.summaries).toEqual([]);
  });

  it("a contact's call keeps the number it was on (and its scenario) in calls", async () => {
    const { store, post } = await setup();
    await post("/test/phone/call", { contact_id: ID, scenario: "S2" });
    await settle();
    expect(store.callInfo).toEqual([["call-1", { number: "+972534271418", direction: "out", scenario: "S2" }]]);
    expect(store.testCalls).toEqual([]); // a contact's call is no test row of its own
  });

  it("a test call to a typed number is kept in calls without a contact: number, name, its end and its recording", async () => {
    const { store, line, post, config } = await setup();
    const r = await post("/test/phone/call", { number: "053-4271418", name: "גיא", scenario: "S1" });
    expect(r.json()).toMatchObject({ ok: true, call_id: "call-1" });
    await settle();
    expect(store.testCalls).toEqual([["call-1", { number: "+972534271418", direction: "out", contact_name: "גיא", scenario: "S1" }]]);
    // the line wrote the transcript (someone answered and spoke), then says the call ended with its recording
    mkdirSync(join(config.logDir, "transcripts"), { recursive: true });
    const lines = [{ ts: "t1", role: "assistant", text: "היי גיא" }, { ts: "t2", role: "user", text: "הלו" }];
    writeFileSync(join(config.logDir, "transcripts", "call-1.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    line.emit("ended", { call_id: "call-1", reason: "remote", recording: "/tmp/logs/recordings/call-1.mp3" });
    await settle();
    expect(store.callInfo).toEqual([["call-1", { duration_sec: expect.any(Number), answered: true }]]);
    expect(store.recordings).toEqual([["call-1", "/tmp/logs/recordings/call-1.mp3"]]);
    expect(store.log).toEqual([]); // nobody's record: no bot_call_started / bot_call_ended
  });

  it("an incoming call is kept too, under the caller's number; nobody answered = not answered", async () => {
    const { store, line } = await setup();
    line.callers.set("in-1", "972541112222");
    // the line's status masks the number; an outgoing call's event makes nothing (its route keeps it)
    line.emit("call", { call: { id: "call-9", direction: "out", number: "053***1418", scenario: null } });
    line.emit("call", { call: { id: "in-1", direction: "in", number: "054***2222", scenario: null } });
    await settle();
    expect(store.testCalls).toEqual([["in-1", { number: "+972541112222", direction: "in", scenario: null }]]);
    line.emit("ended", { call_id: "in-1", reason: "caller hung up" });
    await settle();
    expect(store.callInfo).toEqual([["in-1", { duration_sec: expect.any(Number), answered: false }]]);
  });

  it("the call's recording goes to the store when the call ends; a voice picked for the test reaches the line", async () => {
    const { store, line, post } = await setup();
    await post("/test/phone/call", { contact_id: ID, voice: "Leda" });
    expect((line.dialed[0] as [string, { voice?: string }])[1].voice).toBe("Leda");
    line.emit("ended", { call_id: "call-1", reason: "local", recording: "/tmp/logs/recordings/call-1.wav" });
    await settle();
    expect(store.recordings).toEqual([["call-1", "/tmp/logs/recordings/call-1.wav"]]);
  });

  it("every call uses the model the team picked (Guy, 1.12: 3.1 / 3.8 / 3.8 Extended); a test call's own model wins", async () => {
    const { store, line, app, post } = await setup();
    const got = (await app.inject({ method: "GET", url: "/api/admin/model", headers: AUTH })).json();
    expect(got).toMatchObject({ ok: true, model: null, server_model: "gemini-3.1-flash-live-preview" });
    expect(got.models).toEqual(["gemini-3.1-flash-live-preview", "gemini-3.8-live", "gemini-3.8-live-extended-thinking", "gemini-4-live", "gemini-live-1"]);
    expect(got.labels["gemini-3.8-live-extended-thinking"]).toContain("ניסיוני");
    const bad = await app.inject({ method: "POST", url: "/api/admin/model", headers: AUTH, payload: { model: "gemini-9" } });
    expect(bad.statusCode).toBe(400);
    await app.inject({ method: "POST", url: "/api/admin/model", headers: AUTH, payload: { model: "gemini-3.8-live" } });
    expect(store.model).toBe("gemini-3.8-live");
    await post("/test/phone/call", { contact_id: ID });
    expect((line.dialed[0] as [string, { model?: string }])[1].model).toBe("gemini-3.8-live"); // the dashboard's pick
    line.emit("ended", { call_id: "call-1", reason: "local" });
    await settle();
    await post("/test/phone/call", { contact_id: ID, model: "gemini-3.8-live-extended-thinking" });
    expect((line.dialed[1] as [string, { model?: string }])[1].model).toBe("gemini-3.8-live-extended-thinking"); // this call's own
    expect(mayCall("mishlav", "POST", "/api/admin/model")).toBe(false); // the model is ours
  });

  it("every call uses the voice the team picked in the dashboard; a test call's own voice wins", async () => {
    const { store, line, app, post } = await setup();
    const bad = await app.inject({ method: "POST", url: "/api/admin/voice", headers: AUTH, payload: { voice: "Nobody" } });
    expect(bad.statusCode).toBe(400);
    const set = await app.inject({ method: "POST", url: "/api/admin/voice", headers: AUTH, payload: { voice: "Leda" } });
    expect(set.json()).toMatchObject({ ok: true, voice: "Leda" });
    expect(store.voice).toBe("Leda");
    const got = await app.inject({ method: "GET", url: "/api/admin/voice", headers: AUTH });
    expect(got.json()).toMatchObject({ ok: true, voice: "Leda", server_voice: "Callirrhoe" });
    expect(got.json().voices).toContain("Laomedeia");
    // the voices that failed the team's calls are out (1.12): they can't be picked, for the bot or for a test call
    for (const out of ["Kore", "Zephyr", "Aoede", "Autonoe", "Despina", "Erinome", "Vindemiatrix", "Sulafat"]) {
      expect(got.json().voices).not.toContain(out);
      const no = await app.inject({ method: "POST", url: "/api/admin/voice", headers: AUTH, payload: { voice: out } });
      expect(no.statusCode).toBe(400);
    }
    await post("/test/phone/call", { contact_id: ID });
    expect((line.dialed[0] as [string, { voice?: string }])[1].voice).toBe("Leda");
    line.emit("ended", { call_id: "call-1", reason: "local" });
    await settle();
    await post("/test/phone/call", { contact_id: ID, voice: "Laomedeia" });
    expect((line.dialed[1] as [string, { voice?: string }])[1].voice).toBe("Laomedeia");
  });

  it("test calls without a contact (a typed number, \"שיחה אליי\") use the picked voice too; 5 voices with their words", async () => {
    const { store, line, app, post } = await setup();
    store.voice = "Achernar";
    await post("/test/phone/call", { number: "053-4271418" });
    expect((line.dialed[0] as [string, { voice?: string }])[1].voice).toBe("Achernar"); // it used to be the server's
    const got = (await app.inject({ method: "GET", url: "/api/admin/voice", headers: AUTH })).json();
    expect(got.voices).toHaveLength(5);
    expect(got.labels).toMatchObject({ Achernar: "רך", Pulcherrima: "נלהב", Callirrhoe: "רגוע" });
    expect(got.voices).not.toContain("Gacrux"); // "mature": the voice was found too old
  });

  it("a call that is not a contact's (no x-call-id) writes nothing", async () => {
    const { store, post } = await setup();
    await post("/tools/send_purchase_link", { day_id: "2027-02-21-zoom", registration: "private" });
    await settle();
    expect(store.log).toEqual([]);
  });

  it("Supabase down: the bot still gets its answer, the failure is logged", async () => {
    const { app, store, post, config } = await setup();
    store.failTools = true;
    const r = await post("/tools/send_purchase_link", { day_id: "2027-02-21-zoom", registration: "private" }, { "x-call-id": "call-9" });
    expect(r.json()).toMatchObject({ ok: true, status: "sent" });
    expect(r.json().day_he).toMatch(/^[^A-Za-z]*[א-ת][^A-Za-z]*$/); // the note on the lead names the day in Hebrew, not its id
    await settle();
    const calls = await app.inject({ method: "GET", url: "/test/calls?call_id=call-9", headers: AUTH });
    expect(calls.json().count).toBe(1); // the tool call itself
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const raw = readFileSync(join(config.logDir, "tool-calls.jsonl"), "utf8");
    expect(raw).toContain('"type":"supabase_error"');
  });

  it("never dials a contact who asked not to be called", async () => {
    const { store, line, post } = await setup();
    store.contacts.set(ID, { ...CONTACT, bot_state: { ...CONTACT.bot_state!, bot_status: "do_not_call" } });
    const r = await post("/test/phone/call", { contact_id: ID });
    expect(r.statusCode).toBe(409);
    expect(line.dialed).toEqual([]);
  });

  it("ContactEvents keeps each call's order even when an update is slow", async () => {
    const seen: string[] = [];
    const ev = new ContactEvents(new FakeStore(), () => {});
    void ev.run("c", "a", async () => { await new Promise((r) => setTimeout(r, 20)); seen.push("a"); });
    await ev.run("c", "b", async () => { seen.push("b"); });
    expect(seen).toEqual(["a", "b"]);
  });

  it("SupabaseContacts calls the SQL functions with the service key", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response('"link_sent"', { status: 200 });
    }) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co/", "service-key", fetchImpl);
    expect(await s.toolEvent("call-1", "send_purchase_link", { day_id: "d" }, { ok: true })).toBe("link_sent");
    expect(sent[0]!.url).toBe("https://x.supabase.co/rest/v1/rpc/bot_tool_event");
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({ p_call_id: "call-1", p_tool: "send_purchase_link", p_params: { day_id: "d" }, p_result: { ok: true } });
    expect((sent[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer service-key");
    await s.callStarted("call-1", ID);
    expect(JSON.parse(sent[1]!.init.body as string)).toEqual({ p_call_id: "call-1", p_gold_record_id: ID, p_origin: "manual" });
    await s.callEnded("call-1", 12.4, [new Date("2026-11-17T13:00:00Z")], { noAnswerStreakMax: 3, maxTotalCalls: 8 });
    expect(sent[2]!.url).toBe("https://x.supabase.co/rest/v1/rpc/bot_call_ended");
    expect(JSON.parse(sent[2]!.init.body as string)).toEqual({
      p_call_id: "call-1",
      p_duration_sec: 12,
      p_next_call_at: ["2026-11-17T13:00:00.000Z"],
      p_no_answer_streak_max: 3,
      p_max_total_calls: 8,
      p_answered: false,
    });
  });

  it("SupabaseContacts for the contacts screen: a counted page, the queue in its order, the latest activity", async () => {
    const urls: string[] = [];
    const row = (id: string, s: Record<string, unknown> = {}) => ({ gold_record_id: id, full_name: id, bot_state: { bot_status: "new", ...s } });
    const fetchImpl = (async (url: string) => {
      urls.push(decodeURIComponent(url));
      const u = decodeURIComponent(url);
      if (u.includes("/rpc/bot_queue")) return Response.json([{ gold_record_id: "b", due: true }, { gold_record_id: "a", due: false }]);
      if (u.includes("/bot_state?") && u.includes("last_call_at=not.is.null"))
        return Response.json([{ gold_record_id: "old", bot_status: "queued", last_call_at: "2026-11-25T08:00:00Z", gold_changed_at: null }]);
      if (u.includes("/bot_state?"))
        return Response.json([{ gold_record_id: "dup", bot_status: "duplicate", last_call_at: null, gold_changed_at: "2026-11-25T09:00:00Z" },
          { gold_record_id: "now", bot_status: "in_call", last_call_at: null, gold_changed_at: "2026-11-25T07:00:00Z" }]);
      if (u.includes("gold_record_id=in.")) return Response.json([row("a"), row("b"), row("old"), row("dup"), row("now")]);
      return new Response(JSON.stringify([row("a")]), { headers: { "content-range": "100-149/5298" } });
    }) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co", "k", fetchImpl);

    expect(await s.contactsPage({ q: "רועי", status: "new", page: 3, size: 50 })).toMatchObject({ total: 5298, contacts: [{ gold_record_id: "a" }] });
    expect(urls[0]).toContain("bot_state!inner(bot_status,"); // the table's columns only, not the notes
    expect(urls[0]).not.toContain("notes");
    expect(urls[0]).toContain("&bot_state.bot_status=eq.new&or=(full_name.ilike.\"*רועי*\"");
    expect(urls[0]).toContain("&limit=50&offset=100");

    expect((await s.queue(new Date(), ["יום עיון חשבונאות"], 50)).map((c) => [c.gold_record_id, c.due])).toEqual([["b", true], ["a", false]]);
    // the call in progress first, then the newest of a call or a change
    expect((await s.recentContacts(50)).map((c) => c.gold_record_id)).toEqual(["now", "dup", "old"]);
  });

  it("the bot's activity in a range: a call or a change in it, the latest first; a long list is read in parts", async () => {
    const urls: string[] = [];
    const ids = Array.from({ length: 320 }, (_, i) => `id${i}`);
    const fetchImpl = (async (url: string) => {
      const u = decodeURIComponent(url);
      urls.push(u);
      if (u.includes("/calls?"))
        return Response.json([
          { gold_record_id: "a", started_at: "2026-12-24T12:00:00+00:00" },
          { gold_record_id: "b", started_at: "2026-12-24T10:00:00+00:00" },
          { gold_record_id: "a", started_at: "2026-12-24T08:00:00+00:00" }, // a's earlier call: a keeps its latest
        ]);
      if (u.includes("/bot_state?")) return Response.json([{ gold_record_id: "b", gold_changed_at: "2026-12-24T13:00:00.5+00:00" }]);
      const asked = /gold_record_id=in\.\(([^)]*)\)/.exec(u)![1]!.split(",").map((x) => x.replace(/"/g, ""));
      return Response.json(asked.map((id) => ({ gold_record_id: id, full_name: id, bot_state: { bot_status: "queued" } })));
    }) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co", "k", fetchImpl);

    const from = new Date("2026-12-23T22:00:00Z"), to = new Date("2026-12-24T22:00:00Z");
    expect(await s.activityIds(from, to)).toEqual(["b", "a"]); // b changed after a's last call
    expect(urls[0]).toContain("/calls?select=gold_record_id,started_at&gold_record_id=not.is.null&gold_record_id=not.like.TEST-*");
    expect(urls[0]).toContain("&started_at=gte.2026-12-23T22:00:00.000Z&started_at=lt.2026-12-24T22:00:00.000Z");
    expect(urls[1]).toContain("&gold_changed_at=gte.2026-12-23T22:00:00.000Z&gold_changed_at=lt.2026-12-24T22:00:00.000Z");
    urls.length = 0;
    await s.activityIds(null, null); // since the launch: no bounds
    expect(urls.every((u) => !u.includes("gte.") && !u.includes("lt."))).toBe(true);

    // 320 contacts: 3 requests (150 a request), in the order asked
    urls.length = 0;
    const got = await s.contactsByIds(ids);
    expect(got.map((c) => c.gold_record_id)).toEqual(ids);
    expect(urls).toHaveLength(3);
  });

  it("the bot's callbacks booked: only callback contacts, from the given time (one line, one call at a time)", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(decodeURIComponent(url));
      return Response.json([{ callback_at: "2026-12-14T10:00:00+00:00" }]);
    }) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co", "k", fetchImpl);
    expect(await s.botCallbacks(new Date("2026-12-14T09:55:00Z"))).toEqual([new Date("2026-12-14T10:00:00Z")]);
    expect(urls[0]).toContain("/bot_state?select=callback_at&bot_status=eq.callback&callback_at=gte.2026-12-14T09:55:00.000Z");
  });

  it("the bot's callbacks: no answer in 2 s -> it gives up (the customer is waiting on the line)", async () => {
    const hang = ((_url: string, init: { signal: AbortSignal }) =>
      new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)))) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co", "k", hang);
    const t0 = Date.now();
    await expect(s.botCallbacks(new Date())).rejects.toThrow();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(Date.now() - t0).toBeLessThan(3500);
  });

  it("a category is a group of statuses (in.(...)); one status stays eq", () => {
    expect(statusFilter("do_not_call")).toBe("bot_state.bot_status=eq.do_not_call");
    expect(decodeURIComponent(statusFilter("hot_lead,company"))).toBe("bot_state.bot_status=in.(hot_lead,company)");
  });

  it("the Excel export brings the notes and only the latest call that has a summary", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(decodeURIComponent(url));
      return Response.json([]);
    }) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co", "k", fetchImpl);
    await s.contactsExport({ status: "do_not_call" });
    expect(urls[0]).toContain(",notes,bot_state!inner(");
    expect(urls[0]).toContain(",calls(summary,started_at)");
    expect(urls[0]).toContain("&calls.summary=not.is.null&calls.order=started_at.desc&calls.limit=1");
  });

  it("phone and name come from Gold's columns at dial time", () => {
    expect(["053-4271418", "053 4271418", "0534271418", "+972-53-4271418", "972534271418"].map(toE164)).toEqual(Array(5).fill("+972534271418"));
    expect(toE164("03-1234567")).toBe("+97231234567");
    expect([toE164(null), toE164(""), toE164("123")]).toEqual([null, null, null]);
    // the length by kind: mobile / VoIP 9 digits after the 0, landline 8 (real Gold rows)
    expect(["077-1234567", "08-6355777"].map(toE164)).toEqual(["+972771234567", "+97286355777"]);
    expect(["05-4344607", "025-2281098", "05444742137", "03-12345678"].map(toE164)).toEqual([null, null, null, null]);
    expect(["+972500000000", "+97235555555", "+972521234567"].map(isPlaceholderPhone)).toEqual([true, true, true]);
    expect(["+972503333312", "+972586577777", "+972534271418"].map(isPlaceholderPhone)).toEqual([false, false, false]);
    expect([firstName("  רועי   כהן "), firstName("דנה"), firstName(null), firstName(" ")]).toEqual(["רועי", "דנה", null, null]);
  });
});

describe("Gold pulls the bot's changes (GET /api/gold/changes)", () => {
  const KEY = "gold-key-0123456789abcdef";
  const get = (app: Awaited<ReturnType<typeof setup>>["app"], url: string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url, headers });

  it("without GOLD_API_KEY configured it refuses everything", async () => {
    const { app, store } = await setup({});
    expect((await get(app, "/api/gold/changes", { "x-api-key": "anything" })).statusCode).toBe(503);
    expect((await get(app, "/api/gold/changes", AUTH)).statusCode).toBe(503);
    expect(store.log).toEqual([]);
  });

  it("a wrong or missing key (or the tools secret) gets nothing", async () => {
    const { app, store } = await setup({ GOLD_API_KEY: KEY });
    expect((await get(app, "/api/gold/changes")).statusCode).toBe(401);
    expect((await get(app, "/api/gold/changes", { "x-api-key": "wrong" })).statusCode).toBe(401);
    expect((await get(app, "/api/gold/changes", AUTH)).statusCode).toBe(401);
    expect(store.log).toEqual([]);
  });

  it("returns only the Excel's 16 columns under its Hebrew headers, and `until` for the next pull", async () => {
    const { app, store, config } = await setup({ GOLD_API_KEY: KEY });
    const r = await get(app, "/api/gold/changes?since=2026-11-07T00:00:00Z", { "x-api-key": KEY });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(store.log).toEqual([["gold", "2026-11-07T00:00:00.000Z"]]);
    expect(body).toMatchObject({ since: "2026-11-07T00:00:00.000Z", until: "2026-11-08T08:00:00+00:00", count: 1 });
    const headers = Object.keys(config.settings.gold_import.columns).map((h) => h || "מזהה");
    expect(headers).toHaveLength(16);
    expect(Object.keys(body.contacts[0])).toEqual(headers);
    expect(body.contacts[0]).toMatchObject({ מזהה: ID, "שם מלא": "רועי כהן", טלפון: "053-4271418", סטטוס: "נשלח קישור" });
    expect(body.contacts[0]["הערות"]).toBe("ביקש שיחזרו אחרי 16:00\n[הערת הבוט] 08.11.2026 10:00 – נשלח קישור לרכישה: d");
  });

  it("no `since`: everything the bot ever changed; a bad `since` is refused", async () => {
    const { app, store } = await setup({ GOLD_API_KEY: KEY });
    expect((await get(app, "/api/gold/changes", { "x-api-key": KEY })).json()).toMatchObject({ since: null, count: 1 });
    expect(store.log).toEqual([["gold", undefined]]);
    expect((await get(app, "/api/gold/changes?since=yesterday", { "x-api-key": KEY })).statusCode).toBe(400);
  });

  it("the dashboard sees the same payload behind the tools secret", async () => {
    const { app } = await setup({ GOLD_API_KEY: KEY });
    const dash = (await get(app, "/test/gold/changes", AUTH)).json();
    const gold = (await get(app, "/api/gold/changes", { "x-api-key": KEY })).json();
    expect(dash).toEqual(gold);
    expect((await get(app, "/test/gold/changes", { "x-api-key": KEY })).statusCode).toBe(401);
  });

  it("toGoldRecord: the record id goes under record_id_key, nothing else is added", () => {
    const gi = { record_id_key: "ID", columns: { "": "gold_record_id", "שם מלא": "full_name" } };
    const extra = { ...GOLD, bot_status: "link_sent" } as unknown as Contact;
    expect(toGoldRecord(extra, gi)).toEqual({ ID: ID, "שם מלא": "רועי כהן" });
  });
});
