/**
 * Dialing one contact, the same way for the dashboard's "call" button (routes/phone.ts) and the automatic dialer
 * (dialer.ts): load it, never a do-not-call, its phone in use, dial with its name / day / gender, and follow the
 * call so the contact's record is linked now and closed when the line says the call ended (with its transcript
 * stored in calls.transcript, so the dashboard's history survives a deploy).
 */
import { readFileSync } from "node:fs";
import { notesForBot, summarizeIfLong } from "./notes";
import { noAnswerRetryTimes, type Settings } from "@mishlav/shared";
import type { CallEnded, CallOptions, PhoneLine } from "../../phone/src/line.js";
import { aiCostUsd } from "./ai-cost";
import { type CallInfo, type CallOrigin, type ContactEvents, type ContactRecord, type ContactStore, dialNumber, toE164 } from "./contacts";
import { readTranscript, type TranscriptLine, transcriptForDb } from "./transcripts";

/** when the line said the call ended, and its Gemini tokens */
type Ended = { at: number; usage?: CallEnded["usage"]; recording?: string; talkSec?: number };

/** The line's 'ended' events, caught from now on (one can come right after dial() returns). */
interface EndWatch {
  ended: Map<string, Ended>;
  onEnded: (e: CallEnded) => void;
}

function watchEnded(line: PhoneLine): EndWatch {
  const ended = new Map<string, Ended>();
  const onEnded = (e: CallEnded) => ended.set(e.call_id, { at: Date.now(), usage: e.usage, recording: e.recording, talkSec: e.talk_sec });
  line.on("ended", onEnded);
  return { ended, onEnded };
}

export interface DialDeps {
  contacts: ContactEvents;
  settings: Settings;
  line: PhoneLine;
  /** where the line writes each call's transcript (logs/transcripts); none: not stored in the database */
  transcriptsDir?: string;
}

export interface DialOptions extends Omit<CallOptions, "gender" | "ringTimeoutMs" | "notes"> {
  origin: CallOrigin;
  /** dial this number instead of the contact's (dashboard tests) */
  number?: string;
  /** false: don't dial this number (the dialer's DIALER_ONLY_NUMBERS) */
  allowNumber?: (number: string) => boolean;
}

export type DialError = "unknown_contact" | "do_not_call" | "no_phone" | "not_allowed" | "supabase_error" | "notes_check_failed" | "dial_failed";

/** the Gold note when the reps' notes say the customer asked not to be called (notes-dnc.ts) */
export const NOTES_DNC_NOTE = "לא חויג – בהערות כתוב שביקש לא להתקשר";

export type DialResult =
  | { ok: true; call_id: string; contact: ContactRecord; number: string; ended: Promise<void> }
  | { ok: false; error: DialError; message_he: string };

/** The ring timeout every outgoing call gets (settings.yaml dialing.ring_timeout_s). */
export const ringTimeoutMs = (settings: Settings) => Math.round(settings.dialing.ring_timeout_s * 1000);

export async function dialContact(deps: DialDeps, goldRecordId: string, opts: DialOptions): Promise<DialResult> {
  const { origin, number, allowNumber, ...callOpts } = opts;
  let contact: ContactRecord | null;
  try {
    contact = await deps.contacts.store.get(goldRecordId);
  } catch (err) {
    return { ok: false, error: "supabase_error", message_he: (err as Error).message };
  }
  if (!contact) return { ok: false, error: "unknown_contact", message_he: "אין איש קשר כזה" };
  if (contact.bot_state?.bot_status === "do_not_call") {
    return { ok: false, error: "do_not_call", message_he: "ביקש לא להתקשר אליו – לא מחייגים" };
  }
  // the reps wrote that the customer asked not to be called: never dialed, out of the queue (Guy, 9.12)
  const asked = deps.contacts.askedNotToCall;
  if (asked) {
    let no: boolean;
    try {
      no = await asked(contact.notes);
    } catch (err) {
      // not known: no call now (the dialer tries again in a minute) - never a call to someone who may have asked not to
      return { ok: false, error: "notes_check_failed", message_he: `בדיקת ההערות לפני החיוג נכשלה: ${(err as Error).message}` };
    }
    if (no) {
      const { store } = deps.contacts;
      if (store.markDoNotCall) {
        const id = contact.gold_record_id;
        await deps.contacts.run(`pre-dial:${id}`, "do_not_call", (s) => s.markDoNotCall!(id, NOTES_DNC_NOTE));
      }
      return { ok: false, error: "do_not_call", message_he: "בהערות כתוב שביקש לא להתקשר – לא חויג, עבר להסרה" };
    }
  }
  // the contact's phone in use (phone / phone2 / phone3 after a wrong number), as +972...
  const toDial = number ?? dialNumber(contact);
  if (!toDial) return { ok: false, error: "no_phone", message_he: "לאיש הקשר אין מספר טלפון תקין" };
  if (allowNumber && !allowNumber(toDial)) {
    return { ok: false, error: "not_allowed", message_he: "המספר לא ברשימת המספרים המותרים (DIALER_ONLY_NUMBERS)" };
  }
  const { line } = deps;
  const watch = watchEnded(line);
  // the voice the team picked in the dashboard (a test call can try another); Supabase down: the line's own
  const voice = callOpts.voice || ((await deps.contacts.store.botVoice?.().catch(() => null)) ?? undefined);
  // and the model picked for every call (סקירה → מודל הבוט), unless a test call tries another
  const model = callOpts.model || ((await deps.contacts.store.botModel?.().catch(() => null)) ?? undefined);
  const overlap = await overlapSettings(deps.contacts.store);
  let callId: string;
  try {
    ({ call_id: callId } = await line.dial(toDial, {
      ...callOpts,
      voice,
      model,
      ...(overlap && { overlap }),
      // the full name: the context finds the first name in it (Gold has the family name first at times, 27.12)
      name: callOpts.name ?? (contact.full_name?.trim() || undefined),
      day: callOpts.day ?? contact.bot_state?.interested_day_id ?? undefined,
      gender: contact.bot_state?.customer_gender ?? undefined,
      notes: notesForBot(contact.notes), // the reps' notes + the bot's summary and lines since (notes.ts)
      ...(contact.bot_state?.whatsapp_blocked && { whatsappBlocked: true }), // unsubscribed in Texter (Guy, 29.12)
      ringTimeoutMs: ringTimeoutMs(deps.settings),
    }));
  } catch (err) {
    line.off("ended", watch.onEnded);
    return { ok: false, error: "dial_failed", message_he: (err as Error).message };
  }
  const info: CallInfo = { number: toDial, direction: "out", ...(callOpts.scenario ? { scenario: callOpts.scenario } : {}) };
  const done = trackCall(deps, callId, { goldRecordId: contact.gold_record_id, origin, info }, watch);
  return { ok: true, call_id: callId, contact, number: toDial, ended: done };
}

/** What a test call without a contact keeps: its line, and Supabase (none: the call is only on this server's disk). */
export interface TestCallDeps extends Omit<DialDeps, "contacts"> {
  contacts?: ContactEvents;
}

/**
 * A test call to a number that is no contact (the dashboard's "בדיקות" with a typed number, a team member's
 * "שיחה אליי"): dialed as asked, and kept in calls like a contact's call - number, name, transcript, recording -
 * so it is in the dashboard's history after a deploy too. Nobody's record changes.
 */
export async function dialTestCall(
  deps: TestCallDeps,
  number: string,
  opts: CallOptions,
  who: { contact_name?: string | null } = {},
): Promise<{ call_id: string }> {
  const { line, contacts } = deps;
  const watch = contacts ? watchEnded(line) : null;
  // the voice picked in the dashboard (סקירה → קול הבוט), unless this call tries another: "שיחה אליי" used to ignore
  // it and every self-call had the server's voice, so the voices "sounded the same" (Guy, 25.11)
  const voice = opts.voice || ((await contacts?.store.botVoice?.().catch(() => null)) ?? undefined);
  const model = opts.model || ((await contacts?.store.botModel?.().catch(() => null)) ?? undefined);
  const overlap = contacts ? await overlapSettings(contacts.store) : null;
  let callId: string;
  try {
    ({ call_id: callId } = await line.dial(number, { ...opts, voice, model, ...(overlap && { overlap }) }));
  } catch (err) {
    if (watch) line.off("ended", watch.onEnded);
    throw err;
  }
  if (contacts && watch) {
    const info: CallInfo = {
      number: toE164(number) ?? number,
      direction: "out",
      contact_name: who.contact_name ?? opts.name ?? null,
      scenario: opts.scenario ?? null,
    };
    void trackCall({ ...deps, contacts }, callId, { info }, watch);
  }
  return { call_id: callId };
}

/** Someone called the line (it answers with the active test session): kept in calls like a test call. */
export function trackIncomingCall(deps: DialDeps, callId: string, number: string, scenario: string | null): Promise<void> {
  const info: CallInfo = { number: toE164(number) ?? (number || null), direction: "in", scenario };
  return trackCall(deps, callId, { info }, watchEnded(deps.line));
}

/**
 * A call's row follows the call: made now (before the bot can run a tool - the callee hasn't answered), closed when
 * the line says the call ended (answered or not), then its transcript, AI cost and recording. A contact's call also
 * updates the contact (bot_call_started / bot_call_ended); tool events in between go through the same queue.
 * Resolves when the call ended and its row was closed (the dialer's queue then sees the result).
 */
function trackCall(
  deps: DialDeps,
  callId: string,
  call: { goldRecordId?: string; origin?: CallOrigin; info: CallInfo },
  { ended, onEnded }: EndWatch,
): Promise<void> {
  const { line, contacts: events } = deps;
  const { dialing, business_hours } = deps.settings;
  const limits = { noAnswerStreakMax: dialing.no_answer_streak_max, maxTotalCalls: dialing.max_total_calls };
  const goldRecordId = call.goldRecordId;
  return new Promise((resolve) => {
    const finish = ({ at, usage, recording, talkSec }: Ended) => {
      line.off("ended", onEnded);
      line.off("ended", waitEnd);
      // the line has written the whole transcript by now (it says 'ended' last); none when nobody answered
      const lines = deps.transcriptsDir ? transcriptForDb(readTranscript(deps.transcriptsDir, callId)) : [];
      // the call's duration: from the answer to the hangup, as the recording; none answered: 0. It used to count from
      // the dial to the end of saving the recording - 36 s for a 21 s call (28.11)
      const durationSec = talkSec ?? 0;
      // answered = picked up (Guy, 27.12: 31 of 80 picked up and hung up in silence at the opening - they answered).
      // A voicemail picks up too: bot_call_ended leaves it unanswered (its outcome / reason is voicemail).
      const answered = durationSec > 0 || lines.some((l) => l.role === "user");
      // a contact's call: the next call for each streak this call can make; SQL picks by the contact's new streak.
      // A test call: how long it was, and whether someone answered (they said something)
      // the transcript first (each call's updates run in order): the bot's note at the end reads it - written before
      // it, 5 of the 7 who talked on 29.12 got "הרים ושתק"
      if (lines.length) void events.run(callId, "transcript", async (s) => s.saveTranscript?.(callId, lines));
      const closed = goldRecordId
        ? events.run(callId, "call ended", (s) =>
            s.callEnded(callId, durationSec, noAnswerRetryTimes(new Date(at), business_hours, dialing), limits, answered),
          )
        : events.run(callId, "call ended", async (s) =>
            s.saveCallInfo?.(callId, { duration_sec: Math.round(durationSec), answered }),
          );
      // a contact's call where the customer talked: the AI reads it - interest -> a rep, none -> closed. The database
      // applies it only if the call ended without a result (Guy, 27.12: leads who asked for something got lost)
      const judgeCall = events.judgeCall;
      if (goldRecordId && judgeCall && lines.some((l) => l.role === "user")) {
        void events.run(callId, "call verdict", async (s) => {
          const { verdict, note, callback_at } = await judgeCall(lines, new Date(at));
          await s.aiVerdict?.(callId, verdict, note, callback_at ?? null);
        });
      }
      // a voicemail (the bot ended it so, or the AI read it so - both run before these, in order): no summary and no
      // transcript made again - both made up a conversation (29.12: "מסרה תעודת זהות והועברה לנציג", "היי, מה נשמע?")
      const voicemail = async (s: ContactStore) => (await s.callOutcome?.(callId)) === "VOICEMAIL";
      // the call's short summary for the dashboard: what the customer was interested in, what was done (Eden, 30.11)
      const summarizeCall = events.summarizeCall;
      if (summarizeCall && lines.some((l) => l.role === "user")) {
        void events.run(callId, "call summary", async (s) => {
          if (await voicemail(s)) return;
          const text = await summarizeCall(lines);
          if (text) await s.saveCallSummary?.(callId, text);
        });
      }
      // what the call cost in Gemini tokens (the price table is in settings.yaml)
      if (usage) void events.run(callId, "ai usage", async (s) => s.saveUsage?.(callId, usage, aiCostUsd(usage, deps.settings)));
      // the customer's lines made again from the recording (better-transcript.ts): read before the upload deletes it.
      // The dashboard shows the live transcript meanwhile, and "improving" until the better one is in.
      const improve = events.improveTranscript;
      const audio = recording && improve && lines.some((l) => l.role === "user") ? readAudio(recording) : null;
      let improved: TranscriptLine[] | null = null;
      if (audio) void events.run(callId, "transcript status", async (s) => s.saveTranscriptStatus?.(callId, "improving"));
      // the recording outlives the server's disk in Supabase Storage (the dashboard plays it from there)
      if (recording) void events.run(callId, "recording", async (s) => s.saveRecording?.(callId, recording));
      if (audio && improve && recording) {
        const mimeType = recording.endsWith(".mp3") ? "audio/mpeg" : "audio/wav";
        void events.run(callId, "better transcript", async (s) => {
          if (await voicemail(s)) return void (await s.saveTranscriptStatus?.(callId, null));
          // failed or not sure: the live transcript stays, without "improving" - quietly: the dashboard's red box is
          // for updates that were lost, and nothing was (9.12: a timeout showed there as a Supabase error)
          const better = await improve(audio, mimeType, lines).catch((err: Error) => {
            console.warn(`better transcript ${callId}: kept the live one (${err.message})`); // the server log, not the dashboard
            return null;
          });
          if (better) await s.saveBetterTranscript?.(callId, better, lines);
          else await s.saveTranscriptStatus?.(callId, null);
          improved = better;
        });
        // the summary and the status from the better transcript (Guy, 31.12): during the call Gemini Live heard
        // "כן, בטח, תשלחי לי" as "אני לא יודע" - the call closed as not interested, the summary said she refused,
        // and the recording's transcript (right) changed neither. Only when the customer's words came out different.
        void events.run(callId, "status from the recording", async (s) => {
          const better = improved;
          if (!better || customerWords(better) === customerWords(lines)) return;
          if (summarizeCall) {
            const text = await summarizeCall(better);
            if (text) await s.saveCallSummary?.(callId, text);
          }
          // a "not interested" read again: interest -> a rep calls back (bot_ai_reverdict); anything else stays
          if (goldRecordId && judgeCall && (await s.callOutcome?.(callId)) === "NOT_INTERESTED") {
            const { verdict, note, callback_at } = await judgeCall(better, new Date(at));
            if (verdict === "interested") await s.aiReverdict?.(callId, note, callback_at ?? null);
          }
        });
      }
      // the bot's lines piled up: a summary line is ADDED to the notes (notes.ts), after the call's own updates
      const summarize = events.summarizeNotes;
      if (goldRecordId && summarize) {
        void closed.then(() => events.run(callId, "notes summary", async (s) => summarizeIfLong(s, goldRecordId, summarize)));
      }
      void closed.then(resolve);
    };
    const waitEnd = (e: CallEnded) => {
      if (e.call_id === callId) finish({ at: Date.now(), usage: e.usage, recording: e.recording, talkSec: e.talk_sec });
    };
    if (goldRecordId) {
      void events.run(callId, "call started", (s) => s.callStarted(callId, goldRecordId, call.origin));
      void events.run(callId, "call details", async (s) => s.saveCallInfo?.(callId, call.info));
    } else void events.run(callId, "call started", async (s) => s.testCallStarted?.(callId, call.info));
    const already = ended.get(callId);
    if (already) finish(already);
    else line.on("ended", waitEnd);
  });
}

/** What the customer said, in one string: did the better transcript change it? */
function customerWords(lines: TranscriptLine[]): string {
  return lines.filter((l) => l.role === "user").map((l) => l.text.trim()).join("\n");
}

/** The recording's bytes for the better transcript; null when the file can't be read (the live transcript stays). */
function readAudio(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}

/** The caller's words over the bot, from the admins' settings (13.12). Supabase down: the line's defaults. */
async function overlapSettings(store: ContactStore): Promise<{ judge: boolean; long_ms: number } | null> {
  const s = await store.adminSettings?.().catch(() => null);
  return s ? { judge: s.overlap_judge, long_ms: s.overlap_long_ms } : null;
}
