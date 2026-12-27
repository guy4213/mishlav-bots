import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readXlsxFile from "read-excel-file/node";
import { describe, expect, it } from "vitest";
import type {
  AdminStore,
  CallLimits,
  CallOrigin,
  CallRow,
  CallsQuery,
  ContactRecord,
  ContactsQuery,
  ContactStore,
  DashboardSummary,
  RepTask,
  RepTaskRow,
  RepTasksQuery,
  NewContact,
  Contact,
} from "../src/contacts";
import { mayCall } from "../src/access";
import { searchFilter, toE164 } from "../src/contacts";
import { activityRange, dayStart, periodRange } from "../src/routes/admin";
import { buildServer } from "../src/server";
import type { TranscriptLine } from "../src/transcripts";
import { AUTH, FIXED_NOW, SECRET, testConfig } from "./helpers";

const ID = "a000000000000001demo";
const TASK_ID = "6f1c2b9e-1a2b-4c3d-8e9f-0123456789ab";
const DAY = "2027-02-21-zoom";

const CONTACT: ContactRecord = {
  gold_record_id: ID,
  national_id: null,
  company: null,
  full_name: "רועי כהן",
  email: null,
  phone: "053-4271418",
  phone2: null,
  phone3: null,
  notes: null,
  city: null,
  address: null,
  address2: null,
  department: null,
  requested_course: null,
  source: null,
  status: null,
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

const call = (call_id: string, origin: CallOrigin, extra: Partial<CallRow> = {}): CallRow => ({
  call_id,
  gold_record_id: ID,
  started_at: "2026-11-08T07:00:00Z",
  duration_sec: 42,
  outcome: "LINK_SENT",
  reason: null,
  summary: null,
  answered: true,
  origin,
  full_name: "רועי כהן",
  ...extra,
});

const TASK: RepTask = {
  id: TASK_ID,
  gold_record_id: ID,
  call_id: "call-a",
  reason: "wants_human",
  callback_at: null,
  note: "רוצה לדבר עם נציג",
  done: false,
  created_at: "2026-11-08T07:01:00Z",
};

/** Supabase in memory: the contacts and what the dashboard reads. */
class FakeStore implements ContactStore, AdminStore {
  calls_: CallRow[] = [call("call-a", "dialer"), call("call-b", "manual", { outcome: null, answered: false })];
  transcripts = new Map<string, TranscriptLine[]>();
  tasks: RepTask[] = [{ ...TASK }];
  asked: unknown[][] = [];
  failTools = false;
  admin: Record<string, unknown> = { rep_next_day_only: true, biz_open: null, biz_close: null, biz_days: null };
  async adminSettings() {
    return { ...this.admin } as never;
  }
  async setAdminSettings(patch: object) {
    Object.assign(this.admin, patch);
    return { ...this.admin } as never;
  }
  async list() {
    return [CONTACT];
  }
  async get(id: string) {
    return id === ID ? CONTACT : null;
  }
  async callStarted() {}
  async toolEvent() {
    if (this.failTools) throw new Error("supabase down");
    return null;
  }
  async callEnded(_c: string, _s: number, _n: Date[], _l: CallLimits) {
    return null;
  }
  async goldChanges() {
    return { until: "", contacts: [] };
  }
  async callNumber(callId: string) {
    return callId === "call-a" ? "053-4271418" : null;
  }
  async saveTranscript(callId: string, lines: TranscriptLine[]) {
    this.transcripts.set(callId, lines);
  }
  statuses: [string, string | null][] = [];
  live = new Map<string, TranscriptLine[]>();
  async saveTranscriptStatus(callId: string, status: "improving" | null) {
    this.statuses.push([callId, status]);
  }
  async saveBetterTranscript(callId: string, lines: TranscriptLine[], live: TranscriptLine[]) {
    this.transcripts.set(callId, lines);
    this.live.set(callId, live);
    this.statuses.push([callId, "improved"]);
  }
  async contactsPage(query: ContactsQuery) {
    this.asked.push(["page", query]);
    return { contacts: [CONTACT], total: 123 };
  }
  added: NewContact[] = [];
  async contactsExport(query: Pick<ContactsQuery, "q" | "status"> & { ids?: string[] }) {
    this.asked.push(["export", query]);
    return [
      {
        ...CONTACT,
        full_name: 'רועי "הגדול", כהן',
        status: "להסרה",
        notes:
          "נציג: חזר ממילואים\n[סיכום הבוט] 30.11.2026 10:00 – 4 הביעו עניין – ✓ שיחה\n[הערת הבוט] 1.12.2026 09:00 – 4 הביעו עניין – ביקש שנחזור\n[הערת הבוט] 2.12.2026 09:00 – 1 הסרות – ביקש לא להתקשר",
        requested_course: "יום עיון חשבונאות",
        bot_state: { ...CONTACT.bot_state!, attempts: 2, ever_answered: true },
        calls: [{ summary: "ביקש להסיר אותו מהרשימה.", started_at: "2026-12-01T07:00:00Z" }],
      },
      // the bot talked with them, no lines of its own in the notes: the last call's summary
      {
        ...CONTACT,
        gold_record_id: "b2",
        full_name: "דנה לוי",
        phone: "+972521112233",
        bot_state: { ...CONTACT.bot_state!, ever_answered: true },
        calls: [{ summary: "רוצה לחשוב, לחזור בעוד יומיים.", started_at: "2026-12-01T08:00:00Z" }],
      },
      // never called: no note of the bot, not in the file
      { ...CONTACT, gold_record_id: "c3", full_name: "לא חויג" },
      // called, never answered: in the file too, with its note (Guy, 27.12)
      { ...CONTACT, gold_record_id: "d4", full_name: "לא ענה", phone: "+972541112222", notes: "[הערת הבוט] 27.12.2026 09:00 – 7 לא ענה – לא ענה" },
    ];
  }
  async contactsByPhone(phone: string) {
    return toE164(phone) === toE164(CONTACT.phone) ? [CONTACT] : [];
  }
  async addContact(c: NewContact) {
    this.added.push(c);
  }
  inserted: Contact[] = [];
  // what is here: the sample file's first lead, with the test phone
  importHere = { ids: new Set(["a000000000000001demo"]), phones: new Map([["+972534271418", "a000000000000001demo"]]) };
  async importKeys() {
    return this.importHere;
  }
  async insertContacts(rows: Contact[]) {
    this.inserted.push(...rows);
  }
  async recentContacts(limit: number) {
    this.asked.push(["recent", limit]);
    return [CONTACT];
  }
  async activityIds(from: Date | null, to: Date | null) {
    this.asked.push(["activity", from?.toISOString() ?? null, to?.toISOString() ?? null]);
    return [ID];
  }
  async contactsByIds(ids: string[]) {
    this.asked.push(["byIds", ids]);
    return ids.map((id) => ({ ...CONTACT, gold_record_id: id }));
  }
  async queue(_now: Date, courses: string[], limit: number) {
    this.asked.push(["queue", courses, limit]);
    return [{ ...CONTACT, due: true }];
  }
  async summary(start: Date, courses?: string[], until?: Date | null): Promise<DashboardSummary> {
    this.asked.push(until ? ["summary", start.toISOString(), courses, until.toISOString()] : ["summary", start.toISOString(), courses]);
    return {
      day_start: start.toISOString(),
      today: { total: 1, answered: 1, no_result: 0, outcomes: { LINK_SENT: 1 }, manual_total: 1 },
      funnel: { new: 9, in_queue: 0, handled: 1, closed: 0 },
      by_status: { new: 9, link_sent: 1 },
      contacts_total: 10,
      due_now: 9,
      open_rep_tasks: 1,
      next_due: [{ gold_record_id: ID, full_name: "רועי כהן", bot_status: "new", next_call_at: null }],
    };
  }
  async contactCalls(id: string) {
    return this.calls_.filter((c) => c.gold_record_id === id);
  }
  async contactRepTasks(id: string) {
    return this.tasks.filter((t) => t.gold_record_id === id);
  }
  async calls(query: CallsQuery) {
    this.asked.push(["calls", query]);
    const calls = this.calls_.filter((c) => !query.origin || c.origin === query.origin);
    return { calls, total: calls.length };
  }
  async call(callId: string) {
    const c = this.calls_.find((x) => x.call_id === callId);
    return c ? { ...c, transcript: this.transcripts.get(callId) ?? null } : null;
  }
  async repTasks({ openOnly }: RepTasksQuery) {
    const tasks: RepTaskRow[] = this.tasks.filter((t) => !openOnly || !t.done).map((t) => ({ ...t, full_name: "רועי כהן", phone: "053-4271418" }));
    return { tasks, total: tasks.length };
  }
  async repTaskDone(id: string) {
    const t = this.tasks.find((x) => x.id === id);
    if (!t) return null;
    t.done = true;
    return t;
  }
}

/** The phone line: dial() -> call-1, then 'ended'; its log ring (line.recent). */
class FakeLine extends EventEmitter {
  recent: { seq: number; ts: string; call_id: string | null; text: string }[] = [];
  busyWith: string | null = null;
  async dial() {
    return { call_id: "call-1" };
  }
  status() {
    return { registered: true, busy: !!this.busyWith, call: this.busyWith ? { id: this.busyWith } : null };
  }
  numberFor() {
    return null;
  }
  say(text: string, callId: string | null = null) {
    this.recent.push({ seq: this.recent.length + 1, ts: FIXED_NOW.toISOString(), call_id: callId, text });
  }
}

async function setup(env: NodeJS.ProcessEnv = {}, withStore = true, extra: Partial<Parameters<typeof buildServer>[1]> = {}) {
  const store = new FakeStore();
  const line = new FakeLine();
  const config = testConfig();
  // no `whatsapp`: the sender comes from `env` ({} = log only, nothing is sent) and its lines reach the live log
  const app = await buildServer(config, {
    now: () => FIXED_NOW,
    logger: false,
    env,
    contacts: withStore ? store : undefined,
    admin: withStore ? store : undefined,
    phone: { line: line as never, reason: null },
    ...extra,
  });
  const get = async (url: string) => app.inject({ method: "GET", url, headers: AUTH });
  const post = async (url: string, payload: object = {}, headers: Record<string, string> = {}) =>
    app.inject({ method: "POST", url, headers: { ...AUTH, ...headers }, payload });
  return { app, store, line, config, get, post };
}

const settle = () => new Promise((r) => setTimeout(r, 80));

describe("management API (/api/admin)", () => {
  it("every route needs the secret", async () => {
    const { app } = await setup();
    for (const url of ["/api/admin/env", "/api/admin/summary", "/api/admin/contacts", "/api/admin/calls", "/api/admin/rep-tasks", "/api/admin/logs"]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
    expect((await app.inject({ method: "POST", url: `/api/admin/rep-tasks/${TASK_ID}/done` })).statusCode).toBe(401);
  });

  it("env tells production from local, without any secret value", async () => {
    const prodEnv = { RENDER: "true", RENDER_GIT_COMMIT: "abcdef1234567890", GOLD_API_KEY: "gold-key-do-not-show", TOOLS_SECRET: SECRET };
    const prod = await (await setup(prodEnv)).get("/api/admin/env");
    expect(prod.json()).toEqual({
      ok: true,
      env: "production",
      host: "Render",
      commit: "abcdef1",
      phone_line: { available: true, registered: true, reason: null },
      supabase: true,
      whatsapp_provider: "log",
      gold_api_key_set: true,
      dialer_only_numbers: false,
      timezone: "Asia/Jerusalem",
    });
    expect(prod.body).not.toContain("gold-key-do-not-show");
    expect(prod.body).not.toContain(SECRET);

    const local = (await (await setup({}, false)).get("/api/admin/env")).json();
    expect(local).toMatchObject({ env: "local", host: null, commit: null, supabase: false, gold_api_key_set: false });

    // our own server (scripts/server/mishlav-bots.service) names itself
    const ours = (await (await setup({ SERVER_NAME: "DigitalOcean", TOOLS_SECRET: SECRET })).get("/api/admin/env")).json();
    expect(ours).toMatchObject({ env: "production", host: "DigitalOcean" });
  });

  it("the overview's period, in Israel time: the last 7 / 30 days with today, a range takes all of its last day", async () => {
    const tz = "Asia/Jerusalem"; // FIXED_NOW = Sunday 8.11.2026 10:00 in Israel (UTC+2)
    const iso = (r: { start: Date; until: Date | null }) => [r.start.toISOString(), r.until?.toISOString() ?? null];
    expect(iso(periodRange("today", FIXED_NOW, tz))).toEqual(["2026-11-07T22:00:00.000Z", null]);
    expect(iso(periodRange("week", FIXED_NOW, tz))).toEqual(["2026-11-01T22:00:00.000Z", null]); // 2.11 .. 8.11: 7 days
    expect(iso(periodRange("month", FIXED_NOW, tz))).toEqual(["2026-10-09T21:00:00.000Z", null]); // 10.10 .. 8.11: 30 days (still summer time: UTC+3)
    // not restarting on the 1st: Dec 1 (22:00 UTC on Nov 30 is its midnight in Israel) still has Nov 2 .. Dec 1
    expect(iso(periodRange("month", new Date("2026-12-01T19:00:00Z"), tz))[0]).toBe("2026-11-01T22:00:00.000Z");
    expect(iso(periodRange("all", FIXED_NOW, tz))).toEqual(["1970-01-01T00:00:00.000Z", null]);
    expect(iso(periodRange("custom", FIXED_NOW, tz, "2026-11-01", "2026-11-07"))).toEqual(["2026-10-31T22:00:00.000Z", "2026-11-07T22:00:00.000Z"]);
    expect(periodRange("custom", FIXED_NOW, tz, "bad", "2026-11-07").period).toBe("today"); // no range: today
    expect(periodRange(undefined, FIXED_NOW, tz).period).toBe("today");
  });

  it("summary for a period: the range goes to the database, and the answer says which period it is", async () => {
    const { get, store } = await setup();
    const r = await get("/api/admin/summary?period=custom&from=2026-11-01&to=2026-11-07");
    expect(r.json().period).toEqual({ name: "custom", start: "2026-10-31T22:00:00.000Z", until: "2026-11-07T22:00:00.000Z" });
    expect(store.asked).toEqual([["summary", "2026-10-31T22:00:00.000Z", ["יום עיון חשבונאות"], "2026-11-07T22:00:00.000Z"]]);
  });

  it("a category filters by its statuses; every view exports the list it shows", async () => {
    const { get, store } = await setup();
    await get("/api/admin/contacts?view=all&status=link_sent,hot_lead");
    expect(store.asked).toContainEqual(["page", expect.objectContaining({ status: "link_sent,hot_lead" })]);
    await get("/api/admin/contacts?view=all&status=link_sent;drop");
    expect(store.asked).toContainEqual(["page", expect.objectContaining({ status: undefined })]); // not a status list
    const q = await get("/api/admin/contacts-export?view=queue");
    expect(q.statusCode).toBe(200);
    expect(q.headers["content-disposition"]).toContain('filename="contacts-queue-');
    expect(store.asked).toContainEqual(["queue", ["יום עיון חשבונאות"], 50]);
    expect(store.asked).toContainEqual(["export", { ids: [ID] }]);
  });

  it("the bot's activity by day: one day, a range (both days included), or everything since the launch (Guy, 26.12)", async () => {
    const TZ = "Asia/Jerusalem";
    // a day in Israel: from its midnight (UTC+2 in winter) to the next one
    expect(activityRange({ day: "2026-12-24" }, TZ)).toEqual({
      from: new Date("2026-12-23T22:00:00Z"),
      to: new Date("2026-12-24T22:00:00Z"),
      name: "2026-12-24",
    });
    // a range across the month's end, given backwards: the earlier day first, the later one included
    expect(activityRange({ from: "2027-01-02", to: "2026-12-30" }, TZ)).toEqual({
      from: new Date("2026-12-29T22:00:00Z"),
      to: new Date("2027-01-02T22:00:00Z"),
      name: "2026-12-30_2027-01-02",
    });
    expect(activityRange({ day: "all" }, TZ)).toEqual({ from: null, to: null, name: "all" });
    // nothing asked, or not a date: the latest ones, as before
    expect(activityRange({}, TZ)).toBeUndefined();
    expect(activityRange({ day: "2026-12-24;drop" }, TZ)).toBeUndefined();
    expect(activityRange({ from: "2026-12-24" }, TZ)).toBeUndefined();

    const { get, store } = await setup();
    const r = (await get("/api/admin/contacts?view=activity&day=2026-11-08")).json();
    expect(r).toMatchObject({ view: "activity", total: 1, contacts: [{ gold_record_id: ID }] });
    expect(store.asked).toEqual([["activity", "2026-11-07T22:00:00.000Z", "2026-11-08T22:00:00.000Z"], ["byIds", [ID]]]);
    // the file: the same day, named by it
    const x = await get("/api/admin/contacts-export?view=activity&from=2026-11-01&to=2026-11-08");
    expect(x.statusCode).toBe(200);
    expect(x.headers["content-disposition"]).toContain('filename="contacts-activity-2026-11-01_2026-11-08-');
    expect(store.asked).toContainEqual(["activity", "2026-10-31T22:00:00.000Z", "2026-11-08T22:00:00.000Z"]);
    expect(store.asked).toContainEqual(["export", { ids: [ID] }]);
  });

  it("calls: Mishlav's users get the calls with customers only, not our tests (Guy, 26.12)", async () => {
    const { app, store } = await setup();
    await app.inject({ method: "GET", url: "/api/admin/calls", headers: { ...AUTH, "x-view-as": "mishlav" } });
    expect(store.asked).toEqual([["calls", { origin: null, recorded: false, realOnly: true, q: undefined, kind: null, page: 1, size: 50 }]]);
  });

  it("summary asks for today from midnight in Israel", async () => {
    const { get, store } = await setup();
    const r = await get("/api/admin/summary");
    expect(r.json()).toMatchObject({ ok: true, summary: { funnel: { new: 9, handled: 1 }, open_rep_tasks: 1 } });
    // FIXED_NOW = 10:00 in Israel (UTC+2) -> the day starts at 22:00 UTC the day before
    // only the courses the dialer calls are counted in its queue (settings dialing.requested_courses)
    expect(store.asked).toEqual([["summary", "2026-11-07T22:00:00.000Z", ["יום עיון חשבונאות"]]]);
    expect(dayStart(new Date("2026-07-01T21:30:00Z"), "Asia/Jerusalem").toISOString()).toBe("2026-07-01T21:00:00.000Z"); // summer, UTC+3
  });

  it("without Supabase the data routes say so", async () => {
    const { get } = await setup({}, false);
    expect((await get("/api/admin/summary")).statusCode).toBe(409);
    expect((await get("/api/admin/calls")).json().error).toBe("no_supabase");
    expect((await get("/api/admin/rep-tasks")).statusCode).toBe(409);
    expect((await get("/api/admin/contacts")).json()).toEqual({ ok: true, available: false, view: "all", contacts: [], total: 0 });
  });

  it("contacts: the list, and one contact with its tasks and calls", async () => {
    const { get } = await setup();
    expect((await get("/api/admin/contacts")).json().contacts.map((c: ContactRecord) => c.gold_record_id)).toEqual([ID]);
    const one = (await get(`/api/admin/contacts/${ID}`)).json();
    expect(one.contact).toMatchObject({ gold_record_id: ID, bot_state: { bot_status: "new" }, rep_tasks: [{ id: TASK_ID, note: "רוצה לדבר עם נציג" }] });
    expect(one.calls.map((c: CallRow) => c.call_id)).toEqual(["call-a", "call-b"]);
    expect((await get("/api/admin/contacts/nobody")).statusCode).toBe(404);
    // Gold's ids hold any sign (27.12: Ronit's ends with a backslash, a third of the contacts have one): looked up
    expect((await get(`/api/admin/contacts/${encodeURIComponent("100126585880581409U\\")}`)).statusCode).toBe(404);
    expect((await get(`/api/admin/contacts/${encodeURIComponent("A1 /(x),#?")}`)).statusCode).toBe(404);
    expect((await get("/api/admin/contacts/bad%01id")).statusCode).toBe(400);
  });

  it("contacts' three views: the bot's activity, the dialer's queue (its courses), all - searched and paged in the database", async () => {
    const { get, store } = await setup();
    expect((await get("/api/admin/contacts?view=activity")).json()).toMatchObject({ view: "activity", total: 1 });
    expect((await get("/api/admin/contacts?view=queue")).json()).toMatchObject({ view: "queue", contacts: [{ gold_record_id: ID, due: true }] });
    const all = (await get(`/api/admin/contacts?q=${encodeURIComponent(" רועי ")}&status=new&page=3`)).json();
    expect(all).toMatchObject({ view: "all", total: 123, page: 3, page_size: 50, pages: 3 });
    // a bad status / page is ignored, never sent to the database
    await get("/api/admin/contacts?status=new);drop&page=-2");
    expect(store.asked).toEqual([
      ["recent", 50],
      ["queue", ["יום עיון חשבונאות"], 50],
      ["page", { q: "רועי", status: "new", page: 3, size: 50 }],
      ["page", { q: undefined, status: undefined, page: 1, size: 50 }],
    ]);
  });

  it("the export for Gold (Guy, 14.12): everyone the bot wrote a note on (27.12), Mishlav's five columns, an .xlsx; open to Mishlav's users", async () => {
    const { get, store } = await setup();
    const r = await get(`/api/admin/contacts-export?q=${encodeURIComponent("רועי")}&status=do_not_call`);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("spreadsheetml");
    expect(r.headers["content-disposition"]).toBe('attachment; filename="contacts-do_not_call-2026-11-08.xlsx"');
    const rows = ((await readXlsxFile(r.rawPayload)) as unknown as { data: unknown[][] }[])[0]?.data;
    expect(rows).toEqual([
      ["StudentName", "MobilePhone", "course", "source", "note"],
      // the phone as text (its leading 0 kept); the bot's lines in the note, newest first (its category = the current
      // status, for Excel's filter); the reps' own left out (in Gold already)
      [
        'רועי "הגדול", כהן',
        "0534271418",
        "יום עיון חשבונאות",
        "בוט",
        "[הערת הבוט] 2.12.2026 09:00 – 1 הסרות – ביקש לא להתקשר\n[הערת הבוט] 1.12.2026 09:00 – 4 הביעו עניין – ביקש שנחזור\n[סיכום הבוט] 30.11.2026 10:00 – 4 הביעו עניין – ✓ שיחה",
      ],
      ["דנה לוי", "0521112233", null, "בוט", "רוצה לחשוב, לחזור בעוד יומיים."],
      ["לא ענה", "0541112222", null, "בוט", "[הערת הבוט] 27.12.2026 09:00 – 7 לא ענה – לא ענה"],
    ]);
    expect(store.asked).toContainEqual(["export", { q: "רועי", status: "do_not_call" }]);
    expect(mayCall("mishlav", "GET", "/api/admin/contacts-export")).toBe(true);
  });

  it("Gold's Excel: a summary first, and only on commit the new leads load (Guy, 1.12)", async () => {
    const { app, store } = await setup();
    const file = readFileSync(join(__dirname, "..", "fixtures", "gold-sample.xlsx"));
    const send = (url: string, payload: Buffer) =>
      app.inject({ method: "POST", url, headers: { ...AUTH, "content-type": "application/octet-stream" }, payload });
    // all 10 sample leads are on the test phone, which is already here: 1 existing (same id), 9 duplicates
    const preview = await send("/api/admin/contacts-import", file);
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ ok: true, committed: false, rows: 10, new: 0, existing: 1, duplicates: 9 });
    expect(preview.json().duplicate_list[0]).toMatchObject({ phone: "0534271418", same_as: "a000000000000001demo" });
    expect(store.inserted).toEqual([]);
    const commit = await send("/api/admin/contacts-import?commit=1", file);
    expect(commit.json()).toMatchObject({ committed: true, new: 0 });
    expect(store.inserted).toEqual([]); // nothing new: nothing written
    store.importHere = { ids: new Set(), phones: new Map() }; // an empty database: the first loads, 9 are its duplicates
    const first = await send("/api/admin/contacts-import?commit=1", file);
    expect(first.json()).toMatchObject({ committed: true, new: 1, new_dialed: 1, duplicates: 9 });
    expect(store.inserted.map((c) => c.gold_record_id)).toEqual(["a000000000000001demo"]);
    const bad = await send("/api/admin/contacts-import", Buffer.from("not excel"));
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe("bad_file");
    expect(mayCall("mishlav", "POST", "/api/admin/contacts-import")).toBe(true);
  });

  it("a lead added by hand: dialed like Gold's leads, the phone written as Gold writes it, never twice", async () => {
    const { post, store } = await setup();
    const ok = await post("/api/admin/contacts", { full_name: "דנה לוי", phone: "+972-52-626-8866", notes: "התקשרה למכללה", day_id: DAY });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().gold_record_id).toMatch(/^MANUAL-[A-Z0-9]+$/);
    expect(store.added[0]).toMatchObject({
      full_name: "דנה לוי",
      phone: "0526268866",
      requested_course: "יום עיון חשבונאות", // the dialer calls only its courses
      source: "דשבורד – הוזן ידנית",
      interested_day_id: DAY,
      notes: expect.stringMatching(/^\[הוזן ידנית בדשבורד .+\] התקשרה למכללה$/),
    });
    const twice = await post("/api/admin/contacts", { full_name: "רועי", phone: "0534271418" });
    expect(twice.statusCode).toBe(409);
    expect(twice.json()).toMatchObject({ error: "phone_exists", gold_record_id: ID });
    expect((await post("/api/admin/contacts", { full_name: "x y", phone: "123456789" })).json().error).toBe("invalid_number");
    expect((await post("/api/admin/contacts", { phone: "0526268866" })).statusCode).toBe(400);
    expect(store.added).toHaveLength(1);
    expect(mayCall("mishlav", "POST", "/api/admin/contacts")).toBe(true);
  });

  it("the push channel: 'contacts' once for a burst of updates, open to Mishlav's users too", async () => {
    const config = testConfig();
    const store = new FakeStore();
    const app = await buildServer(config, { now: () => FIXED_NOW, logger: false, env: {}, contacts: store, admin: store, phone: { line: new FakeLine() as never, reason: null } });
    await app.listen({ port: 0, host: "127.0.0.1" });
    try {
      const { port } = app.server.address() as { port: number };
      const ctrl = new AbortController();
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/stream`, { headers: AUTH, signal: ctrl.signal });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = res.body!.getReader();
      let text = "";
      const until = async (s: string) => {
        while (!text.includes(s)) text += new TextDecoder().decode((await reader.read()).value);
      };
      await until("event: hello");
      // a rep task done, twice in a row: one message
      await app.inject({ method: "POST", url: `/api/admin/rep-tasks/${TASK_ID}/done`, headers: AUTH });
      await app.inject({ method: "POST", url: `/api/admin/rep-tasks/${TASK_ID}/done`, headers: AUTH });
      await until("event: contacts");
      await new Promise((r) => setTimeout(r, 400));
      expect(text.split("event: contacts").length - 1).toBe(1);
      ctrl.abort();
    } finally {
      await app.close();
    }
    expect(mayCall("mishlav", "GET", "/api/admin/stream")).toBe(true);
  });

  it("the search: text in the name, email, course...; digits also by the phone's last 7", () => {
    expect(searchFilter("רועי")).toContain('full_name.ilike."*רועי*"');
    expect(searchFilter("0526268866")).toContain('phone.ilike."*6268866*"');
    expect(searchFilter("053").match(/(^|,|\()phone\.ilike/g)).toHaveLength(1); // under 4 digits: the text match only
    expect(searchFilter('a"b')).toContain('full_name.ilike."*a\\"b*"'); // quotes escaped for PostgREST
  });

  it("calls: filtered by origin (dialer = the real work, manual = tests), limit capped", async () => {
    const { get, store } = await setup();
    const ids = async (q: string) => (await get(`/api/admin/calls${q}`)).json().calls.map((c: CallRow) => c.call_id);
    expect(await ids("")).toEqual(["call-a", "call-b"]);
    expect(await ids("?origin=dialer")).toEqual(["call-a"]);
    expect(await ids("?origin=manual")).toEqual(["call-b"]);
    expect(await ids("?origin=all&recorded=1&page=2")).toEqual(["call-a", "call-b"]);
    expect(store.asked).toEqual([
      ["calls", { origin: null, recorded: false, realOnly: false, q: undefined, kind: null, page: 1, size: 50 }],
      ["calls", { origin: "dialer", recorded: false, realOnly: false, q: undefined, kind: null, page: 1, size: 50 }],
      ["calls", { origin: "manual", recorded: false, realOnly: false, q: undefined, kind: null, page: 1, size: 50 }],
      ["calls", { origin: null, recorded: true, realOnly: false, q: undefined, kind: null, page: 2, size: 50 }],
    ]);
    expect((await get("/api/admin/calls?origin=dialer")).json()).toMatchObject({
      origin: "dialer",
      calls: [{ full_name: "רועי כהן", outcome: "LINK_SENT" }],
      total: 1,
      page: 1,
      pages: 1,
    });
  });

  it("one call: the stored transcript first, else this server's file; plus the bot's tool actions", async () => {
    const { get, post, store, config } = await setup();
    const dir = join(config.logDir, "transcripts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "call-a.jsonl"), `${JSON.stringify({ ts: "t1", role: "user", text: "מהקובץ" })}\n`);
    await post("/tools/get_day_info", { day_id: DAY }, { "x-call-id": "call-a" });

    const fromFile = (await get("/api/admin/calls/call-a")).json();
    expect(fromFile).toMatchObject({ ok: true, live: false, transcript_source: "file", call: { call_id: "call-a", origin: "dialer" } });
    expect(fromFile.call.transcript).toBeUndefined();
    expect(fromFile.transcript).toEqual([{ ts: "t1", role: "user", text: "מהקובץ" }]);
    expect(fromFile.tools).toMatchObject([{ tool: "get_day_info", ok: true, call_id: "call-a" }]);

    store.transcripts.set("call-a", [{ ts: "t0", role: "assistant", text: "מהמסד" }]);
    const fromDb = (await get("/api/admin/calls/call-a")).json();
    expect(fromDb.transcript_source).toBe("db");
    expect(fromDb.transcript[0].text).toBe("מהמסד");

    // a scenario test to a plain number has no calls row, only this server's files
    writeFileSync(join(dir, "phone-x.jsonl"), `${JSON.stringify({ ts: "t", role: "assistant", text: "שלום" })}\n`);
    expect((await get("/api/admin/calls/phone-x")).json()).toMatchObject({ call: null, transcript_source: "file" });
    expect((await get("/api/admin/calls/nothing-here")).statusCode).toBe(404);
    expect((await get("/api/admin/calls/..%2F..%2F.env")).statusCode).toBe(400);
  });

  it("rep tasks: open ones with the contact's name and phone; done", async () => {
    const { get, post } = await setup();
    expect((await get("/api/admin/rep-tasks?open=1")).json()).toMatchObject({
      tasks: [{ id: TASK_ID, full_name: "רועי כהן", phone: "053-4271418" }],
      total: 1,
      pages: 1,
    });
    const done = await post(`/api/admin/rep-tasks/${TASK_ID}/done`);
    expect(done.json()).toMatchObject({ ok: true, task: { id: TASK_ID, done: true } });
    expect((await get("/api/admin/rep-tasks?open=1")).json().tasks).toEqual([]);
    expect((await get("/api/admin/rep-tasks?open=0")).json().tasks).toHaveLength(1);
    expect((await post("/api/admin/rep-tasks/00000000-0000-0000-0000-000000000000/done")).statusCode).toBe(404);
    expect((await post("/api/admin/rep-tasks/not-a-uuid/done")).statusCode).toBe(400);
  });

  it("logs: the line's lines and the server's events in one stream, one sequence, since=", async () => {
    const { get, post, line, store } = await setup();
    line.say("📞 calling +97253***1418…", "call-a");
    await post("/tools/send_purchase_link", { day_id: DAY, registration: "private" }, { "x-call-id": "call-a" }); // WhatsApp (log only: not sent) + tool
    store.failTools = true;
    await post("/tools/get_day_info", { day_id: DAY }, { "x-call-id": "call-a" }); // its Supabase update fails
    await settle();
    line.say("call ended", "call-a");

    const all = (await get("/api/admin/logs")).json();
    expect(all.env).toBe("local");
    const kinds = all.lines.map((l: { kind: string }) => l.kind);
    expect(kinds[0]).toBe("line");
    expect(kinds).toEqual(expect.arrayContaining(["whatsapp", "tool", "error"]));
    expect(kinds.at(-1)).toBe("line");
    expect(all.lines.map((l: { seq: number }) => l.seq)).toEqual(all.lines.map((_: unknown, i: number) => i + 1));
    const wa = all.lines.find((l: { kind: string }) => l.kind === "whatsapp");
    expect(wa.text).toContain("+97253***1418"); // masked, never the full number
    expect(JSON.stringify(all)).not.toContain("534271418");
    // (the link itself was not sent - no Texter keys - which is an error line too)
    expect(all.lines.find((l: { kind: string; text: string }) => l.kind === "error" && l.text.includes("supabase down"))).toMatchObject({ call_id: "call-a" });

    const later = (await get(`/api/admin/logs?since=${all.seq}`)).json();
    expect(later.lines).toEqual([]);
    line.say("waiting for calls…");
    const next = (await get(`/api/admin/logs?since=${all.seq}`)).json();
    expect(next.lines).toMatchObject([{ seq: all.seq + 1, kind: "line", text: "waiting for calls…" }]);
  });

  it("a contact call's transcript is stored in the database at its end, card numbers removed", async () => {
    const { post, store, line, config } = await setup();
    expect((await post("/test/phone/call", { contact_id: ID })).json()).toMatchObject({ ok: true, call_id: "call-1" });
    const dir = join(config.logDir, "transcripts");
    mkdirSync(dir, { recursive: true });
    const lines = [
      { ts: "t1", role: "assistant", text: "שלום רועי" },
      { ts: "t2", role: "user", text: "הכרטיס שלי 4580 1234 5678 9012 תוקף 12/28" },
      { ts: "t3", role: "user", text: "והטלפון 0534271418" },
    ];
    writeFileSync(join(dir, "call-1.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    line.emit("ended", { call_id: "call-1", reason: "bye" });
    await settle();
    const saved = store.transcripts.get("call-1")!;
    expect(saved.map((l) => l.role)).toEqual(["assistant", "user", "user"]);
    expect(saved[1]!.text).not.toMatch(/\d{4}[ -]?\d{4}[ -]?\d{4}/);
    expect(saved[1]!.text).toContain("תוקף 12/28");
    expect(saved[2]!.text).toContain("0534271418"); // a phone (10 digits) is not a card
  });

  it("after the call the transcript is made again from the recording: 'improving', then the better one (the live one kept)", async () => {
    const asked: { mime: string; bytes: number; lines: number }[] = [];
    const improveTranscript = async (audio: Buffer, mime: string, lines: TranscriptLine[]) => {
      asked.push({ mime, bytes: audio.length, lines: lines.length });
      return [lines[0]!, { ts: "t1", role: "user", text: "בסדר" }];
    };
    const { post, store, line, config } = await setup({}, true, { improveTranscript });
    expect((await post("/test/phone/call", { contact_id: ID })).json()).toMatchObject({ ok: true, call_id: "call-1" });
    const dir = join(config.logDir, "transcripts");
    mkdirSync(dir, { recursive: true });
    const live = [
      { ts: "t1", role: "assistant", text: "היי רועי, מה נשמע?" },
      { ts: "t2", role: "user", text: "Très bien." },
    ];
    writeFileSync(join(dir, "call-1.jsonl"), live.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const recording = join(config.logDir, "call-1.mp3");
    writeFileSync(recording, Buffer.from([0xff, 0xf3, 1, 2]));
    line.emit("ended", { call_id: "call-1", reason: "bye", recording });
    await settle();
    expect(asked).toEqual([{ mime: "audio/mpeg", bytes: 4, lines: 2 }]);
    expect(store.statuses).toEqual([["call-1", "improving"], ["call-1", "improved"]]);
    expect(store.transcripts.get("call-1")!.map((l) => l.text)).toEqual(["היי רועי, מה נשמע?", "בסדר"]);
    expect(store.live.get("call-1")!.map((l) => l.text)).toEqual(["היי רועי, מה נשמע?", "Très bien."]);
  });

  it("the better transcript failed: the live one stays and 'improving' is cleared; nobody spoke: nothing is asked", async () => {
    let asked = 0;
    const improveTranscript = async () => {
      asked++;
      throw new Error("Gemini answered HTTP 503");
    };
    const { post, store, line, config } = await setup({}, true, { improveTranscript });
    await post("/test/phone/call", { contact_id: ID });
    const dir = join(config.logDir, "transcripts");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "call-1.jsonl"), [{ ts: "t1", role: "assistant", text: "היי" }, { ts: "t2", role: "user", text: "כן" }].map((l) => JSON.stringify(l)).join("\n"));
    const recording = join(config.logDir, "call-1.mp3");
    writeFileSync(recording, Buffer.from([0xff]));
    line.emit("ended", { call_id: "call-1", reason: "bye", recording });
    await settle();
    expect(asked).toBe(1);
    expect(store.statuses).toEqual([["call-1", "improving"], ["call-1", null]]);
    expect(store.transcripts.get("call-1")!.map((l) => l.text)).toEqual(["היי", "כן"]);
  });
});

describe("dashboard static files", () => {
  it("serves the page and every file in apps/backend/dashboard without a secret, with its content type", async () => {
    const { app, config } = await setup();
    const page = await app.inject({ method: "GET", url: "/dashboard" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toContain("text/html");
    expect(page.body).toContain('dir="rtl"');
    expect(page.body).not.toContain(SECRET);
    const root = join(config.repoRoot, "apps", "backend", "dashboard");
    const files = [
      ...readdirSync(root).filter((f) => /\.(js|css)$/.test(f)),
      ...readdirSync(join(root, "views")).map((f) => `views/${f}`),
    ];
    expect(files.length).toBeGreaterThan(8);
    for (const f of files) {
      const r = await app.inject({ method: "GET", url: `/dashboard/${f}` });
      expect(r.statusCode, f).toBe(200);
      expect(r.headers["content-type"], f).toContain(f.endsWith(".css") ? "text/css" : "text/javascript");
      expect(r.headers["cache-control"], f).toBe("no-store");
    }
    expect((await app.inject({ method: "GET", url: "/dashboard/nothing.js" })).statusCode).toBe(404);
    for (const url of ["/dashboard/../src/main.ts", "/dashboard/index.html.bak", "/dashboard/views/../../.env", "/dashboard/x/y/z.js"]) {
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);
    }
  });
});

describe("the business hours from the settings (Guy, 27.12)", () => {
  it("saved: on the one settings object the dialer and the bot read, at once; the file's own hours kept as null", async () => {
    const { config, store, get, post } = await setup();
    const bh = config.settings.business_hours;
    const file = { open: bh.open, close: bh.close, days: [...bh.days] };
    const r = await post("/api/admin/settings", { business_hours: { open: "10:00", close: "18:00", days: ["sun", "mon", "tue", "wed", "thu", "fri"] } });
    expect(r.statusCode).toBe(200);
    expect(store.admin).toMatchObject({ biz_open: "10:00", biz_close: "18:00", biz_days: "sun,mon,tue,wed,thu,fri" });
    expect([bh.open, bh.close, bh.days]).toEqual(["10:00", "18:00", ["sun", "mon", "tue", "wed", "thu", "fri"]]);
    const rules = (await get("/api/admin/rules")).json().rules;
    expect(rules.hours).toMatchObject({ open: "10:00", close: "18:00", from_file: file });

    // wrong: nothing saved
    for (const [hours, why] of [
      [{ open: "17:00", close: "09:00", days: ["sun"] }, "אחרי שעת ההתחלה"],
      [{ open: "14:00", close: "18:00", days: ["sun"] }, "13:00"],
      [{ open: "09:00", close: "17:00", days: [] }, "לפחות יום אחד"],
      [{ open: "9", close: "17:00", days: ["sun"] }, "HH:MM"],
    ] as const) {
      const bad = await post("/api/admin/settings", { business_hours: hours });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().details).toContain(why);
    }
    expect(bh.open).toBe("10:00");

    // back to the file's: null in the database, the file's hours on the settings
    await post("/api/admin/settings", { business_hours: null });
    expect(store.admin).toMatchObject({ biz_open: null, biz_close: null, biz_days: null });
    expect([bh.open, bh.close, bh.days]).toEqual([file.open, file.close, file.days]);
    // the same hours as the file's, sent: kept as null too
    await post("/api/admin/settings", { business_hours: file });
    expect(store.admin.biz_open).toBeNull();
  });
});

describe("the contacts screen's היום / מחר (Guy, 27.12)", () => {
  it("today from midnight; after closing the dialer is done for today; מחר is the next business day", async () => {
    const { planWindows } = await import("../src/routes/admin");
    const bh = {
      timezone: "Asia/Jerusalem", days: ["sun", "mon", "tue", "wed", "thu"], open: "09:00", close: "18:00", holidays: [], half_days: [],
    };
    const evening = planWindows(new Date("2026-12-27T19:00:00Z"), bh as never); // Sunday 21:00 in Israel
    expect(evening).toMatchObject({ todayKey: "2026-12-27", todayOpen: false, nextKey: "2026-12-28" });
    expect(evening.todayStart.toISOString()).toBe("2026-12-26T22:00:00.000Z");
    expect(evening.nextEnd.toISOString()).toBe("2026-12-28T22:00:00.000Z");
    const thursday = planWindows(new Date("2026-12-31T08:00:00Z"), bh as never); // Thursday 10:00
    expect(thursday).toMatchObject({ todayOpen: true, nextKey: "2027-01-03" }); // Sunday, after the weekend
  });
});

describe("the contacts screen's חוזרים אליהם (Guy, 27.12)", () => {
  const bh = { timezone: "Asia/Jerusalem", days: ["sun", "mon", "tue", "wed", "thu"], open: "09:00", close: "18:00", holidays: [], half_days: [] };
  it("everyone due is placed on the day the bot will call: 20 a day, a full day moves the rest on (not Friday / Saturday)", async () => {
    const { spreadRetries } = await import("../src/routes/admin");
    const due = Array.from({ length: 64 }, () => "2026-12-29T11:00:00.000Z"); // Tuesday 13:00
    const days = spreadRetries(due, new Date("2026-12-27T19:00:00Z"), bh as never, { cap: 20, limit: 80, callsToday: 80, retriesToday: 0 });
    const count = (d: string) => days.filter((x) => x === d).length;
    expect([count("2026-12-29"), count("2026-12-30"), count("2026-12-31"), count("2027-01-03")]).toEqual([20, 20, 20, 4]);
  });
  it("today: only what is left of the day's cap, and nothing once the dialer reached its limit", async () => {
    const { spreadRetries } = await import("../src/routes/admin");
    const due = ["2026-12-28T07:00:00.000Z", "2026-12-28T07:00:00.000Z", "2026-12-28T07:00:00.000Z"]; // Monday 09:00
    const monday = new Date("2026-12-28T09:00:00Z"); // 11:00
    expect(spreadRetries(due, monday, bh as never, { cap: 2, limit: 80, callsToday: 30, retriesToday: 1 })).toEqual(["2026-12-28", "2026-12-29", "2026-12-29"]);
    expect(spreadRetries(due, monday, bh as never, { cap: 2, limit: 80, callsToday: 80, retriesToday: 1 })).toEqual(["2026-12-29", "2026-12-29", "2026-12-30"]);
  });
});

describe("the overview's ✅ - are today's numbers verified (Guy, 27.12)", () => {
  it("verified once the daily review finished today; before: the dialer runs or the review checks; Mishlav sees it", async () => {
    const { mayCall } = await import("../src/access");
    expect(mayCall("mishlav" as never, "GET", "/api/admin/review-status")).toBe(true);
    const { buildServer } = await import("../src/server");
    const config = testConfig();
    let latest: { day: string; done_at: string } | null = null;
    const admin = { latestReview: async () => latest };
    const at = (iso: string) => buildServer(config, { now: () => new Date(iso), logger: false, env: {}, admin: admin as never });
    const state = async (iso: string) => {
      const app = await at(iso);
      const r = (await app.inject({ method: "GET", url: "/api/admin/review-status", headers: AUTH })).json();
      await app.close();
      return r.state;
    };
    expect(await state("2026-12-28T08:00:00Z")).toBe("running"); // Monday 10:00, no dialer limit known
    expect(await state("2026-12-28T17:00:00Z")).toBe("checking"); // Monday 19:00, after closing
    latest = { day: "2026-12-28", done_at: "2026-12-28T12:30:00Z" };
    expect(await state("2026-12-28T17:00:00Z")).toBe("verified");
    expect(await state("2027-01-01T10:00:00Z")).toBe("day_off"); // Friday
  });
});
