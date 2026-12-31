/**
 * The contacts in Supabase (supabase/migrations): who the bot calls, and how each call updates them.
 *
 * `contacts` is an exact copy of the Gold export (Gold's 16 columns, nothing of ours). The bot writes its results
 * into Gold's own fields (notes "[הערת הבוט] ..." lines, status); what it needs for dialing is in `bot_state`.
 *
 * Which record, when:
 *   1. dial a contact  -> callStarted(call_id, gold_record_id): calls row links the call to the contact (in_call)
 *   2. every tool      -> toolEvent(call_id, ...): Gold notes/status, bot_state, rep task of THAT contact
 *   3. the call ends   -> callEnded(call_id, ...): no result -> queued for a retry; after the last try: closed, or
 *                         a rep when the customer answered before (settings.yaml dialing, packages/shared/src/retry.ts)
 * The decisions live in SQL (bot_call_started / bot_tool_event / bot_call_ended), one transaction each. A call
 * that is not a contact's (a scenario test) has no calls row, so it changes nothing.
 * Gold pulls what the bot changed with goldChanges() (GET /api/gold/changes).
 */
import type { CallSummarizer } from "./call-summary";
import type { CallJudge, CallVerdict } from "./call-verdict";
import type { DayReviewCall, ShadowReviewRow, ShadowReviewStore } from "./day-review";
import type { NotesSummarizer } from "./notes";
import type { AiUsage, RepRules, Settings } from "@mishlav/shared";
import type { Gender } from "./gender";
import type { LogStore, StoredLogLine } from "./serverlog";
import { StudyDayExists, type StudyDayRow, type StudyDayStore, type StudyDayWrite } from "./study-days";
import { type DashboardUser, type UserStore, UserExists } from "./users";
import type { TranscriptImprover } from "./better-transcript";
import type { TranscriptLine } from "./transcripts";

/** Gold's columns, as in the export (settings.yaml gold_import.columns). */
export interface Contact {
  gold_record_id: string;
  national_id: string | null;
  company: string | null;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  phone2: string | null;
  phone3: string | null;
  notes: string | null;
  city: string | null;
  address: string | null;
  address2: string | null;
  department: string | null;
  requested_course: string | null;
  source: string | null;
  status: string | null;
}

/** The bot's side of a contact (internal: Gold never sees it). */
export interface BotState {
  bot_status: string;
  /** every call ever */
  attempts: number;
  /** no-result calls in a row (0 after the customer answered, or a wrong number moved to the next phone) */
  no_answer_streak: number;
  /** the customer answered at least once */
  ever_answered: boolean;
  next_call_at: string | null;
  callback_at: string | null;
  last_call_at: string | null;
  last_outcome: string | null;
  interested_day_id: string | null;
  customer_gender: Gender | null;
  /** which phone the bot dials: 1 = phone, 2 = phone2, 3 = phone3 */
  phone_index: number;
  gold_changed_at: string | null;
  /** Texter refused a WhatsApp to them (they unsubscribed): the bot doesn't offer one (Guy, 29.12) */
  whatsapp_blocked?: boolean;
}

/** A contact as the dialer and the dashboard read it. */
export interface ContactRecord extends Contact {
  bot_state: BotState | null;
  rep_tasks?: { reason: string; callback_at: string | null; done: boolean; created_at: string }[];
  /** the contacts export only: its latest call with a summary */
  calls?: { summary: string | null; started_at: string }[];
}

/** What Gold receives: the changed contacts (Gold's columns only) and the `since` for the next pull. */
export interface GoldChanges {
  until: string;
  contacts: Contact[];
}

/** Where a call came from: the automatic dialer, or a test from the dashboard (calls.origin). */
export type CallOrigin = "dialer" | "manual";

/**
 * A call's own details in calls: the number it was on and who the bot talked to (a test call has no contact), and
 * at a test call's end how long it was and whether someone answered (a contact's call: bot_call_ended does that).
 */
export interface CallInfo {
  /** +972...: the number dialed, or the caller's on an incoming call */
  number?: string | null;
  /** the name the bot was given, on a call without a contact */
  contact_name?: string | null;
  direction?: "in" | "out";
  scenario?: string | null;
  duration_sec?: number;
  answered?: boolean;
}

/** The dialer's on/off switch (table dialer_control): it survives restarts and deploys. */
export interface DialerControl {
  enabled: boolean;
  changed_at: string;
  reason: string | null;
  /** pilot: at most this many dialer calls a day; null / missing = no limit */
  daily_limit?: number | null;
  /** of those, at most this many repeat calls (Guy, 30.12, from the dashboard); null / missing = settings.yaml's */
  retry_limit?: number | null;
}

/** The admins' settings screen (dialer_control, 13.12). */
export interface AdminSettings {
  /** a rep calls back from the next business day only (Mishlav's CRM updates at the end of each business day) */
  rep_next_day_only: boolean;
  /** minutes per rep callback: no two customers in the same minutes */
  rep_slot_minutes: number;
  /** reps who call back at the same time */
  rep_parallel: number;
  /** the caller's words over the bot judged by meaning (ElevenLabs + Gemini); off: by length only (as in 2.6) */
  overlap_judge: boolean;
  /** the caller talking over the bot this long stops it without waiting for the judge */
  overlap_long_ms: number;
  /** the system's alerts on WhatsApp (+972...); null: on the dashboard only */
  alert_phone: string | null;
  /** who gets the morning report on WhatsApp: +972... numbers, comma-separated; null: nobody */
  report_phones: string | null;
  /** the business hours from the dashboard (business-hours.ts); null: settings.yaml */
  biz_open: string | null;
  biz_close: string | null;
  /** comma-separated weekdays: sun,mon,... */
  biz_days: string | null;
}
export const ADMIN_SETTINGS_FIELDS = "rep_next_day_only,rep_slot_minutes,rep_parallel,overlap_judge,overlap_long_ms,alert_phone,report_phones,biz_open,biz_close,biz_days";

/** A version of the bot's fixed sentences (sentences.ts): only the changed ones. */
export interface SentenceVersion {
  id: number;
  created_at: string;
  created_by: string;
  note: string;
  sentences: Record<string, unknown>;
}
/** The versions of the bot's fixed sentences (Supabase bot_sentence_versions): the latest is the active one. */
export interface SentenceStore {
  /** newest first */
  sentenceVersions(limit: number): Promise<SentenceVersion[]>;
  addSentenceVersion(v: { created_by: string; note: string; sentences: Record<string, unknown> }): Promise<SentenceVersion>;
}

/** The morning report's bookkeeping (daily-report.ts). */
export interface ReportStore {
  /** true for the one that claims the day first: two servers, or a restart, never send it twice */
  claimReport(day: string): Promise<boolean>;
  finishReport(day: string, result: { contacts: number; sent_to: number; error: string | null }): Promise<void>;
  /** the day's Excel in the private bucket "reports"; returns a link valid for 3 days (WhatsApp fetches it) */
  saveReportFile(name: string, file: Buffer): Promise<string>;
}

/** The day's repeat calls (settings dialing): at most `limit`, one every `every` calls; counted since `since`. */
export interface RetryCap {
  since: Date;
  limit?: number;
  every?: number;
}

/** bot_day_plan's question: today from midnight (open: the dialer still calls today) and the next day's end. */
export interface DayPlanQuery {
  todayStart: Date;
  todayOpen: boolean;
  nextEnd: Date;
  courses: string[];
  dailyLimit: number | null;
  retryLimit: number | null;
}
/** One contact in a day's plan: callback (a call set for the day), retry (attempt X) or new. */
export interface PlanItem {
  group: "callback" | "retry" | "new";
  attempt: number;
  at: string | null;
  callback_at: string | null;
  last_at: string | null;
  last_outcome: string | null;
  last_answered: boolean;
  last_spoke: boolean;
}
interface RawPlan {
  done: number;
  retries_done: number;
  limit: number | null;
  items: (PlanItem & { id: string })[];
}
export interface RetryQueue {
  calls_today: number;
  retries_today: number;
  daily_limit: number | null;
  items: (ContactRecord & { plan: PlanItem })[];
}
export interface DayPlan {
  done: number;
  retries_done: number;
  limit: number | null;
  items: (ContactRecord & { plan: PlanItem })[];
}

/** A contact in the dialing queue (bot_next_due). */
export interface QueuedContact {
  gold_record_id: string;
  bot_status: string;
  next_call_at: string | null;
}

/** What the automatic dialer (dialer.ts) reads and writes, besides the contacts themselves. */
export interface DialerStore {
  get(goldRecordId: string): Promise<ContactRecord | null>;
  dialerControl(): Promise<DialerControl>;
  setDialer(enabled: boolean, reason: string | null): Promise<DialerControl>;
  /** The pilot's daily call limit (null: none). */
  setDailyLimit?(limit: number | null): Promise<void>;
  /** Of them, how many repeat calls a day (null: settings.yaml's daily_retry_limit). */
  setRetryLimit?(limit: number | null): Promise<void>;
  /**
   * The next contact to dial at `now` (callbacks, then retries, then new), skipping `skip`; only contacts whose
   * requested course is in `courses` (settings dialing.requested_courses; empty = everyone).
   */
  /** retries: a cap on the day's repeat calls (since = the day's start); callbacks are never held back */
  nextDue(now: Date, skip: string[], courses?: string[], retries?: RetryCap): Promise<QueuedContact | null>;
  /** The first contact whose time comes after `now` (for the dashboard, when nothing is due). */
  nextScheduled(now: Date, courses?: string[]): Promise<QueuedContact | null>;
  /** No valid phone: out of the queue as a wrong number. Returns the contact's status after it. */
  markNoPhone(goldRecordId: string): Promise<string | null>;
  /** The phone at phone_index is no good: dial phone `index` from now on (a note in Gold says so). */
  usePhone(goldRecordId: string, index: number): Promise<void>;
  /**
   * One call per number: `number` (+972...) was already called on another contact -> this one is closed as
   * 'duplicate' (a note in Gold) and that contact's id is returned; null: not called before, dial it.
   */
  markDuplicate(goldRecordId: string, number: string): Promise<string | null>;
  /** How many calls of this origin started since `since`. */
  callsSince(since: Date, origin: CallOrigin): Promise<number>;
}

/** When the bot stops calling a contact (settings.yaml dialing). */
export interface CallLimits {
  noAnswerStreakMax: number;
  maxTotalCalls: number;
}

export interface ContactStore {
  list(): Promise<ContactRecord[]>;
  get(goldRecordId: string): Promise<ContactRecord | null>;
  callStarted(callId: string, goldRecordId: string, origin?: CallOrigin): Promise<void>;
  toolEvent(callId: string, tool: string, params: unknown, result: unknown): Promise<string | null>;
  /** Out of the queue as do_not_call without a call (the reps' notes say so), with a note in Gold. Returns the status. */
  markDoNotCall?(goldRecordId: string, note: string): Promise<string | null>;
  /** nextCallAt[i] = the next call if this one makes a no-answer streak of i + 1 (noAnswerRetryTimes). */
  /** answered: the customer said something (the transcript has their lines) - not only when a tool ran (27.12) */
  callEnded(callId: string, durationSec: number, nextCallAt: Date[], limits: CallLimits, answered?: boolean): Promise<string | null>;
  /** The contacts the bot changed after `since` (none: everything it ever changed). */
  goldChanges(since?: string): Promise<GoldChanges>;
  /** The phone a contact's call is on (as written in Gold; null: not a contact's call, or no phone). */
  callNumber(callId: string): Promise<string | null>;
  /** Stores the call's transcript (calls.transcript) so it outlives the server's disk. Card numbers already removed. */
  saveTranscript?(callId: string, lines: TranscriptLine[]): Promise<void>;
  /** The transcript made again after the call is on its way ('improving') or failed (null; better-transcript.ts). */
  saveTranscriptStatus?(callId: string, status: "improving" | null): Promise<void>;
  /** The transcript made again after the call becomes calls.transcript; the live one is kept (calls.transcript_live). */
  saveBetterTranscript?(callId: string, lines: TranscriptLine[], live: TranscriptLine[]): Promise<void>;
  /** Stores the call's short summary (calls.summary, the dashboard's call drawer; call-summary.ts). */
  saveCallSummary?(callId: string, summary: string): Promise<void>;
  /** Texter refused a WhatsApp to this call's customer (unsubscribed): remembered for the next calls. */
  whatsAppBlocked?(callId: string): Promise<void>;
  /** The call's outcome as recorded now (calls.outcome; null: none, or no such call). */
  callOutcome?(callId: string): Promise<string | null>;
  /** the AI's reading of a talked call without a result (call-verdict.ts): interest -> a rep, none -> closed */
  aiVerdict?(callId: string, verdict: CallVerdict, note: string, callbackAt?: Date | null): Promise<string | null>;
  /** The better transcript shows interest in a call closed as not interested: a rep calls back (bot_ai_reverdict). */
  aiReverdict?(callId: string, note: string, callbackAt?: Date | null): Promise<string | null>;
  /** A secret kept in the database (server_secrets, no access but the server's own key); null: none. */
  serverSecret?(name: string): Promise<string | null>;
  /** Did the dialer ever call this number? (Voicenter's External Layer, routes/voicenter.ts) */
  botCalled?(e164: string, timeoutMs: number): Promise<boolean>;
  /** Uploads the call's recording (an MP3 on this server's disk) to Storage and links it (calls.recording_path). */
  saveRecording?(callId: string, file: string): Promise<void>;
  /** ADDS the bot's summary line to the contact's Gold notes (notes.ts); nothing is deleted. */
  appendBotSummary?(goldRecordId: string, text: string): Promise<void>;
  /** Stores the call's Gemini tokens and their cost (calls.ai_usage / ai_cost_usd). */
  saveUsage?(callId: string, usage: AiUsage, costUsd: number | null): Promise<void>;
  /** A test call without a contact (a typed number, "שיחה אליי", an incoming call): a calls row of its own. */
  testCallStarted?(callId: string, info: CallInfo): Promise<void>;
  /** The call's number, name, direction, scenario; a test call's length and whether someone answered. */
  saveCallInfo?(callId: string, info: CallInfo): Promise<void>;
  /** The voice the team picked in the dashboard for every call (dialer_control.voice); null: PHONE_VOICE. */
  botVoice?(): Promise<string | null>;
  setBotVoice?(voice: string | null): Promise<void>;
  /** The Gemini Live model the team picked for every call (dialer_control.model); null: PHONE_GEMINI_MODEL. */
  botModel?(): Promise<string | null>;
  setBotModel?(model: string | null): Promise<void>;
  /** The admins' settings (dialer_control). */
  adminSettings?(): Promise<AdminSettings>;
  setAdminSettings?(patch: Partial<AdminSettings>): Promise<AdminSettings>;
  /** The rep-callback rules and the open rep tasks' callback times from `since` on (request_human, 13.12). */
  repRules?(since: Date): Promise<RepRules>;
  /** the bot's own callbacks booked from `since` (schedule_callback: one line, one call at a time) */
  botCallbacks?(since: Date): Promise<Date[]>;
}

/** One row of calls (the list leaves the transcript out). */
export interface CallRow {
  call_id: string;
  /** null: a test call without a contact (a typed number, "שיחה אליי", an incoming call) */
  gold_record_id: string | null;
  started_at: string;
  duration_sec: number | null;
  outcome: string | null;
  reason: string | null;
  summary: string | null;
  answered: boolean;
  origin: CallOrigin;
  /** what the call's Gemini tokens cost (USD), when the bot ran */
  ai_cost_usd?: number | null;
  /** its recording in Storage (bucket "recordings"), when it was recorded */
  recording_path?: string | null;
  /** the number the call was on (+972...); null on calls from before it was kept */
  number?: string | null;
  /** who the bot talked to on a call without a contact */
  contact_name?: string | null;
  direction?: "in" | "out";
  scenario?: string | null;
  /** the transcript made again after the call: 'improving' while it runs, 'improved' when done (better-transcript.ts) */
  transcript_status?: "improving" | "improved" | null;
  /** a dialer call's attempt for its contact: 1 the first call, 2 the first repeat ... (calls_set_attempt) */
  attempt?: number | null;
  /** the contact's name (contacts.full_name) */
  full_name: string | null;
}

/** A task the bot left for a rep (request_human, or unreachable after it answered once). */
export interface RepTask {
  id: string;
  gold_record_id: string;
  call_id: string | null;
  reason: string;
  callback_at: string | null;
  note: string | null;
  done: boolean;
  created_at: string;
}

/** A rep task with who to call: the name, and the phone the bot used (bot_state.phone_index) as written in Gold. */
export interface RepTaskRow extends RepTask {
  full_name: string | null;
  phone: string | null;
}

/** dashboard_summary(): today's dialer calls, the contacts' funnel and the queue (supabase/migrations). */
export interface DashboardSummary {
  day_start: string;
  today: { total: number; answered: number; no_result: number; outcomes: Record<string, number>; manual_total: number };
  funnel: { new: number; in_queue: number; handled: number; closed: number };
  by_status: Record<string, number>;
  contacts_total: number;
  /** waiting for a call (new / queued / callback) in the courses the dialer calls */
  dialable_total?: number;
  due_now: number;
  open_rep_tasks: number;
  next_due: { gold_record_id: string; full_name: string | null; bot_status: string; next_call_at: string | null }[];
}

/** The contacts screen's "כל הלקוחות": a search, a bot status, a page (from 1) of `size` rows. */
export interface ContactsQuery {
  q?: string;
  status?: string;
  page: number;
  size: number;
}

/** The calls screen: which calls (origin null = both; recorded = only with a recording), a page (from 1) of `size`. */
export interface CallsQuery {
  origin: CallOrigin | null;
  recorded?: boolean;
  /** Mishlav's users: the calls to and from customers only - the dialer's and incoming ones, not our tests (Guy, 26.12) */
  realOnly?: boolean;
  /** a name or a phone (the contact's, or the number dialed) */
  q?: string;
  /** first calls only, or repeat calls only (the dialer's) */
  kind?: "first" | "retry" | null;
  page: number;
  size: number;
}

/** The rep tasks screen: open ones only (or the done ones too), a page (from 1) of `size`. */
export interface RepTasksQuery {
  openOnly: boolean;
  page: number;
  size: number;
}

/** What the management dashboard reads (routes/admin.ts), besides the contacts list. */
export interface AdminStore {
  /** a link to play the call's recording, valid for an hour (null: not recorded) */
  recordingUrl?(callId: string): Promise<string | null>;
  /** deletes recordings of calls before `before`; returns how many */
  pruneRecordings?(before: Date): Promise<number>;
  /** dayStart: midnight in the business time zone; courses: the ones the dialer calls (the queue counts only those) */
  /** the calls' numbers from `dayStart` up to `until` (none: now); the funnel and the queue are as they are now */
  summary(dayStart: Date, courses?: string[], until?: Date | null): Promise<DashboardSummary>;
  // The three below return the table's columns only (LIST_FIELDS): Gold's notes, addresses etc. are left out.
  /** A page of contacts by name: the search (searchFilter) and the bot's status, with the total that match. */
  contactsPage(query: ContactsQuery): Promise<{ contacts: ContactRecord[]; total: number }>;
  /** What the bot did last: the call in progress first, then by its last call or change, newest first. */
  recentContacts(limit: number): Promise<ContactRecord[]>;
  /** The contacts the bot called or changed from `from` up to `to` (null: no bound), latest activity first. */
  activityIds?(from: Date | null, to: Date | null): Promise<string[]>;
  /** These contacts (the table's columns), in this order. */
  contactsByIds?(ids: string[]): Promise<ContactRecord[]>;
  /** Who the dialer calls today and on the next business day, in three groups (bot_day_plan). */
  dayPlan?(o: DayPlanQuery): Promise<{ today: DayPlan; next: DayPlan }>;
  /** The latest day the daily review (a scheduled Claude session) finished checking every call (ai_reviews). */
  latestReview?(): Promise<{ day: string; done_at: string } | null>;
  /** Everyone waiting for a repeat call, earliest first, and today's calls so far (bot_retry_queue). */
  retryQueue?(todayStart: Date, courses: string[]): Promise<RetryQueue>;
  /** The next contacts the dialer will call, in its order (bot_queue); due: their time has come. */
  queue(now: Date, courses: string[], limit: number): Promise<(ContactRecord & { due: boolean })[]>;
  /** the contact's calls, newest first */
  contactCalls(goldRecordId: string): Promise<CallRow[]>;
  /** all the contact's rep tasks (done ones too), newest first */
  contactRepTasks(goldRecordId: string): Promise<RepTask[]>;
  /** a page of calls, newest first; origin null = both; recorded: only those with a recording */
  calls(query: CallsQuery): Promise<{ calls: CallRow[]; total: number }>;
  call(callId: string): Promise<(CallRow & { transcript: TranscriptLine[] | null }) | null>;
  /** a page of open tasks (or all) by callback time (as soon as possible first); total: all that match */
  repTasks(query: RepTasksQuery): Promise<{ tasks: RepTaskRow[]; total: number }>;
  /** marks a task done; null when there is no such task */
  repTaskDone(id: string): Promise<RepTask | null>;
  /** Every contact that matches the contacts screen's search and status (the Excel export), up to 20,000. */
  contactsExport?(query: Pick<ContactsQuery, "q" | "status"> & { ids?: string[] }): Promise<ContactRecord[]>;
  /** The contacts with this phone (any of their three), to keep a lead added by hand from being there twice. */
  contactsByPhone?(phone: string): Promise<ContactRecord[]>;
  /** A lead added by hand in the dashboard (Eden: one who called the college or wrote, not in Gold). */
  addContact?(contact: NewContact): Promise<void>;
  /** Every lead's record id and dialable phones (gold-import.ts: what an uploaded Excel already has here). */
  importKeys?(): Promise<{ ids: Set<string>; phones: Map<string, string> }>;
  /** New leads from Gold's Excel (gold-import.ts); a record id already here is skipped. */
  insertContacts?(rows: Contact[]): Promise<void>;
}

/** A lead added by hand: Gold's columns that a person types in, and the study day they asked about. */
export interface NewContact {
  gold_record_id: string;
  full_name: string;
  phone: string;
  email?: string | null;
  company?: string | null;
  notes?: string | null;
  requested_course?: string | null;
  source?: string | null;
  interested_day_id?: string;
}

/**
 * Israeli number as dialed: 053-4271418 / 053 4271418 / 0534271418 / +972-53-... -> +972534271418.
 * A mobile (05x) or VoIP (07x) number has 9 digits after the 0, a landline (02/03/04/08/09) 8: Gold has
 * "05-4344607" (a digit missing) and "025-2281098" (one too many), which no line can reach.
 */
export function toE164(phone: string | null | undefined): string | null {
  let digits = (phone ?? "").replace(/\D/g, "");
  if (digits.startsWith("972")) digits = digits.slice(3);
  digits = digits.replace(/^0+/, "");
  return /^[57]\d{8}$/.test(digits) || /^[23489]\d{7}$/.test(digits) ? `+972${digits}` : null;
}

/**
 * A number typed into Gold for want of a real one: the 7 digits after the area code all the same (050-0000000,
 * 03-5555555) or 1234567. Only a contact's phones are checked (pickPhone); test numbers typed in the dashboard are not.
 */
export function isPlaceholderPhone(e164: string): boolean {
  const local = e164.slice(-7);
  return /^(\d)\1{6}$/.test(local) || local === "1234567";
}

/** The contact's phone at phone_index (1 = phone, 2 = phone2, 3 = phone3), as +972...; null: empty, invalid or a placeholder. */
function phoneAt(c: Contact, index: number): string | null {
  const n = toE164([c.phone, c.phone2, c.phone3][index - 1]);
  return n && !isPlaceholderPhone(n) ? n : null;
}

/**
 * The phone the dialer should use: the one at phone_index, or else the next valid one after it (phone2, phone3).
 * Never goes back: a phone the customer said was wrong stays behind. null: none left to dial.
 */
export function pickPhone(c: ContactRecord): { index: number; number: string } | null {
  for (let index = c.bot_state?.phone_index ?? 1; index <= 3; index++) {
    const number = phoneAt(c, index);
    if (number) return { index, number };
  }
  return null;
}

/** The name the bot calls the customer by: the first word of Gold's full name. */
export function firstName(fullName: string | null | undefined): string | null {
  return fullName?.trim().split(/\s+/)[0] || null;
}

/** The phone the bot dials now (bot_state.phone_index), normalised; null when that phone is empty, invalid or a placeholder. */
export function dialNumber(c: ContactRecord): string | null {
  return phoneAt(c, c.bot_state?.phone_index ?? 1);
}

/**
 * Gold's columns under the export's Hebrew headers, in the export's order (gold_import.columns inverted; the
 * first column has no header, so the record id goes under record_id_key).
 */
export function toGoldRecord(c: Contact, gi: Settings["gold_import"]): Record<string, string | null> {
  const row = c as unknown as Record<string, string | null>;
  const out: Record<string, string | null> = {};
  for (const [header, column] of Object.entries(gi.columns)) out[header || gi.record_id_key] = row[column] ?? null;
  return out;
}

const GOLD_FIELDS =
  "gold_record_id,national_id,company,full_name,email,phone,phone2,phone3,notes,city,address,address2,department,requested_course,source,status";
const FIELDS = `${GOLD_FIELDS},bot_state(*),rep_tasks(reason,callback_at,done,created_at)`;
/**
 * The contacts screen's rows: only what the table shows (no notes, addresses...) - a quarter of the bytes, read by
 * every open dashboard on each change (Supabase's free plan counts the traffic). A contact opens with all of it.
 */
const LIST_GOLD = "gold_record_id,full_name,phone,status,requested_course";
/** The automatic-dialing test's contacts (TEST-..): kept out of every real list, queue and feed. */
/** the bot's booked callbacks are read in the middle of a call: wait at most this long (Guy, 14.12) */
export const BOT_CALLBACKS_TIMEOUT_MS = 2000;
export const TEST_PREFIX = "TEST-";
const NOT_TEST = `gold_record_id=not.like.${TEST_PREFIX}*`;
const LIST_STATE = "bot_status,attempts,no_answer_streak,last_call_at,last_outcome,next_call_at,callback_at,phone_index";
const LIST_FIELDS = `${LIST_GOLD},bot_state(${LIST_STATE}),rep_tasks(done)`;
/** The Excel export of the contacts screen (routes/admin.ts): what a person needs to find the lead in Gold. */
const EXPORT_GOLD = "gold_record_id,full_name,phone,phone2,phone3,email,company,requested_course,status,notes";
const EXPORT_MAX = 20000;
const ID_CHUNK = 150;
const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/**
 * The contacts screen's search as a PostgREST or=(...) filter: the text in the name, record id, email, company,
 * city or course; with 4+ digits also in the phones - by the last 7 digits, so 0526268866 finds "052-6268866".
 */
/** One status ("do_not_call") or a group of them ("link_sent,hot_lead": the dashboard's categories, ui.js). */
export function statusFilter(status: string): string {
  return status.includes(",") ? `bot_state.bot_status=in.(${encodeURIComponent(status)})` : `bot_state.bot_status=eq.${encodeURIComponent(status)}`;
}

export function searchFilter(q: string): string {
  const quote = (v: string) => `"*${v.replace(/["\\]/g, "\\$&")}*"`;
  const text = ["full_name", "gold_record_id", "email", "company", "city", "requested_course", "phone", "phone2", "phone3"].map(
    (c) => `${c}.ilike.${quote(q)}`,
  );
  const digits = q.replace(/\D/g, "");
  const phones = digits.length >= 4 ? ["phone", "phone2", "phone3"].map((c) => `${c}.ilike.${quote(digits.slice(-7))}`) : [];
  return `(${[...text, ...phones].join(",")})`;
}

/** PostgREST embeds a one-to-one relation as an object; be safe if it ever comes as a list. */
function normalise(c: ContactRecord): ContactRecord {
  const s = c.bot_state as unknown;
  return { ...c, bot_state: Array.isArray(s) ? ((s[0] as BotState) ?? null) : ((s as BotState) ?? null) };
}

/** Supabase over its REST API (PostgREST), with the service role key - the only role the tables let in. */
const CALL_FIELDS =
  "call_id,gold_record_id,started_at,duration_sec,outcome,reason,summary,answered,origin,ai_cost_usd,recording_path,number,contact_name,direction,scenario,transcript_status,attempt";
const TASK_FIELDS = "id,gold_record_id,call_id,reason,callback_at,note,done,created_at";
type Embedded<T> = T | T[] | null;
const one = <T>(v: Embedded<T> | undefined): T | null => (Array.isArray(v) ? (v[0] ?? null) : (v ?? null));

/** A calls row with its contact embedded (PostgREST) -> CallRow. */
function callRow(r: Omit<CallRow, "full_name"> & { contacts?: Embedded<{ full_name: string | null }> }): CallRow {
  const { contacts, ...call } = r;
  return { ...call, full_name: one(contacts)?.full_name ?? null };
}

/** Did the bot's dialer ever call this number (+972...)? Voicenter's External Layer asks it (routes/voicenter.ts). */
export interface CallerLookup {
  botCalled(e164: string, timeoutMs: number): Promise<boolean>;
}

export class SupabaseContacts implements ContactStore, DialerStore, AdminStore, LogStore, StudyDayStore, UserStore, ReportStore, SentenceStore, ShadowReviewStore, CallerLookup {
  private readonly base: string;
  constructor(
    url: string,
    private readonly serviceKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 5000,
  ) {
    this.base = `${url.replace(/\/+$/, "")}/rest/v1`;
  }

  private async req<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, timeoutMs = this.timeoutMs): Promise<T> {
    const res = await this.fetchImpl(this.base + path, {
      method,
      headers: {
        apikey: this.serviceKey,
        authorization: `Bearer ${this.serviceKey}`,
        "content-type": "application/json",
        accept: "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Supabase ${method} ${path.split("?")[0]}: HTTP ${res.status} ${text.slice(0, 200)}`);
      throw Object.assign(err, { status: res.status });
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  async serverSecret(name: string) {
    const rows = await this.req<{ value: string }[]>("GET", `/server_secrets?select=value&name=eq.${encodeURIComponent(name)}`);
    return rows[0]?.value ?? null;
  }

  async botCalled(e164: string, timeoutMs: number) {
    // the dialer's calls only: a test call from the dashboard is not "the bot called them"
    const rows = await this.req<unknown[]>(
      "GET",
      `/calls?select=call_id&origin=eq.dialer&number=eq.${encodeURIComponent(e164)}&limit=1`,
      undefined,
      {},
      timeoutMs,
    );
    return rows.length > 0;
  }

  // ---- the server log (serverlog.ts): kept 14 days so a deploy doesn't wipe it

  async appendLogs(lines: StoredLogLine[]) {
    await this.req("POST", "/server_logs", lines, { prefer: "return=minimal" });
  }

  logHistory({ excludeBoot, callId, limit }: { excludeBoot: string; callId?: string; limit: number }) {
    const q = [
      "select=boot,seq,ts,kind,call_id,text",
      `boot=neq.${encodeURIComponent(excludeBoot)}`,
      ...(callId ? [`call_id=eq.${encodeURIComponent(callId)}`] : []),
      "order=ts.desc,id.desc",
      `limit=${Math.max(1, Math.min(limit, 5000))}`,
    ];
    return this.req<StoredLogLine[]>("GET", `/server_logs?${q.join("&")}`);
  }

  async pruneLogs(before: Date) {
    await this.req("DELETE", `/server_logs?ts=lt.${encodeURIComponent(before.toISOString())}`, undefined, { prefer: "return=minimal" });
  }

  async list() {
    const rows = await this.req<ContactRecord[]>("GET", `/contacts?select=${FIELDS}&${NOT_TEST}&order=gold_record_id.asc&limit=500`);
    return rows.map(normalise);
  }

  // ---- the dashboard's contacts screen: 5,000+ contacts, so the database searches, filters and pages

  async contactsPage({ q, status, page, size }: ContactsQuery) {
    const filters = [
      NOT_TEST, // the automatic-dialing test's contacts are not Gold's leads
      ...(status ? [statusFilter(status)] : []),
      ...(q ? [`or=${encodeURIComponent(searchFilter(q))}`] : []),
    ];
    const select = `${LIST_GOLD},bot_state!inner(${LIST_STATE}),rep_tasks(done)`;
    const path = `/contacts?select=${select}${filters.map((f) => `&${f}`).join("")}&order=full_name.asc.nullslast,gold_record_id.asc&limit=${size}&offset=${(page - 1) * size}`;
    const { rows, total } = await this.reqCounted<ContactRecord[]>(path);
    return { contacts: rows.map(normalise), total };
  }

  async contactsExport({ q, status, ids }: Pick<ContactsQuery, "q" | "status"> & { ids?: string[] }) {
    // ids: a view's own list (the bot's activity, the next ones in the queue), in its order
    if (ids && !ids.length) return [];
    // its latest call that has a summary (the call drawer's), for the file's "סיכום שיחה אחרונה"
    const select = `${EXPORT_GOLD},bot_state!inner(${LIST_STATE},ever_answered),calls(summary,started_at)`;
    const lastSummary = "calls.summary=not.is.null&calls.order=started_at.desc&calls.limit=1";
    if (ids) {
      // a list of ids (a view, a day, a range): ID_CHUNK of them a request
      const rows = (
        await Promise.all(
          chunks(ids, ID_CHUNK).map((part) => {
            const list = part.map((id) => `"${id.replace(/["\\]/g, "\\$&")}"`).join(",");
            return this.req<ContactRecord[]>("GET", `/contacts?select=${select}&gold_record_id=in.(${encodeURIComponent(list)})&${lastSummary}`);
          }),
        )
      ).flat();
      const byId = new Map(rows.map((c) => [c.gold_record_id, normalise(c)]));
      return ids.map((id) => byId.get(id)).filter((c): c is ContactRecord => !!c);
    }
    const filters = [NOT_TEST, ...(status ? [statusFilter(status)] : []), ...(q ? [`or=${encodeURIComponent(searchFilter(q))}`] : [])];
    const out: ContactRecord[] = [];
    // PostgREST hands out up to 1,000 rows a request
    for (let offset = 0; offset < EXPORT_MAX; offset += 1000) {
      const path = `/contacts?select=${select}${filters.map((f) => `&${f}`).join("")}&${lastSummary}&order=full_name.asc.nullslast,gold_record_id.asc&limit=1000&offset=${offset}`;
      const rows = await this.req<ContactRecord[]>("GET", path);
      out.push(...rows.map(normalise));
      if (rows.length < 1000) break;
    }
    return out;
  }

  async contactsByPhone(phone: string) {
    const local = (toE164(phone) ?? "").slice(-7);
    if (local.length < 7) return [];
    const or = ["phone", "phone2", "phone3"].map((c) => `${c}.ilike."*${local}*"`).join(",");
    const rows = await this.req<ContactRecord[]>("GET", `/contacts?select=${LIST_FIELDS}&${NOT_TEST}&or=${encodeURIComponent(`(${or})`)}&limit=20`);
    // the last 7 digits matched: the whole number must too (052-1234567 is not 054-1234567)
    return rows.map(normalise).filter((c) => [c.phone, c.phone2, c.phone3].some((p) => toE164(p) === toE164(phone)));
  }

  async addContact({ interested_day_id, ...gold }: NewContact) {
    await this.req("POST", "/contacts", gold, { prefer: "return=minimal" }); // the trigger makes its bot_state row
    if (interested_day_id) {
      await this.req("PATCH", `/bot_state?gold_record_id=eq.${encodeURIComponent(gold.gold_record_id)}`, { interested_day_id }, { prefer: "return=minimal" });
    }
  }

  async importKeys() {
    const ids = new Set<string>();
    const phones = new Map<string, string>();
    for (let offset = 0; ; offset += 1000) {
      const rows = await this.req<Pick<Contact, "gold_record_id" | "phone" | "phone2" | "phone3">[]>(
        "GET",
        `/contacts?select=gold_record_id,phone,phone2,phone3&${NOT_TEST}&order=gold_record_id.asc&limit=1000&offset=${offset}`,
      );
      for (const r of rows) {
        ids.add(r.gold_record_id);
        for (const p of [r.phone, r.phone2, r.phone3]) {
          const n = toE164(p);
          if (n && !isPlaceholderPhone(n) && !phones.has(n)) phones.set(n, r.gold_record_id);
        }
      }
      if (rows.length < 1000) break;
    }
    return { ids, phones };
  }

  async insertContacts(rows: Contact[]) {
    // 500 a request; a record id already here is left as it is (its bot_state row comes from the insert trigger)
    for (let i = 0; i < rows.length; i += 500) {
      await this.req("POST", "/contacts?on_conflict=gold_record_id", rows.slice(i, i + 500), {
        prefer: "resolution=ignore-duplicates,return=minimal",
      });
    }
  }

  async recentContacts(limit: number) {
    // what the bot did last: a call (last_call_at) or a change without one (a duplicate, no phone: gold_changed_at)
    const [called, changed] = await Promise.all(
      ["last_call_at", "gold_changed_at"].map((col) =>
        this.req<{ gold_record_id: string; bot_status: string; last_call_at: string | null; gold_changed_at: string | null }[]>(
          "GET",
          `/bot_state?select=gold_record_id,bot_status,last_call_at,gold_changed_at&${col}=not.is.null&${NOT_TEST}&order=${col}.desc&limit=${limit}`,
        ),
      ),
    );
    const at = (s: { bot_status: string; last_call_at: string | null; gold_changed_at: string | null }) =>
      s.bot_status === "in_call" ? "9999" : [s.last_call_at ?? "", s.gold_changed_at ?? ""].sort().at(-1)!;
    const byId = new Map([...called!, ...changed!].map((s) => [s.gold_record_id, at(s)]));
    const ids = [...byId.entries()].sort((a, b) => b[1].localeCompare(a[1])).slice(0, limit).map(([id]) => id);
    return this.contactsInOrder(ids);
  }

  async activityIds(from: Date | null, to: Date | null) {
    const range = (col: string) => (from ? `&${col}=gte.${from.toISOString()}` : "") + (to ? `&${col}=lt.${to.toISOString()}` : "");
    const all = async <T>(path: string) => {
      const out: T[] = [];
      for (let offset = 0; offset < EXPORT_MAX; offset += 1000) {
        const rows = await this.req<T[]>("GET", `${path}&limit=1000&offset=${offset}`);
        out.push(...rows);
        if (rows.length < 1000) break;
      }
      return out;
    };
    // a call in the range, or a change without a call (a duplicate, no phone): the latest of them orders the list
    const [called, changed] = await Promise.all([
      all<{ gold_record_id: string; started_at: string }>(
        `/calls?select=gold_record_id,started_at&gold_record_id=not.is.null&${NOT_TEST}${range("started_at")}&order=started_at.desc`,
      ),
      all<{ gold_record_id: string; gold_changed_at: string }>(
        `/bot_state?select=gold_record_id,gold_changed_at&gold_changed_at=not.is.null&${NOT_TEST}${range("gold_changed_at")}&order=gold_changed_at.desc`,
      ),
    ]);
    const latest = new Map<string, number>();
    for (const [id, at] of [...called.map((r) => [r.gold_record_id, r.started_at]), ...changed.map((r) => [r.gold_record_id, r.gold_changed_at])]) {
      const t = Date.parse(at!);
      if (t > (latest.get(id!) ?? 0)) latest.set(id!, t);
    }
    return [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  }

  contactsByIds(ids: string[]) {
    return this.contactsInOrder(ids);
  }

  async dayPlan(o: DayPlanQuery) {
    const r = await this.req<{ today: RawPlan; next: RawPlan }>("POST", "/rpc/bot_day_plan", {
      p_today_start: o.todayStart.toISOString(),
      p_today_open: o.todayOpen,
      p_next_end: o.nextEnd.toISOString(),
      p_courses: o.courses.length ? o.courses : null,
      p_daily_limit: o.dailyLimit,
      p_retry_limit: o.retryLimit,
    });
    const contacts = new Map(
      (await this.contactsInOrder([...r.today.items, ...r.next.items].map((i) => i.id))).map((c) => [c.gold_record_id, c]),
    );
    const day = (p: RawPlan): DayPlan => ({
      ...p,
      items: p.items.flatMap(({ id, ...plan }) => (contacts.has(id) ? [{ ...contacts.get(id)!, plan }] : [])),
    });
    return { today: day(r.today), next: day(r.next) };
  }

  async latestReview() {
    const rows = await this.req<{ day: string; done_at: string }[]>(
      "GET",
      "/ai_reviews?select=day,done_at&done_at=not.is.null&order=day.desc&limit=1",
    );
    return rows[0] ?? null;
  }

  async retryQueue(todayStart: Date, courses: string[]) {
    const r = await this.req<Omit<RetryQueue, "items"> & { items: (PlanItem & { id: string })[] }>("POST", "/rpc/bot_retry_queue", {
      p_today_start: todayStart.toISOString(),
      p_courses: courses.length ? courses : null,
    });
    const contacts = new Map((await this.contactsInOrder(r.items.map((i) => i.id))).map((c) => [c.gold_record_id, c]));
    return { ...r, items: r.items.flatMap(({ id, ...plan }) => (contacts.has(id) ? [{ ...contacts.get(id)!, plan }] : [])) };
  }

  async queue(now: Date, courses: string[], limit: number) {
    const rows = await this.req<{ gold_record_id: string; due: boolean }[]>("POST", "/rpc/bot_queue", {
      p_now: now.toISOString(),
      p_courses: courses.length ? courses : null,
      p_limit: limit,
    });
    const due = new Map(rows.map((r) => [r.gold_record_id, r.due]));
    return (await this.contactsInOrder(rows.map((r) => r.gold_record_id))).map((c) => ({ ...c, due: due.get(c.gold_record_id) ?? false }));
  }

  /** These contacts, in this order (missing ones left out). */
  private async contactsInOrder(ids: string[]): Promise<ContactRecord[]> {
    if (!ids.length) return [];
    // a day or a range can hold hundreds: a request's URL holds ID_CHUNK of them
    const rows = (
      await Promise.all(
        chunks(ids, ID_CHUNK).map((part) => {
          const list = part.map((id) => `"${id.replace(/["\\]/g, "\\$&")}"`).join(",");
          return this.req<ContactRecord[]>("GET", `/contacts?select=${LIST_FIELDS}&gold_record_id=in.(${encodeURIComponent(list)})`);
        }),
      )
    ).flat();
    const byId = new Map(rows.map((c) => [c.gold_record_id, normalise(c)]));
    return ids.map((id) => byId.get(id)).filter((c): c is ContactRecord => !!c);
  }

  /** A GET with the total row count (PostgREST's Content-Range "0-49/5298"). */
  private async reqCounted<T>(path: string): Promise<{ rows: T; total: number }> {
    const res = await this.fetchImpl(this.base + path, {
      method: "GET",
      headers: { apikey: this.serviceKey, authorization: `Bearer ${this.serviceKey}`, accept: "application/json", prefer: "count=exact" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`Supabase GET ${path.split("?")[0]}: HTTP ${res.status} ${text.slice(0, 200)}`), { status: res.status });
    const total = Number(res.headers.get("content-range")?.split("/")[1]);
    return { rows: JSON.parse(text) as T, total: Number.isFinite(total) ? total : 0 };
  }

  async get(goldRecordId: string) {
    const rows = await this.req<ContactRecord[]>("GET", `/contacts?select=${FIELDS}&gold_record_id=eq.${encodeURIComponent(goldRecordId)}`);
    return rows[0] ? normalise(rows[0]) : null;
  }

  async callStarted(callId: string, goldRecordId: string, origin: CallOrigin = "manual") {
    await this.req("POST", "/rpc/bot_call_started", { p_call_id: callId, p_gold_record_id: goldRecordId, p_origin: origin });
  }

  toolEvent(callId: string, tool: string, params: unknown, result: unknown) {
    return this.req<string | null>("POST", "/rpc/bot_tool_event", { p_call_id: callId, p_tool: tool, p_params: params ?? {}, p_result: result });
  }

  callEnded(callId: string, durationSec: number, nextCallAt: Date[], limits: CallLimits, answered = false) {
    return this.req<string | null>("POST", "/rpc/bot_call_ended", {
      p_call_id: callId,
      p_duration_sec: Math.round(durationSec),
      p_next_call_at: nextCallAt.map((t) => t.toISOString()),
      p_no_answer_streak_max: limits.noAnswerStreakMax,
      p_max_total_calls: limits.maxTotalCalls,
      p_answered: answered,
    });
  }

  goldChanges(since?: string) {
    return this.req<GoldChanges>("POST", "/rpc/gold_changes", { p_since: since ?? null });
  }

  callNumber(callId: string) {
    return this.req<string | null>("POST", "/rpc/bot_call_number", { p_call_id: callId });
  }

  // ---- call recordings: Supabase Storage, private bucket "recordings" (only this service role reads it)

  private get storage() {
    return this.base.replace(/\/rest\/v1$/, "/storage/v1");
  }

  private async storageReq(method: string, path: string, body?: string | Uint8Array, headers: Record<string, string> = {}, timeoutMs = 60000) {
    const res = await this.fetchImpl(this.storage + path, {
      method,
      headers: { apikey: this.serviceKey, authorization: `Bearer ${this.serviceKey}`, ...headers },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Supabase Storage ${method} ${path.split("?")[0]}: HTTP ${res.status} ${text.slice(0, 200)}`);
    return text ? (JSON.parse(text) as unknown) : null;
  }

  async appendBotSummary(goldRecordId: string, text: string) {
    await this.req("POST", "/rpc/bot_append_summary", { p_id: goldRecordId, p_text: text });
  }

  async saveRecording(callId: string, file: string) {
    const { readFile, unlink } = await import("node:fs/promises");
    const ext = file.endsWith(".mp3") ? "mp3" : "wav"; // MP3; WAV only if encoding failed
    const path = `${callId}.${ext}`;
    await this.storageReq("POST", `/object/recordings/${encodeURIComponent(path)}`, await readFile(file), {
      "content-type": ext === "mp3" ? "audio/mpeg" : "audio/wav",
      "x-upsert": "true",
    });
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, { recording_path: path });
    await unlink(file).catch(() => {}); // kept in Storage now: the server's disk is small
  }

  /** A link to play the recording, valid for an hour (null: not recorded). */
  async recordingUrl(callId: string): Promise<string | null> {
    const rows = await this.req<{ recording_path: string | null }[]>(
      "GET",
      `/calls?select=recording_path&call_id=eq.${encodeURIComponent(callId)}`,
    );
    const path = rows[0]?.recording_path;
    if (!path) return null;
    const r = (await this.storageReq("POST", `/object/sign/recordings/${encodeURIComponent(path)}`, JSON.stringify({ expiresIn: 3600 }), {
      "content-type": "application/json",
    })) as { signedURL?: string } | null;
    return r?.signedURL ? `${this.storage}${r.signedURL.startsWith("/") ? "" : "/"}${r.signedURL}` : null;
  }

  sentenceVersions(limit: number) {
    return this.req<SentenceVersion[]>("GET", `/bot_sentence_versions?select=*&order=id.desc&limit=${limit}`);
  }

  async addSentenceVersion(v: { created_by: string; note: string; sentences: Record<string, unknown> }) {
    const rows = await this.req<SentenceVersion[]>("POST", "/bot_sentence_versions", v, { prefer: "return=representation" });
    if (!rows[0]) throw new Error("bot_sentence_versions: no row back");
    return rows[0];
  }

  async callsToReview(start: Date, end: Date): Promise<DayReviewCall[]> {
    type Row = Omit<DayReviewCall, "status"> & {
      contacts: { bot_state: { bot_status: string } | null } | null;
      shadow_reviews: { call_id: string } | { call_id: string }[] | null;
    };
    // the live transcript when there is one: the decisions are made from what was heard during the call - the one made
    // again from the recording replaced words and once a date (29.12: "15 לינואר" for "ביום חמישי")
    const rows = await this.req<(Row & { transcript_live?: DayReviewCall["transcript"] })[]>(
      "GET",
      "/calls?select=call_id,started_at,duration_sec,outcome,reason,transcript,transcript_live,contacts(bot_state(bot_status)),shadow_reviews(call_id)" +
        `&origin=eq.dialer&started_at=gte.${encodeURIComponent(start.toISOString())}&started_at=lt.${encodeURIComponent(end.toISOString())}` +
        "&order=started_at&limit=2000",
    );
    return rows
      .filter((r) => !r.shadow_reviews || (Array.isArray(r.shadow_reviews) && r.shadow_reviews.length === 0))
      .map(({ contacts, shadow_reviews: _, transcript_live, ...c }) => ({
        ...c,
        transcript: transcript_live ?? c.transcript,
        status: contacts?.bot_state?.bot_status ?? null,
      }));
  }

  async saveShadowReviews(rows: ShadowReviewRow[]) {
    await this.req("POST", "/shadow_reviews?on_conflict=call_id", rows, { prefer: "resolution=ignore-duplicates,return=minimal" });
  }

  async claimReport(day: string) {
    const rows = await this.req<unknown[]>("POST", "/daily_reports?on_conflict=day", { day }, {
      prefer: "resolution=ignore-duplicates,return=representation",
    });
    return rows.length === 1;
  }

  async finishReport(day: string, result: { contacts: number; sent_to: number; error: string | null }) {
    await this.req("PATCH", `/daily_reports?day=eq.${day}`, result);
  }

  async saveReportFile(name: string, file: Buffer) {
    await this.storageReq("POST", `/object/reports/${encodeURIComponent(name)}`, file, {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "x-upsert": "true",
    });
    const r = (await this.storageReq("POST", `/object/sign/reports/${encodeURIComponent(name)}`, JSON.stringify({ expiresIn: 3 * 86400 }), {
      "content-type": "application/json",
    })) as { signedURL?: string } | null;
    if (!r?.signedURL) throw new Error("Supabase Storage: no signed link for the report");
    return `${this.storage}${r.signedURL.startsWith("/") ? "" : "/"}${r.signedURL}`;
  }

  /** Deletes recordings older than `before` (retention), and unlinks them from their calls. Returns how many. */
  async pruneRecordings(before: Date): Promise<number> {
    const rows = await this.req<{ call_id: string; recording_path: string }[]>(
      "GET",
      `/calls?select=call_id,recording_path&recording_path=not.is.null&started_at=lt.${encodeURIComponent(before.toISOString())}&limit=500`,
    );
    if (!rows.length) return 0;
    await this.storageReq("DELETE", "/object/recordings", JSON.stringify({ prefixes: rows.map((r) => r.recording_path) }), {
      "content-type": "application/json",
    });
    const ids = rows.map((r) => `"${r.call_id.replace(/"/g, "")}"`).join(",");
    await this.req("PATCH", `/calls?call_id=in.(${encodeURIComponent(ids)})`, { recording_path: null });
    return rows.length;
  }

  async saveUsage(callId: string, usage: AiUsage, costUsd: number | null) {
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, { ai_usage: usage, ai_cost_usd: costUsd });
  }

  async saveTranscript(callId: string, lines: TranscriptLine[]) {
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, { transcript: lines });
  }

  async saveTranscriptStatus(callId: string, status: "improving" | null) {
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, { transcript_status: status });
  }

  async whatsAppBlocked(callId: string) {
    await this.req("POST", "/rpc/bot_whatsapp_blocked", { p_call_id: callId });
  }

  async callOutcome(callId: string) {
    const rows = await this.req<{ outcome: string | null }[]>("GET", `/calls?select=outcome&call_id=eq.${encodeURIComponent(callId)}`);
    return rows[0]?.outcome ?? null;
  }

  async saveBetterTranscript(callId: string, lines: TranscriptLine[], live: TranscriptLine[]) {
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, {
      transcript: lines,
      transcript_live: live,
      transcript_status: "improved",
    });
  }

  async aiVerdict(callId: string, verdict: CallVerdict, note: string, callbackAt?: Date | null) {
    return this.req<string | null>("POST", "/rpc/bot_ai_verdict", {
      p_call_id: callId,
      p_verdict: verdict,
      p_note: note || null,
      p_callback_at: callbackAt ? callbackAt.toISOString() : null,
    });
  }

  async aiReverdict(callId: string, note: string, callbackAt?: Date | null) {
    return this.req<string | null>("POST", "/rpc/bot_ai_reverdict", {
      p_call_id: callId,
      p_note: note || null,
      p_callback_at: callbackAt ? callbackAt.toISOString() : null,
    });
  }

  async saveCallSummary(callId: string, summary: string) {
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, { summary });
  }

  async testCallStarted(callId: string, info: CallInfo) {
    await this.req("POST", "/calls", { call_id: callId, origin: "manual", ...info }, { prefer: "return=minimal" });
  }

  async saveCallInfo(callId: string, info: CallInfo) {
    await this.req("PATCH", `/calls?call_id=eq.${encodeURIComponent(callId)}`, info);
  }

  // ---- the management dashboard (AdminStore)
  summary(dayStart: Date, courses: string[] = [], until: Date | null = null) {
    return this.req<DashboardSummary>("POST", "/rpc/dashboard_summary", {
      p_day_start: dayStart.toISOString(),
      p_courses: courses.length ? courses : null,
      ...(until && { p_until: until.toISOString() }),
    });
  }

  async contactCalls(goldRecordId: string) {
    const rows = await this.req<Omit<CallRow, "full_name">[]>(
      "GET",
      `/calls?select=${CALL_FIELDS}&gold_record_id=eq.${encodeURIComponent(goldRecordId)}&order=started_at.desc&limit=200`,
    );
    return rows.map((r) => ({ ...r, full_name: null }));
  }

  contactRepTasks(goldRecordId: string) {
    return this.req<RepTask[]>(
      "GET",
      `/rep_tasks?select=${TASK_FIELDS}&gold_record_id=eq.${encodeURIComponent(goldRecordId)}&order=created_at.desc`,
    );
  }

  async calls({ origin, recorded, realOnly, q, kind, page, size }: CallsQuery) {
    // a search: the contacts that match it (name, phones), and calls to a number that holds its digits
    let search = "";
    if (q) {
      const ids = (await this.req<{ gold_record_id: string }[]>("GET", `/contacts?select=gold_record_id&or=${encodeURIComponent(searchFilter(q))}&limit=200`))
        .map((c) => `"${c.gold_record_id.replace(/["\\]/g, "\\$&")}"`);
      const digits = q.replace(/\D/g, "");
      const parts = [
        ...(ids.length ? [`gold_record_id.in.(${ids.join(",")})`] : []),
        ...(digits.length >= 4 ? [`number.ilike."*${digits.slice(-7)}*"`] : []),
        `contact_name.ilike."*${q.replace(/["\\*]/g, "")}*"`,
      ];
      search = `&or=${encodeURIComponent(`(${parts.join(",")})`)}`;
    }
    const attempt = kind === "first" ? "&attempt=eq.1" : kind === "retry" ? "&attempt=gt.1" : "";
    const real = realOnly ? (search ? "&origin=neq.manual" : `&or=${encodeURIComponent("(origin.eq.dialer,direction.eq.in)")}`) : "";
    const { rows, total } = await this.reqCounted<Parameters<typeof callRow>[0][]>(
      `/calls?select=${CALL_FIELDS},contacts(full_name)${origin ? `&origin=eq.${origin}` : ""}${recorded ? "&recording_path=not.is.null" : ""}` +
        `${real}${search}${attempt}` +
        `&order=started_at.desc&limit=${size}&offset=${(page - 1) * size}`,
    );
    return { calls: rows.map(callRow), total };
  }

  async call(callId: string) {
    const rows = await this.req<(Parameters<typeof callRow>[0] & { transcript: TranscriptLine[] | null })[]>(
      "GET",
      `/calls?select=${CALL_FIELDS},transcript,contacts(full_name)&call_id=eq.${encodeURIComponent(callId)}`,
    );
    return rows[0] ? { ...callRow(rows[0]), transcript: rows[0].transcript ?? null } : null;
  }

  async repTasks({ openOnly, page, size }: RepTasksQuery) {
    type Row = RepTask & {
      contacts: Embedded<Pick<Contact, "full_name" | "phone" | "phone2" | "phone3"> & { bot_state: Embedded<{ phone_index: number }> }>;
    };
    // open ones by when to call (as soon as possible first); with the done ones, the newest first
    const order = openOnly ? "callback_at.asc.nullsfirst,created_at.asc" : "done.asc,callback_at.asc.nullsfirst,created_at.desc";
    const { rows, total } = await this.reqCounted<Row[]>(
      `/rep_tasks?select=${TASK_FIELDS},contacts(full_name,phone,phone2,phone3,bot_state(phone_index))` +
        `${openOnly ? "&done=eq.false" : ""}&order=${order}&limit=${size}&offset=${(page - 1) * size}`,
    );
    const tasks = rows.map(({ contacts, ...task }) => {
      const c = one(contacts);
      const phones = [c?.phone, c?.phone2, c?.phone3];
      const used = phones[(one(c?.bot_state)?.phone_index ?? 1) - 1] ?? null;
      return { ...task, full_name: c?.full_name ?? null, phone: used || c?.phone || null };
    });
    return { tasks, total };
  }

  async repTaskDone(id: string) {
    const rows = await this.req<RepTask[]>(
      "PATCH",
      `/rep_tasks?id=eq.${encodeURIComponent(id)}&select=${TASK_FIELDS}`,
      { done: true },
      { prefer: "return=representation" },
    );
    return rows[0] ?? null;
  }

  async dialerControl() {
    const rows = await this.req<DialerControl[]>("GET", "/dialer_control?select=enabled,changed_at,reason,daily_limit,retry_limit");
    if (!rows[0]) throw new Error("dialer_control has no row (supabase/migrations)");
    return rows[0];
  }

  async botVoice() {
    const rows = await this.req<{ voice: string | null }[]>("GET", "/dialer_control?select=voice");
    return rows[0]?.voice ?? null;
  }

  async setBotVoice(voice: string | null) {
    await this.req("PATCH", "/dialer_control?id=eq.true", { voice });
  }

  async botModel() {
    const rows = await this.req<{ model: string | null }[]>("GET", "/dialer_control?select=model");
    return rows[0]?.model ?? null;
  }

  async setBotModel(model: string | null) {
    await this.req("PATCH", "/dialer_control?id=eq.true", { model });
  }

  async adminSettings() {
    const rows = await this.req<AdminSettings[]>("GET", `/dialer_control?select=${ADMIN_SETTINGS_FIELDS}`);
    if (!rows[0]) throw new Error("dialer_control has no row (supabase/migrations)");
    return rows[0];
  }

  async setAdminSettings(patch: Partial<AdminSettings>) {
    const rows = await this.req<AdminSettings[]>("PATCH", `/dialer_control?id=eq.true&select=${ADMIN_SETTINGS_FIELDS}`, patch, {
      prefer: "return=representation",
    });
    if (!rows[0]) throw new Error("dialer_control has no row (supabase/migrations)");
    return rows[0];
  }

  async repRules(since: Date) {
    const [s, open] = await Promise.all([
      this.adminSettings(),
      this.req<{ callback_at: string }[]>(
        "GET",
        `/rep_tasks?select=callback_at&done=eq.false&callback_at=gte.${encodeURIComponent(since.toISOString())}`,
      ),
    ]);
    return {
      nextDayOnly: s.rep_next_day_only,
      slotMinutes: s.rep_slot_minutes,
      parallel: s.rep_parallel,
      taken: open.map((r) => new Date(r.callback_at)),
    };
  }

  /** In the middle of a call, the customer waiting: ~0.1 s normally; no answer in BOT_CALLBACKS_TIMEOUT_MS -> the
   * time as asked (at worst two customers on the same minutes, called one after the other) rather than silence. */
  async botCallbacks(since: Date) {
    const rows = await this.req<{ callback_at: string }[]>(
      "GET",
      `/bot_state?select=callback_at&bot_status=eq.callback&callback_at=gte.${encodeURIComponent(since.toISOString())}`,
      undefined,
      {},
      BOT_CALLBACKS_TIMEOUT_MS,
    );
    return rows.map((r) => new Date(r.callback_at));
  }

  // ---- the study days (study-days.ts): the dashboard edits them, the bot reads them every minute

  studyDays() {
    return this.req<StudyDayRow[]>("GET", "/study_days?select=*&order=date.asc,id.asc");
  }

  async createStudyDay(row: StudyDayWrite & { id: string }) {
    try {
      const rows = await this.req<StudyDayRow[]>("POST", "/study_days", row, { prefer: "return=representation" });
      return rows[0]!;
    } catch (err) {
      if ((err as { status?: number }).status === 409) throw new StudyDayExists(row.id);
      throw err;
    }
  }

  async updateStudyDay(id: string, row: StudyDayWrite) {
    const rows = await this.req<StudyDayRow[]>(
      "PATCH",
      `/study_days?id=eq.${encodeURIComponent(id)}`,
      { ...row, updated_at: new Date().toISOString() },
      { prefer: "return=representation" },
    );
    return rows[0] ?? null;
  }

  async setStudyDayArchived(id: string, archived: boolean) {
    const at = new Date().toISOString();
    const rows = await this.req<StudyDayRow[]>(
      "PATCH",
      `/study_days?id=eq.${encodeURIComponent(id)}`,
      { archived_at: archived ? at : null, updated_at: at },
      { prefer: "return=representation" },
    );
    return rows[0] ?? null;
  }

  // ---- the dashboard's logins (users.ts)
  dashboardUsers() {
    return this.req<DashboardUser[]>("GET", "/dashboard_users?select=*&order=created_at.asc");
  }

  async createDashboardUser(row: Pick<DashboardUser, "phone" | "name" | "role" | "password_hash">) {
    try {
      const rows = await this.req<DashboardUser[]>("POST", "/dashboard_users", row, { prefer: "return=representation" });
      return rows[0]!;
    } catch (err) {
      if ((err as { status?: number }).status === 409) throw new UserExists(row.phone);
      throw err;
    }
  }

  async updateDashboardUser(id: string, patch: Partial<DashboardUser>) {
    const rows = await this.req<DashboardUser[]>("PATCH", `/dashboard_users?id=eq.${encodeURIComponent(id)}`, patch, {
      prefer: "return=representation",
    });
    return rows[0] ?? null;
  }

  async setDailyLimit(limit: number | null) {
    await this.req("PATCH", "/dialer_control?id=eq.true", { daily_limit: limit });
  }

  async setRetryLimit(limit: number | null) {
    await this.req("PATCH", "/dialer_control?id=eq.true", { retry_limit: limit });
  }

  setDialer(enabled: boolean, reason: string | null) {
    return this.req<DialerControl>("POST", "/rpc/dialer_set", { p_enabled: enabled, p_reason: reason });
  }

  async nextDue(now: Date, skip: string[], courses: string[] = [], retries?: RetryCap) {
    const rows = await this.req<QueuedContact[]>("POST", "/rpc/bot_next_due_for", {
      p_now: now.toISOString(),
      p_skip: skip,
      p_courses: courses.length ? courses : null,
      p_day_start: retries ? retries.since.toISOString() : null,
      p_retry_limit: retries?.limit ?? null,
      p_retry_every: retries?.every ?? null,
    });
    return rows[0] ?? null;
  }

  async nextScheduled(now: Date, courses: string[] = []) {
    // only the courses the dialer calls: the contact's requested_course through the join (contacts!inner)
    const byCourse = courses.length
      ? `,contacts!inner(requested_course)&contacts.requested_course=in.(${courses.map((c) => encodeURIComponent(`"${c}"`)).join(",")})`
      : "";
    const rows = await this.req<(QueuedContact & { contacts?: unknown })[]>(
      "GET",
      `/bot_state?select=gold_record_id,bot_status,next_call_at${byCourse}&bot_status=in.(new,queued,callback)&${NOT_TEST}` +
        `&next_call_at=gt.${encodeURIComponent(now.toISOString())}&order=next_call_at.asc,gold_record_id.asc&limit=1`,
    );
    const row = rows[0];
    return row ? { gold_record_id: row.gold_record_id, bot_status: row.bot_status, next_call_at: row.next_call_at } : null;
  }

  markNoPhone(goldRecordId: string) {
    return this.req<string | null>("POST", "/rpc/bot_mark_no_phone", { p_gold_record_id: goldRecordId });
  }

  markDoNotCall(goldRecordId: string, note: string) {
    return this.req<string | null>("POST", "/rpc/bot_mark_do_not_call", { p_gold_record_id: goldRecordId, p_note: note });
  }

  async usePhone(goldRecordId: string, index: number) {
    await this.req("POST", "/rpc/bot_use_phone", { p_gold_record_id: goldRecordId, p_phone_index: index });
  }

  markDuplicate(goldRecordId: string, number: string) {
    return this.req<string | null>("POST", "/rpc/bot_mark_duplicate", { p_gold_record_id: goldRecordId, p_number: number });
  }

  // ---- the automatic-dialing test (admins): only the TEST- contacts (supabase/migrations/20261201000000_test_contacts.sql)

  async nextDueTests(now: Date, skip: string[]) {
    const rows = await this.req<QueuedContact[]>("POST", "/rpc/bot_next_due_tests", { p_now: now.toISOString(), p_skip: skip });
    return rows[0] ?? null;
  }

  async nextScheduledTests(now: Date) {
    const rows = await this.req<QueuedContact[]>(
      "GET",
      `/bot_state?select=gold_record_id,bot_status,next_call_at&bot_status=in.(new,queued,callback)&gold_record_id=like.${TEST_PREFIX}*` +
        `&next_call_at=gt.${encodeURIComponent(now.toISOString())}&order=next_call_at.asc,gold_record_id.asc&limit=1`,
    );
    return rows[0] ?? null;
  }

  /** The test contacts with their state, rep tasks and whole notes (what the bot wrote shows at the end). */
  async testContacts(): Promise<ContactRecord[]> {
    const rows = await this.req<ContactRecord[]>(
      "GET",
      `/contacts?select=${GOLD_FIELDS},bot_state(*),rep_tasks(reason,callback_at,done,created_at,note)&gold_record_id=like.${TEST_PREFIX}*&order=gold_record_id.asc`,
    );
    return rows.map(normalise);
  }

  /** The 10 test contacts as they start, all on `phone`; returns how many. */
  resetTests(phone: string) {
    return this.req<number>("POST", "/rpc/bot_tests_reset", { p_phone: phone });
  }

  /** The test dialer's latest call (the dashboard shows whom it called last). */
  async lastTestCall(): Promise<LastTestCall | null> {
    const rows = await this.req<LastTestCall[]>(
      "GET",
      `/calls?select=call_id,started_at,number,gold_record_id&gold_record_id=like.${TEST_PREFIX}*&order=started_at.desc&limit=1`,
    );
    return rows[0] ?? null;
  }

  /** The test dialer's calls since `since` (its calls are "manual", on TEST- contacts). */
  async testCallsSince(since: Date) {
    const rows = await this.req<unknown[]>(
      "GET",
      `/calls?select=call_id&gold_record_id=like.${TEST_PREFIX}*&started_at=gte.${encodeURIComponent(since.toISOString())}`,
    );
    return rows.length;
  }

  async callsSince(since: Date, origin: CallOrigin) {
    const rows = await this.req<unknown[]>(
      "GET",
      `/calls?select=call_id&origin=eq.${origin}&started_at=gte.${encodeURIComponent(since.toISOString())}`,
    );
    return rows.length;
  }
}

/**
 * Runs each call's updates one after another, in the order they happened, without holding up the bot's answer.
 * A failure is reported (onError -> the tool log, shown in the dashboard), never thrown at the bot.
 */
/** A test dialer's call, as the dashboard shows the latest one. */
export interface LastTestCall {
  call_id: string;
  started_at: string;
  number: string | null;
  gold_record_id: string;
}

export class ContactEvents {
  private readonly chains = new Map<string, Promise<unknown>>();
  /** sums up the bot's notes when they pile up (notes.ts; main.ts: Gemini). None: no summaries */
  summarizeNotes?: NotesSummarizer;
  /** each answered call's short summary for the dashboard (call-summary.ts; main.ts: Gemini). None: no summary */
  summarizeCall?: CallSummarizer;
  /** after a talked call without a result: interest -> a rep, none -> closed (call-verdict.ts; main.ts: Gemini) */
  judgeCall?: CallJudge;
  /** each answered call's transcript made again from its recording (better-transcript.ts; main.ts: Gemini). None: the live one */
  improveTranscript?: TranscriptImprover;
  /** before dialing: do the reps' notes say the customer asked not to be called? (notes-dnc.ts). None: not checked */
  askedNotToCall?: (notes: string | null | undefined) => Promise<boolean>;
  constructor(
    readonly store: ContactStore,
    private readonly onError: (callId: string, what: string, err: Error) => void,
    /** an update went through (the dashboard's push channel, changes.ts); `what` as given to run() */
    private readonly onChange: (what: string) => void = () => {},
  ) {}

  /** Queues `fn` after the call's earlier updates. Resolves when it ran (for tests and the call's end). */
  run(callId: string, what: string, fn: (s: ContactStore) => Promise<unknown>): Promise<void> {
    const prev = this.chains.get(callId) ?? Promise.resolve();
    const next = prev
      .then(() => fn(this.store))
      .then(
        () => this.onChange(what),
        (err: Error) => this.onError(callId, what, err),
      );
    this.chains.set(callId, next);
    void next.then(() => {
      if (this.chains.get(callId) === next) this.chains.delete(callId);
    });
    return next;
  }
}

/** From the env: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, else no contacts (scenario tests only). */
export function contactStoreFromEnv(env: NodeJS.ProcessEnv): SupabaseContacts | undefined {
  const url = env.SUPABASE_URL?.trim();
  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return url && key ? new SupabaseContacts(url, key) : undefined;
}
