/**
 * The management API behind TOOLS_SECRET (the dashboard, apps/backend/dashboard).
 *
 *   GET  /api/admin/env                 -> which server this is (production on Render / SERVER_NAME, or local), line, Supabase, WhatsApp, Gold key
 *   GET  /api/admin/dialer              -> { ok, available, dialer: DialerStatus | null }
 *   POST /api/admin/dialer/start|stop   {reason?} -> { ok, dialer }   (stop: a call in progress goes on to its end)
 *   GET  /api/admin/summary             -> today's dialer calls, the contacts' funnel, the queue (dashboard_summary)
 *   GET  /api/admin/contacts?view=activity -> what the bot did last (the call in progress first), 50 rows
 *   GET  /api/admin/contacts?view=queue -> the next 50 the dialer will call, in its order (only its courses)
 *   GET  /api/admin/contacts?q=&status=&page= -> all contacts by name, searched in the database, 50 a page
 *   GET  /api/admin/stream              -> Server-Sent Events: "contacts" when a contact changed (re-read the screen)
 *   GET  /api/admin/contacts-export?q=&status= -> those of them the bot talked with, every page, as an .xlsx for Gold
 *   POST /api/admin/contacts-import[?commit=1]  -> Gold's Excel (the file as the body): what is new, existing,
 *                                                  duplicate; with commit=1 the new leads are loaded (gold-import.ts)
 *   POST /api/admin/contacts            {full_name, phone, email?, company?, notes?, day_id?} -> a lead added by hand
 *   GET  /api/admin/contacts/:id        -> one contact + all its rep tasks + its calls, newest first
 *   GET  /api/admin/calls?origin=dialer|manual|all&recorded=1&page= -> calls newest first, with the contact's name, 50 a page
 *   GET  /api/admin/calls/:call_id      -> the call + its transcript (database, else this server's disk) + tool actions
 *   GET  /api/admin/calls/:call_id/recording -> { url }: the recording, playable for an hour (404: not recorded)
 *   GET  /api/admin/rep-tasks?open=1&page= -> rep tasks by callback time, with the contact's name and phone, 50 a page
 * Every paged list answers { total, page, page_size, pages } next to its rows.
 *   POST /api/admin/rep-tasks/:id/done  -> { ok, task }
 *   GET  /api/admin/test-dialer/export  -> the test contacts the bot talked with, as the same .xlsx for Gold
 *   GET  /api/admin/logs?since=<seq>    -> this server's live log (the phone line + dialer / tools / errors / WhatsApp / server)
 *   GET  /api/admin/logs/history?call_id=&limit= -> the log of earlier server starts (Supabase server_logs, 14 days)
 * Without Supabase the data routes answer 409 no_supabase; a Supabase failure is 502 supabase_error.
 */
import { addDays, dayWindow, fromLocal, nextBusinessDayStart, type Settings, toLocalParts } from "@mishlav/shared";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { ServerResponse } from "node:http";
import type { Alerts } from "../alerts";
import type { Changes } from "../changes";
import { type AdminSettings, type AdminStore, type CallOrigin, type ContactRecord, type ContactStore, dialNumber, toE164 } from "../contacts";
import { checkHours, WEEKDAYS } from "../business-hours";
import writeXlsxFile from "write-excel-file/node";
import type { Dialer } from "../dialer";
import type { TestDialer } from "../test-dialer";
import type { UserStore } from "../users";
import type { JsonlFile } from "../jsonl";
import type { KnowledgeBase } from "../knowledge";
import type { ServerLog } from "../serverlog";
import { linkTemplateValues, type WhatsAppSender } from "../whatsapp";
import { splitNotes } from "../notes";
import { ImportFileError, planImport, readGoldExcel } from "../gold-import";

/** Gold's export of all the leads is ~1-3 MB; the rest of the API takes 64 KB bodies. */
const IMPORT_MAX_BYTES = 25 * 1024 * 1024;
const XLSX_TYPES = ["application/octet-stream", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"];
import { DEFAULT_VOICE, PHONE_VOICES, VOICE_HE } from "../../../phone/src/voices.js";
import { DEFAULT_PHONE_MODEL, MODEL_HE, PHONE_MODELS } from "../../../phone/src/models.js";
import { CALL_ID, readTranscript } from "../transcripts";
import type { PhoneHolder } from "./phone";
import { toolCallsWhere } from "./test";

export interface AdminRouteDeps {
  /** the system's alerts (alerts.ts): the dashboard's red bar */
  alerts?: Alerts;
  /** none without Supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY) */
  dialer?: Dialer;
  /** the automatic-dialing test on the TEST- contacts (admins only: access.ts doesn't open it to Mishlav) */
  testDialer?: TestDialer;
  contacts?: ContactStore;
  admin?: AdminStore;
  phone?: PhoneHolder;
  serverLog?: ServerLog;
  toolLog?: JsonlFile;
  /** logs/transcripts on this server's disk */
  transcriptsDir?: string;
  settings?: Settings;
  env?: NodeJS.ProcessEnv;
  whatsapp?: WhatsAppSender;
  /** the study days (the WhatsApp test sends a real day's link) */
  knowledge?: () => KnowledgeBase | undefined;
  now?: () => Date;
  /** the push channel: contact updates on this server */
  changes?: Changes;
  /** settings.yaml's business hours (business-hours.ts): the dashboard's hours go back to them */
  fileHours?: { open: string; close: string; days: readonly string[] };
  /** after the admins' settings were saved (the business hours apply at once) */
  onSettings?: (s: AdminSettings) => void;
  /** the dashboard's users: the test dialer shows whose phone its contacts are on (by name) */
  users?: UserStore;
}

/** "כל הלקוחות": rows a page. "פעילות הבוט" / "הבאים בתור": that many rows, no pages. */
export const PAGE_SIZE = 50;
export const VIEW_ROWS = 50;

/**
 * "חוזרים אליהם": the business day on which each waiting contact will get its repeat call ("YYYY-MM-DD"), given
 * when it is due (earliest first, as the list comes) and the day's cap on repeat calls - today only what is left of
 * it (none once the dialer is done for today). A contact due on a full day moves to the next one, as in the dialer.
 */
export function spreadRetries(
  due: (string | null)[],
  now: Date,
  bh: Settings["business_hours"],
  o: { cap: number | null; limit: number | null; callsToday: number; retriesToday: number },
): string[] {
  const tz = bh.timezone;
  const perDay = Math.min(o.cap ?? Infinity, o.limit ?? Infinity);
  const w = planWindows(now, bh);
  const todayDone = !w.todayOpen || (o.limit !== null && o.callsToday >= o.limit);
  const key = (d: { year: number; month: number; day: number }) =>
    `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
  const out: string[] = new Array(due.length);
  const times = due.map((t) => (t ? Date.parse(t) : 0));
  let next = 0; // the list is earliest first: the first ones not placed yet
  const placed = new Array<boolean>(due.length).fill(false);
  let left = due.length;
  let d: { year: number; month: number; day: number } = toLocalParts(now, tz);
  for (let i = 0; i < 400 && left > 0; i++, d = addDays(d, 1)) {
    if ("closed" in dayWindow(d, bh)) continue;
    let room = i === 0 ? (todayDone ? 0 : Math.max(perDay - o.retriesToday, 0)) : perDay;
    if (!Number.isFinite(room)) room = due.length;
    const after = addDays(d, 1);
    const end = fromLocal(after.year, after.month, after.day, 0, 0, tz).getTime();
    for (let j = next; j < due.length && room > 0; j++) {
      if (placed[j]) continue;
      if (times[j]! >= end) break;
      out[j] = key(d);
      placed[j] = true;
      left--;
      room--;
    }
    while (next < due.length && placed[next]) next++;
  }
  return out.map((v) => v ?? "");
}

/**
 * The contacts screen's "היום" and "מחר": today from midnight (open - the dialer still calls today: a business day
 * before its closing) and the next business day, up to its midnight.
 */
export function planWindows(now: Date, bh: Settings["business_hours"]) {
  const tz = bh.timezone;
  const p = toLocalParts(now, tz);
  const w = dayWindow(p, bh);
  const businessDay = !("closed" in w);
  const todayOpen = businessDay && p.hour * 60 + p.minute < (w as { close: number }).close;
  const next = toLocalParts(nextBusinessDayStart(now, bh), tz);
  const after = addDays(next, 1);
  const key = (d: { year: number; month: number; day: number }) =>
    `${d.year}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
  return {
    todayStart: fromLocal(p.year, p.month, p.day, 0, 0, tz),
    todayOpen,
    businessDay,
    nextEnd: fromLocal(after.year, after.month, after.day, 0, 0, tz),
    todayKey: key(p),
    nextKey: key(next),
  };
}
export const STREAM_PING_MS = 25_000;

/** ?page= -> a page number from 1 (anything else: 1). */
const pageOf = (raw: string | undefined) => Math.max(1, Math.floor(Number(raw) || 1));
/** What every paged list answers with, so the dashboard draws the same pager everywhere. */
const paging = (total: number, page: number) => ({ total, page, page_size: PAGE_SIZE, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)) });

const Reason = z.strictObject({ reason: z.string().trim().max(200).optional() });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// a Gold record id: Gold's own ids hold any sign (27.12: "100126585880581409U\\" - a third of the contacts have one), so
// only its length and no control characters; it is URL-encoded wherever it goes
const RECORD_ID = /^[^\u0000-\u001f\u007f]{1,64}$/;

/** A lead typed into the dashboard (POST /api/admin/contacts). */
const NewLead = z.strictObject({
  full_name: z.string().trim().min(2).max(100),
  phone: z.string().trim().min(9).max(30),
  email: z.string().trim().max(120).optional(),
  company: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(500).optional(),
  day_id: z.string().trim().max(100).optional(),
});

/**
 * The contacts as a CSV that Excel opens in Hebrew (a UTF-8 BOM first): what a person needs to find the lead in
 * Gold - its record id, name, phones - and where the bot is with it (Gold's status as the bot set it, its last call),
 * with the last call's summary and the bot's lines in the notes (Guy, 1.12: Mishlav gets the calls' results this way
 * until Gold is connected). The reps' own notes are left out: they are in Gold already.
 */
/**
 * Which server this is: production on Render (it sets RENDER) or on a server of ours that names itself with
 * SERVER_NAME (scripts/server/mishlav-bots.service: "DigitalOcean"); anything else is a local run.
 */
/**
 * The bot's activity by day (Guy, 26.12): ?day=YYYY-MM-DD (one day) or all (since the launch), or ?from=&to= (both
 * days included, in the business time zone). undefined: none asked - the latest VIEW_ROWS, as before.
 */
export function activityRange(
  q: { day?: string; from?: string; to?: string },
  tz: string,
): { from: Date | null; to: Date | null; name: string } | undefined {
  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const parts = (d: string) => {
    const [year, month, day] = d.split("-").map(Number) as [number, number, number];
    return { year, month, day };
  };
  const start = (d: string) => { const p = parts(d); return fromLocal(p.year, p.month, p.day, 0, 0, tz); };
  const after = (d: string) => { const p = addDays(parts(d), 1); return fromLocal(p.year, p.month, p.day, 0, 0, tz); };
  if (q.day === "all") return { from: null, to: null, name: "all" };
  if (q.day && DAY.test(q.day)) return { from: start(q.day), to: after(q.day), name: q.day };
  if (q.from && DAY.test(q.from) && q.to && DAY.test(q.to)) {
    const [a, b] = q.from <= q.to ? [q.from, q.to] : [q.to, q.from];
    return { from: start(a), to: after(b), name: a === b ? a : `${a}_${b}` };
  }
  return undefined;
}

export function serverKind(env: NodeJS.ProcessEnv): { env: "production" | "local"; host: string | null } {
  const host = env.RENDER ? "Render" : env.SERVER_NAME?.trim() || null;
  return { env: host ? "production" : "local", host };
}

/**
 * The contacts the bot wrote a note on, as Mishlav load them into Gold (Guy, 14.12; 27.12: not only those who talked): StudentName, MobilePhone (the number
 * the bot called, 05...), course (the requested course's name), source "בוט", note (the bot's lines, newest first -
 * each starts with the status's numbered category, Mishlav filter by it; else the last call's summary - the reps' own notes are in Gold already). An .xlsx: a CSV would lose the phone's leading 0 in Excel.
 */
export function contactsXlsx(rows: ContactRecord[]): Promise<Buffer> {
  const local = (phone: string | null) => (phone ? phone.replace(/^\+972/, "0") : "");
  const botNotes = (notes: string | null) => {
    const n = splitNotes(notes);
    return [...n.botSince].reverse().concat(n.summary ?? []).join("\n"); // newest first: its category is the current status
  };
  const text = (value: string) => ({ value, type: String });
  const head = ["StudentName", "MobilePhone", "course", "source", "note"].map((h) => ({ value: h, fontWeight: "bold" as const }));
  // everyone the bot wrote a note on, whatever it says ("לא ענה" too) - in every export and the morning report
  // (Guy, 27.12: the report had 16 of the 80 called - only those who talked). Never called: no note, not in the file.
  const data = rows
    .map((c) => ({ c, note: botNotes(c.notes) || (c.calls?.[0]?.summary ?? "") }))
    .filter((r) => r.note)
    .map(({ c, note }) => [c.full_name ?? "", local(dialNumber(c) ?? toE164(c.phone)), c.requested_course ?? "", "בוט", note].map(text));
  return writeXlsxFile([head, ...data], { rightToLeft: true, columns: [{ width: 22 }, { width: 14 }, { width: 28 }, { width: 8 }, { width: 70 }] }).toBuffer();
}

/** Midnight today in the business time zone (Asia/Jerusalem). */
export function dayStart(now: Date, tz: string): Date {
  const p = toLocalParts(now, tz);
  return fromLocal(p.year, p.month, p.day, 0, 0, tz);
}

/** A status, or a group of them ("link_sent,hot_lead": the dashboard's categories, ui.js STATUS_GROUPS). */
const STATUS_RE = /^[a-z_]{1,32}(,[a-z_]{1,32}){0,15}$/;
const statusOf = (s: string | undefined) => (s && STATUS_RE.test(s) ? s : undefined);

export type Period = "today" | "week" | "month" | "all" | "custom";

/**
 * The overview's period (Guy, 1.12), in the business time zone: today from midnight, the last 7 days, the last 30 days
 * (both with today; rolling, so the numbers don't restart on a Sunday or the 1st), all time, or a range of days
 * (from..to, both whole days). until null: up to now.
 */
export function periodRange(
  period: string | undefined,
  now: Date,
  tz: string,
  from?: string,
  to?: string,
): { period: Period; start: Date; until: Date | null } {
  const p = toLocalParts(now, tz);
  const day = (y: number, m: number, d: number) => fromLocal(y, m, d, 0, 0, tz);
  const parse = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s.split("-").map(Number) : null);
  if (period === "week" || period === "month") {
    const first = new Date(Date.UTC(p.year, p.month - 1, p.day - (period === "week" ? 6 : 29)));
    return { period, start: day(first.getUTCFullYear(), first.getUTCMonth() + 1, first.getUTCDate()), until: null };
  }
  if (period === "all") return { period, start: new Date(0), until: null };
  const f = parse(from);
  const t = parse(to);
  if (period === "custom" && f && t) {
    const end = new Date(Date.UTC(t[0]!, t[1]! - 1, t[2]! + 1)); // the day after "to": the range takes all of "to"
    return { period, start: day(f[0]!, f[1]!, f[2]!), until: day(end.getUTCFullYear(), end.getUTCMonth() + 1, end.getUTCDate()) };
  }
  return { period: "today", start: dayStart(now, tz), until: null };
}

export async function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): Promise<void> {
  const now = deps.now ?? (() => new Date());
  const env = deps.env ?? process.env;
  const unavailable = { ok: false, error: "no_dialer", message_he: "החיוג האוטומטי לא זמין: Supabase לא מחובר" };
  const noSupabase = { ok: false, error: "no_supabase", message_he: "Supabase לא מחובר (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)" };
  const supabaseError = (reply: FastifyReply, err: unknown) =>
    reply.code(502).send({ ok: false, error: "supabase_error", message_he: (err as Error).message });
  const query = (q: unknown) => (q ?? {}) as Record<string, string | undefined>;

  // ---- which server the page is talking to (no secrets: only whether things are set)
  app.get("/api/admin/env", async () => {
    const line = deps.phone?.line ?? null;
    return {
      ok: true,
      ...serverKind(env),
      commit: env.RENDER_GIT_COMMIT?.trim().slice(0, 7) || null,
      phone_line: { available: !!line, registered: line?.status().registered ?? false, reason: line ? null : (deps.phone?.reason ?? null) },
      supabase: !!deps.contacts,
      whatsapp_provider: deps.whatsapp?.provider ?? "log",
      gold_api_key_set: !!env.GOLD_API_KEY?.trim(),
      dialer_only_numbers: !!env.DIALER_ONLY_NUMBERS?.trim(),
      timezone: deps.settings?.business_hours.timezone ?? "Asia/Jerusalem",
    };
  });

  // the purchase-link WhatsApp (Texter): the approved template with a real study day, to a number we type
  app.post("/api/admin/whatsapp/test", async (req, reply) => {
    const body = (req.body ?? {}) as { number?: unknown; day_id?: unknown; name?: unknown };
    const to = typeof body.number === "string" ? toE164(body.number) : null;
    if (!to) return reply.code(400).send({ ok: false, error: "invalid_number", message_he: "מספר טלפון לא תקין" });
    if (!deps.whatsapp?.live || !deps.settings?.whatsapp) {
      return reply.code(409).send({ ok: false, error: "no_whatsapp", message_he: "וואטסאפ לא מוגדר בשרת (TEXTER_PROJECT + TEXTER_API_TOKEN ב-Render)" });
    }
    const days = [...(deps.knowledge?.()?.days.values() ?? [])].filter((d) => d.purchase_url).sort((a, b) => a.date.localeCompare(b.date));
    const day = typeof body.day_id === "string" ? days.find((d) => d.id === body.day_id) : days[0];
    if (!day) return reply.code(409).send({ ok: false, error: "no_day", message_he: "אין יום עיון עם קישור רכישה" });
    const values = linkTemplateValues(day, typeof body.name === "string" ? body.name : "גיא", deps.settings.whatsapp.url_prefix);
    if (!values) return reply.code(409).send({ ok: false, error: "link_not_in_template", message_he: "הקישור של היום לא מתחיל בכתובת של הכפתור" });
    const r = await deps.whatsapp.sendLink(to, values);
    return r.ok
      ? { ok: true, provider: r.provider, day_id: day.id, values }
      : reply.code(502).send({ ok: false, provider: r.provider, error: "whatsapp_failed", message_he: r.error });
  });

  // ---- the automatic dialer
  app.get("/api/admin/dialer", async () =>
    deps.dialer ? { ok: true, available: true, dialer: deps.dialer.status() } : { ok: true, available: false, dialer: null },
  );

  // ---- the automatic-dialing test (admins): the real Dialer on the 10 TEST- contacts, dialing only the admin's phone
  const noTest = { ok: false, error: "no_test_dialer", message_he: "בדיקת החיוג לא זמינה: Supabase לא מחובר" };
  const myPhone = (req: { principal: { user: { phone: string } | null } | null }) => req.principal?.user?.phone ?? null;
  const myName = (req: { principal: { user: { name: string } | null } | null }) => req.principal?.user?.name ?? null;
  const tz = () => deps.settings?.business_hours.timezone ?? "Asia/Jerusalem";
  const maxAttempts = () => deps.settings?.dialing.no_answer_streak_max ?? null;
  const needPhone = { ok: false, error: "not_a_user", message_he: "צריך להיכנס עם מספר טלפון וסיסמה: הבדיקה מחייגת רק למספר שלך" };
  app.get("/api/admin/test-dialer", async (req, reply) => {
    if (!deps.testDialer) return reply.code(409).send(noTest);
    try {
      const status = deps.testDialer.status();
      const [contacts, last, users] = await Promise.all([
        deps.testDialer.contacts(),
        deps.testDialer.lastCall(),
        deps.users?.dashboardUsers().catch(() => []) ?? [],
      ]);
      // a phone with the name of the dashboard user it belongs to (Guy, 28.11: the screen said "your number" with
      // the number of whoever started the test last)
      const who = (phone: string | null | undefined) => {
        const n = phone ? toE164(phone) : null;
        return n ? { phone: n, name: users.find((u) => toE164(u.phone) === n)?.name ?? null } : null;
      };
      return {
        ok: true,
        status,
        contacts,
        me: who(myPhone(req)), // whoever looks at the screen: "start" dials them
        owner: who(contacts[0]?.phone), // the phone the 10 test contacts are on now (the last reset)
        dialing: status.enabled ? who(status.allowed_number) : null, // running: the only number it dials
        last_call: last && {
          ...who(last.number),
          call_id: last.call_id,
          started_at: last.started_at,
          contact: contacts.find((c) => c.gold_record_id === last.gold_record_id)?.full_name ?? last.gold_record_id,
        },
      };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });
  for (const action of ["start", "reset"] as const) {
    app.post(`/api/admin/test-dialer/${action}`, async (req, reply) => {
      if (!deps.testDialer) return reply.code(409).send(noTest);
      const phone = myPhone(req);
      if (!phone) return reply.code(409).send(needPhone);
      try {
        if (action === "start") {
          // it dials the phone the test contacts are on (whoever reset them last), and only an admin's phone - so
          // Yair resets and starts, and his phone rings, whoever presses start (Guy, 28.11)
          const owner = toE164((await deps.testDialer.contacts())[0]?.phone ?? "");
          if (!owner) return reply.code(409).send({ ok: false, error: "start", message_he: "אין לקוחות דמה – קודם ללחוץ \"אפס את לקוחות הדמה\"" });
          const users = deps.users ? await deps.users.dashboardUsers() : null;
          const isAdmin = users
            ? users.some((u) => u.active && u.role === "admin" && toE164(u.phone) === owner)
            : owner === toE164(phone); // no users table (the secret): only the one pressing
          if (!isAdmin) {
            return reply.code(409).send({ ok: false, error: "start", message_he: "לקוחות הדמה רשומים על מספר שאינו של מנהל – קודם לאפס אותם" });
          }
          return { ok: true, status: await deps.testDialer.start(owner, myName(req)) };
        }
        return { ok: true, reset: await deps.testDialer.reset(phone) };
      } catch (err) {
        return reply.code(409).send({ ok: false, error: action, message_he: (err as Error).message });
      }
    });
  }
  // the test contacts as Gold's file - the same export as the contacts screen (Guy, 14.12: to see it before the launch)
  app.get("/api/admin/test-dialer/export", async (_req, reply) => {
    if (!deps.testDialer || !deps.admin?.contactsExport) return reply.code(409).send(noTest);
    try {
      const ids = (await deps.testDialer.contacts()).map((c) => c.gold_record_id);
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: deps.settings?.business_hours.timezone ?? "Asia/Jerusalem" }).format(now());
      return reply
        .header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        .header("content-disposition", `attachment; filename="contacts-test-${day}.xlsx"`)
        .send(await contactsXlsx(await deps.admin.contactsExport({ ids })));
    } catch (err) {
      return supabaseError(reply, err);
    }
  });
  app.post("/api/admin/test-dialer/stop", async (_req, reply) => {
    if (!deps.testDialer) return reply.code(409).send(noTest);
    return { ok: true, status: await deps.testDialer.stop() };
  });

  // the pilot's daily limit: admins only (access.ts doesn't open it to Mishlav's users)
  const DailyLimit = z.strictObject({ daily_limit: z.number().int().min(1).max(1000).nullable() });
  app.post("/api/admin/dialer/limit", async (req, reply) => {
    if (!deps.dialer) return reply.code(409).send(unavailable);
    const parsed = DailyLimit.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    try {
      return { ok: true, dialer: await deps.dialer.setDailyLimit(parsed.data.daily_limit) };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // of the day's calls, how many may be repeat calls (admins only, like the limit); null: settings.yaml's
  const RetryLimit = z.strictObject({ retry_limit: z.number().int().min(0).max(1000).nullable() });
  app.post("/api/admin/dialer/retry-limit", async (req, reply) => {
    if (!deps.dialer) return reply.code(409).send(unavailable);
    const parsed = RetryLimit.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    try {
      return { ok: true, dialer: await deps.dialer.setRetryLimit(parsed.data.retry_limit) };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  for (const action of ["start", "stop"] as const) {
    app.post(`/api/admin/dialer/${action}`, async (req, reply) => {
      if (!deps.dialer) return reply.code(409).send(unavailable);
      const parsed = Reason.safeParse(req.body ?? {});
      if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
      try {
        return { ok: true, dialer: await deps.dialer[action](parsed.data.reason) };
      } catch (err) {
        return supabaseError(reply, err);
      }
    });
  }

  // ---- the bot's voice for every call: the team picks it (kept in Supabase, so a deploy keeps it)
  const serverVoice = () => (PHONE_VOICES.includes(env.PHONE_VOICE ?? "") ? env.PHONE_VOICE! : DEFAULT_VOICE);
  app.get("/api/admin/voice", async (_req, reply) => {
    if (!deps.contacts?.botVoice) return reply.code(409).send(noSupabase);
    try {
      return { ok: true, voice: await deps.contacts.botVoice(), server_voice: serverVoice(), voices: PHONE_VOICES, labels: VOICE_HE };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });
  const VoiceBody = z.strictObject({ voice: z.enum(PHONE_VOICES as [string, ...string[]]).nullable() });
  app.post("/api/admin/voice", async (req, reply) => {
    if (!deps.contacts?.setBotVoice) return reply.code(409).send(noSupabase);
    const parsed = VoiceBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    try {
      await deps.contacts.setBotVoice(parsed.data.voice);
      return { ok: true, voice: parsed.data.voice, server_voice: serverVoice() };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- the Gemini Live model for every call (Guy, 1.12): compared on test calls, then picked here (kept in Supabase)
  const serverModel = () => (PHONE_MODELS.includes(env.PHONE_GEMINI_MODEL ?? "") ? env.PHONE_GEMINI_MODEL! : DEFAULT_PHONE_MODEL);
  app.get("/api/admin/model", async (_req, reply) => {
    if (!deps.contacts?.botModel) return reply.code(409).send(noSupabase);
    try {
      return { ok: true, model: await deps.contacts.botModel(), server_model: serverModel(), models: PHONE_MODELS, labels: MODEL_HE };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });
  const ModelBody = z.strictObject({ model: z.enum(PHONE_MODELS as [string, ...string[]]).nullable() });
  app.post("/api/admin/model", async (req, reply) => {
    if (!deps.contacts?.setBotModel) return reply.code(409).send(noSupabase);
    const parsed = ModelBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    try {
      await deps.contacts.setBotModel(parsed.data.model);
      return { ok: true, model: parsed.data.model, server_model: serverModel() };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- the admins' settings screen (13.12): a rep's callback, words over the bot, who gets the alerts.
  // Admins only (access.ts doesn't open it to Mishlav's users). Used from the next call / the next hand-off.
  app.get("/api/admin/settings", async (_req, reply) => {
    if (!deps.contacts?.adminSettings) return reply.code(409).send(noSupabase);
    try {
      return { ok: true, settings: await deps.contacts.adminSettings() };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });
  const SettingsBody = z
    .strictObject({
      rep_next_day_only: z.boolean(),
      rep_slot_minutes: z.number().int().min(1).max(120),
      rep_parallel: z.number().int().min(1).max(20),
      overlap_judge: z.boolean(),
      overlap_long_ms: z.number().int().min(300).max(5000),
      alert_phone: z.string().trim().max(20).nullable(),
      report_phones: z.string().trim().max(200).nullable(),
      // the business hours (27.12): all three together; null - back to settings.yaml's
      business_hours: z.strictObject({ open: z.string(), close: z.string(), days: z.array(z.string()).max(7) }).nullable(),
    })
    .partial();
  app.post("/api/admin/settings", async (req, reply) => {
    if (!deps.contacts?.setAdminSettings) return reply.code(409).send(noSupabase);
    const parsed = SettingsBody.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    const { business_hours: hours, ...rest } = parsed.data;
    const patch: Partial<AdminSettings> = { ...rest };
    if (hours !== undefined) {
      if (hours) {
        const why = checkHours(hours.open, hours.close, hours.days);
        if (why) return reply.code(400).send({ ok: false, error: "invalid_hours", details: why });
      }
      const same = (a: string[], b: readonly string[]) => a.length === b.length && a.every((d) => b.includes(d));
      const file = deps.fileHours;
      // the file's own hours: kept as null, so a change in settings.yaml still holds
      const isFile = !hours || (file && hours.open === file.open && hours.close === file.close && same(hours.days, file.days));
      patch.biz_open = isFile ? null : hours!.open;
      patch.biz_close = isFile ? null : hours!.close;
      patch.biz_days = isFile ? null : WEEKDAYS.filter((d) => hours!.days.includes(d)).join(",");
    }
    if (patch.alert_phone !== undefined) {
      const phone = patch.alert_phone ? toE164(patch.alert_phone) : null;
      if (patch.alert_phone && !phone) return reply.code(400).send({ ok: false, error: "invalid_phone", details: "מספר טלפון לא תקין" });
      patch.alert_phone = phone;
    }
    // the morning report's phones: "050-1234567, 052-..." -> "+97250...,+97252..."
    if (patch.report_phones !== undefined) {
      const list = (patch.report_phones ?? "").split(/[,\s]+/).filter(Boolean);
      const phones = list.map((p) => toE164(p));
      if (phones.some((p) => !p)) return reply.code(400).send({ ok: false, error: "invalid_phone", details: "מספר טלפון לא תקין" });
      patch.report_phones = phones.length ? [...new Set(phones)].join(",") : null;
    }
    try {
      const settings = await deps.contacts.setAdminSettings(patch);
      deps.onSettings?.(settings); // the hours: on this server at once
      return { ok: true, settings };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- how the bot works (27.12): what is set now, for the settings screen (admins only)
  app.get("/api/admin/rules", async () => {
    const st = deps.settings;
    if (!st) return { ok: true, rules: null };
    const bh = st.business_hours;
    return {
      ok: true,
      rules: {
        hours: { open: bh.open, close: bh.close, days: bh.days, timezone: bh.timezone, from_file: deps.fileHours ?? null },
        holidays: bh.holidays,
        half_days: bh.half_days,
        midday: st.dialing.midday,
        no_answer_retry: st.dialing.no_answer_retry,
        no_answer_streak_max: st.dialing.no_answer_streak_max,
        max_total_calls: st.dialing.max_total_calls,
        ring_timeout_s: st.dialing.ring_timeout_s,
        pause_between_calls_s: st.dialing.pause_between_calls_s,
        daily_limit: deps.dialer?.status().daily_limit ?? null,
        report_time: st.whatsapp.report_time,
      },
    };
  });

  // ---- the system's alerts (admins only): the red bar at the top, and a test of the WhatsApp alert
  app.get("/api/admin/alerts", async () => ({ ok: true, alerts: deps.alerts?.list() ?? [], balances: deps.alerts?.balances() ?? [] }));
  app.post("/api/admin/alerts/test", async (_req, reply) => {
    if (!deps.alerts) return reply.code(409).send({ ok: false, error: "unavailable" });
    deps.alerts.clear("test");
    deps.alerts.raise("test", "בדיקה – ההתראות של הבוט מגיעות אליך");
    return { ok: true };
  });

  // ---- overview
  // ---- are today's numbers verified? (Guy, 27.12): the daily review checked every call of the day (ai_reviews);
  // until then the overview says the numbers still change - the dialer works, or the review hasn't finished
  app.get("/api/admin/review-status", async (_req, reply) => {
    if (!deps.admin?.latestReview || !deps.settings) return reply.code(409).send(noSupabase);
    try {
      const w = planWindows(now(), deps.settings.business_hours);
      const latest = await deps.admin.latestReview();
      const st = deps.dialer?.status();
      const limit = st?.daily_limit ?? null;
      const callsToday = st?.calls_today ?? null;
      const dialerDone = !w.todayOpen || (limit !== null && callsToday !== null && callsToday >= limit);
      const state = latest?.day === w.todayKey ? "verified" : !w.businessDay ? "day_off" : dialerDone ? "checking" : "running";
      return { ok: true, state, today: w.todayKey, latest, calls_today: callsToday, daily_limit: limit };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  app.get("/api/admin/summary", async (req, reply) => {
    if (!deps.admin) return reply.code(409).send(noSupabase);
    try {
      const tz = deps.settings?.business_hours.timezone ?? "Asia/Jerusalem";
      const q = query(req.query);
      const r = periodRange(q.period, now(), tz, q.from, q.to);
      const courses = deps.settings?.dialing.requested_courses ?? [];
      const summary = r.until ? await deps.admin.summary(r.start, courses, r.until) : await deps.admin.summary(r.start, courses);
      return { ok: true, period: { name: r.period, start: r.start.toISOString(), until: r.until?.toISOString() ?? null }, summary };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- contacts: three views, so nobody pages through 5,000 rows to see what the bot does
  app.get("/api/admin/contacts", async (req, reply) => {
    if (!deps.contacts || !deps.admin) return { ok: true, available: false, view: "all", contacts: [], total: 0 };
    const q = query(req.query);
    const views = ["activity", "queue", "today", "tomorrow", "retries"] as const;
    const view = views.find((v) => v === q.view) ?? "all";
    try {
      if (view === "activity") {
        const range = activityRange(q, tz());
        const contacts =
          range && deps.admin.activityIds && deps.admin.contactsByIds
            ? await deps.admin.contactsByIds(await deps.admin.activityIds(range.from, range.to))
            : await deps.admin.recentContacts(VIEW_ROWS);
        return { ok: true, available: true, view, contacts, total: contacts.length, max_attempts: maxAttempts() };
      }
      if (view === "retries" && deps.admin.retryQueue && deps.settings) {
        const w = planWindows(now(), deps.settings.business_hours);
        const r = await deps.admin.retryQueue(w.todayStart, deps.settings.dialing.requested_courses ?? []);
        const limit = deps.dialer?.status().daily_limit ?? r.daily_limit;
        const cap = deps.dialer?.status().retry_limit ?? deps.settings.dialing.daily_retry_limit ?? null;
        const days = spreadRetries(r.items.map((c) => c.plan.at), now(), deps.settings.business_hours, {
          cap, limit, callsToday: r.calls_today, retriesToday: r.retries_today,
        });
        const contacts = r.items.map((c, i) => ({ ...c, plan: { ...c.plan, day: days[i] } }));
        return {
          ok: true, available: true, view, contacts, total: contacts.length, cap,
          max_attempts: deps.settings.dialing.no_answer_streak_max,
        };
      }
      if ((view === "today" || view === "tomorrow") && deps.admin.dayPlan && deps.settings) {
        const w = planWindows(now(), deps.settings.business_hours);
        const plan = await deps.admin.dayPlan({
          ...w,
          courses: deps.settings.dialing.requested_courses ?? [],
          dailyLimit: deps.dialer?.status().daily_limit ?? null,
          retryLimit: deps.dialer?.status().retry_limit ?? deps.settings.dialing.daily_retry_limit ?? null,
        });
        const p = view === "today" ? plan.today : plan.next;
        return {
          ok: true, available: true, view, contacts: p.items, total: p.items.length,
          day: view === "today" ? w.todayKey : w.nextKey, done: p.done, limit: p.limit,
          max_attempts: deps.settings.dialing.no_answer_streak_max,
        };
      }
      if (view === "queue") {
        const contacts = await deps.admin.queue(now(), deps.settings?.dialing.requested_courses ?? [], VIEW_ROWS);
        return { ok: true, available: true, view, contacts, total: contacts.length };
      }
      const page = pageOf(q.page);
      const search = q.q?.trim().slice(0, 100) || undefined;
      const status = statusOf(q.status);
      const { contacts, total } = await deps.admin.contactsPage({ q: search, status, page, size: PAGE_SIZE });
      return { ok: true, available: true, view, contacts, ...paging(total, page), max_attempts: maxAttempts() };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- the contacts screen as an Excel file (CSV): the same search and status, every page. With the status "לא
  // להתקשר" it is the list Mishlav removes from Gold by hand (Eden, 30.11)
  app.get("/api/admin/contacts-export", async (req, reply) => {
    if (!deps.admin?.contactsExport) return reply.code(409).send(noSupabase);
    const q = query(req.query);
    const search = q.q?.trim().slice(0, 100) || undefined;
    const status = statusOf(q.status);
    // the bot's activity and the next ones in the queue: exactly the list the screen shows (Guy, 1.12)
    const view = q.view === "activity" || q.view === "queue" ? q.view : null;
    try {
      let rows;
      const range = view === "activity" ? activityRange(q, tz()) : undefined;
      if (range && deps.admin.activityIds) rows = await deps.admin.contactsExport({ ids: await deps.admin.activityIds(range.from, range.to) });
      else if (view) {
        const shown =
          view === "activity"
            ? await deps.admin.recentContacts(VIEW_ROWS)
            : await deps.admin.queue(now(), deps.settings?.dialing.requested_courses ?? [], VIEW_ROWS);
        rows = await deps.admin.contactsExport({ ids: shown.map((c) => c.gold_record_id) });
      } else rows = await deps.admin.contactsExport({ q: search, status });
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: deps.settings?.business_hours.timezone ?? "Asia/Jerusalem" }).format(now());
      const name = range ? `activity-${range.name}` : (view ?? (status ? status.split(",")[0] : "all"));
      return reply
        .header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
        .header("content-disposition", `attachment; filename="contacts-${name}-${day}.xlsx"`)
        .send(await contactsXlsx(rows));
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- a lead added by hand (Eden, 30.11): one who called the college or wrote by email, not through Gold. It is
  // dialed like Gold's leads (the dialer's course), and it isn't added twice: a phone already on a contact is refused
  app.post("/api/admin/contacts", async (req, reply) => {
    if (!deps.admin?.addContact || !deps.admin.contactsByPhone) return reply.code(409).send(noSupabase);
    const parsed = NewLead.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", message_he: "חסר שם או טלפון" });
    const lead = parsed.data;
    const phone = toE164(lead.phone);
    if (!phone) return reply.code(400).send({ ok: false, error: "invalid_number", message_he: "מספר טלפון לא תקין" });
    const dayId = lead.day_id && deps.knowledge?.()?.days.has(lead.day_id) ? lead.day_id : undefined;
    try {
      const same = await deps.admin.contactsByPhone(phone);
      if (same.length) {
        const c = same[0]!;
        return reply.code(409).send({
          ok: false,
          error: "phone_exists",
          gold_record_id: c.gold_record_id,
          message_he: `המספר כבר קיים אצל ${c.full_name || c.gold_record_id}`,
        });
      }
      const at = now();
      const id = `MANUAL-${at.getTime().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const added = new Intl.DateTimeFormat("he-IL", { timeZone: deps.settings?.business_hours.timezone ?? "Asia/Jerusalem", dateStyle: "short" }).format(at);
      const who = req.principal?.user?.name;
      await deps.admin.addContact({
        gold_record_id: id,
        full_name: lead.full_name,
        phone: `0${phone.slice(4)}`, // as Gold writes it: 0501234567
        email: lead.email || null,
        company: lead.company || null,
        notes: [`[הוזן ידנית בדשבורד ${added}${who ? ` · ${who}` : ""}]`, lead.notes].filter(Boolean).join(" "),
        requested_course: deps.settings?.dialing.requested_courses[0] ?? null, // the dialer calls only its courses
        source: "דשבורד – הוזן ידנית",
        ...(dayId && { interested_day_id: dayId }),
      });
      deps.changes?.notify();
      return { ok: true, gold_record_id: id };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- Gold's Excel uploaded by a Mishlav rep (Guy, 1.12: until Gold is connected; often the whole list again).
  // First without commit: the dashboard shows what is new, existing and duplicate; then commit=1 loads the new ones.
  app.addContentTypeParser(XLSX_TYPES, { parseAs: "buffer", bodyLimit: IMPORT_MAX_BYTES }, (_req, body, done) => done(null, body));
  app.post("/api/admin/contacts-import", { bodyLimit: IMPORT_MAX_BYTES }, async (req, reply) => {
    if (!deps.admin?.importKeys || !deps.admin.insertContacts || !deps.settings) return reply.code(409).send(noSupabase);
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return reply.code(400).send({ ok: false, error: "no_file", message_he: "לא התקבל קובץ" });
    }
    const commit = query(req.query).commit === "1";
    let rows;
    try {
      rows = await readGoldExcel(req.body, deps.settings.gold_import);
    } catch (err) {
      if (err instanceof ImportFileError) return reply.code(400).send({ ok: false, error: "bad_file", message_he: err.message_he });
      throw err;
    }
    try {
      const plan = planImport(rows, await deps.admin.importKeys());
      if (commit && plan.fresh.length) {
        await deps.admin.insertContacts(plan.fresh);
        deps.changes?.notify();
        req.log.info({ loaded: plan.fresh.length, by: req.principal?.user?.name }, "gold excel loaded");
      }
      const courses = new Set(deps.settings.dialing.requested_courses);
      return {
        ok: true,
        committed: commit,
        rows: plan.rows,
        new: plan.fresh.length,
        // of the new ones, those the dialer calls (its courses)
        new_dialed: courses.size ? plan.fresh.filter((c) => c.requested_course && courses.has(c.requested_course.trim())).length : plan.fresh.length,
        existing: plan.existing,
        duplicates: plan.duplicates.length,
        repeated: plan.repeated,
        no_id: plan.noId,
        no_phone: plan.noPhone.length,
        new_sample: plan.fresh.slice(0, 5).map((c) => c.full_name ?? c.gold_record_id),
        duplicate_list: plan.duplicates.slice(0, 100),
      };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- the push channel (Server-Sent Events): "contacts" whenever a contact changed on this server (changes.ts);
  // the page then re-reads what it shows. A comment every 25 s keeps proxies (Render) from closing an idle stream.
  const streams = new Set<ServerResponse>();
  app.get("/api/admin/stream", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 3000\n\nevent: hello\ndata: {}\n\n");
    const off = deps.changes?.subscribe(() => res.write("event: contacts\ndata: {}\n\n")) ?? (() => {});
    const ping = setInterval(() => res.write(": ping\n\n"), STREAM_PING_MS);
    ping.unref?.();
    const close = () => {
      off();
      clearInterval(ping);
      streams.delete(res);
    };
    streams.add(res);
    req.raw.on("close", close);
  });
  // a shutdown (deploy, tests) ends the open streams: the browsers reconnect to the new server by themselves
  app.addHook("onClose", async () => {
    for (const res of streams) res.end();
  });

  app.get("/api/admin/contacts/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!RECORD_ID.test(id)) return reply.code(400).send({ ok: false, error: "invalid_id" });
    if (!deps.contacts || !deps.admin) return reply.code(409).send(noSupabase);
    try {
      const [contact, rep_tasks, calls] = await Promise.all([
        deps.contacts.get(id),
        deps.admin.contactRepTasks(id),
        deps.admin.contactCalls(id),
      ]);
      if (!contact) return reply.code(404).send({ ok: false, error: "unknown_contact", message_he: "אין איש קשר כזה" });
      return { ok: true, contact: { ...contact, rep_tasks }, calls };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- calls
  app.get("/api/admin/calls", async (req, reply) => {
    if (!deps.admin) return reply.code(409).send(noSupabase);
    const q = query(req.query);
    const origin: CallOrigin | null = q.origin === "dialer" || q.origin === "manual" ? q.origin : null;
    const recorded = q.recorded === "1";
    const page = pageOf(q.page);
    try {
      // our test calls are for us: Mishlav's users see the calls with customers only (Guy, 26.12)
      const realOnly = req.principal?.role === "mishlav";
      const search = q.q?.trim().slice(0, 100) || undefined;
      const kind = q.kind === "first" || q.kind === "retry" ? q.kind : null;
      const { calls, total } = await deps.admin.calls({ origin, recorded, realOnly, q: search, kind, page, size: PAGE_SIZE });
      return {
        ok: true, origin: origin ?? "all", recorded, calls, ...paging(total, page),
        max_attempts: deps.settings?.dialing.no_answer_streak_max ?? null,
      };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  app.get("/api/admin/calls/:call_id/recording", async (req, reply) => {
    const callId = (req.params as { call_id: string }).call_id;
    if (!deps.admin?.recordingUrl) return reply.code(409).send({ ok: false, error: "no_recordings", message_he: "אין הקלטות בשרת הזה" });
    try {
      const url = await deps.admin.recordingUrl(callId);
      if (!url) return reply.code(404).send({ ok: false, error: "not_recorded", message_he: "לשיחה הזאת אין הקלטה" });
      return { ok: true, url };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  app.get("/api/admin/calls/:call_id", async (req, reply) => {
    const { call_id: callId } = req.params as { call_id: string };
    if (!CALL_ID.test(callId)) return reply.code(400).send({ ok: false, error: "invalid_call_id" });
    let call: Awaited<ReturnType<AdminStore["call"]>> = null;
    try {
      call = deps.admin ? await deps.admin.call(callId) : null;
    } catch (err) {
      return supabaseError(reply, err);
    }
    // the database keeps it after a deploy; during the call (and for a scenario test) only this server's disk has it
    const stored = call?.transcript?.length ? call.transcript : null;
    const transcript = stored ?? (deps.transcriptsDir ? readTranscript(deps.transcriptsDir, callId) : []);
    const tools = deps.toolLog ? toolCallsWhere(deps.toolLog, (e) => e.call_id === callId) : [];
    const errors = deps.toolLog
      ? deps.toolLog
          .readAll()
          .filter((l): l is { type: string; ts: string; call_id: string; what: string; error: string } => {
            const o = l as { type?: string; call_id?: string };
            return o?.type === "supabase_error" && o.call_id === callId;
          })
          .map(({ ts, what, error }) => ({ ts, what, error }))
      : [];
    const live = deps.phone?.line?.status().call?.id === callId;
    if (!call && !transcript.length && !tools.length && !live) {
      return reply.code(404).send({ ok: false, error: "unknown_call", message_he: "אין שיחה כזו" });
    }
    const { transcript: _omit, ...row } = call ?? { transcript: null };
    return {
      ok: true,
      call: call ? row : null,
      live,
      transcript,
      transcript_source: stored ? "db" : transcript.length ? "file" : "none",
      tools,
      errors,
    };
  });

  // ---- rep tasks
  app.get("/api/admin/rep-tasks", async (req, reply) => {
    if (!deps.admin) return reply.code(409).send(noSupabase);
    const q = query(req.query);
    const open = q.open !== "0";
    const page = pageOf(q.page);
    try {
      const { tasks, total } = await deps.admin.repTasks({ openOnly: open, page, size: PAGE_SIZE });
      return { ok: true, open, tasks, ...paging(total, page) };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  app.post("/api/admin/rep-tasks/:id/done", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) return reply.code(400).send({ ok: false, error: "invalid_id" });
    if (!deps.admin) return reply.code(409).send(noSupabase);
    try {
      const task = await deps.admin.repTaskDone(id);
      if (!task) return reply.code(404).send({ ok: false, error: "unknown_task", message_he: "אין משימה כזו" });
      deps.changes?.notify();
      return { ok: true, task };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });

  // ---- this server's live log
  app.get("/api/admin/logs", async (req) => {
    const since = Number(query(req.query).since) || 0;
    const r = deps.serverLog?.since(since) ?? { seq: 0, lines: [] };
    return { ok: true, ...serverKind(env), boot: deps.serverLog?.boot ?? null, seq: r.seq, lines: r.lines };
  });

  // ---- the log before this server started (a deploy / restart): kept in Supabase
  app.get("/api/admin/logs/history", async (req, reply) => {
    const q = query(req.query);
    const limit = Math.min(Math.max(Number(q.limit) || 1000, 1), 5000);
    try {
      const lines = (await deps.serverLog?.history({ callId: q.call_id || undefined, limit })) ?? [];
      return { ok: true, lines };
    } catch (err) {
      return supabaseError(reply, err);
    }
  });
}
