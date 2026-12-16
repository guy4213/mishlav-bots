/**
 * The Zadarma phone line inside the tools server: the dashboard dials any number with a scenario and
 * follows the call live. The line itself is started by main.ts after the server listens (it checks the
 * server first); until then, or without ZADARMA_SIP_* in the env, `holder.line` is null.
 *
 * Mishlav's users (access.ts) don't get /test/phone/call: their test call is /api/me/test-call, to the phone they
 * logged in with and nowhere else, as the customer of the study day they pick, under their own first name.
 *   GET  /api/me/test-call   -> { phone, line: {available, reason, busy}, days: [{id, label}] }
 *   POST /api/me/test-call   {day_id?} -> { call_id }
 *   POST /api/me/hangup      -> only a call they placed
 */
import type { Alerts } from "../alerts";
import type { Settings } from "@mishlav/shared";
import { PHONE_VOICES, VOICE_HE } from "../../../phone/src/voices.js";
import { LIVE4_MODEL, LIVE4_VOICE_HE, LIVE4_VOICES } from "../../../phone/src/voices-4.js";
import { MODEL_HE, PHONE_MODELS } from "../../../phone/src/models.js";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PhoneLine } from "../../../phone/src/line.js";
import { isAdmin } from "../access";
import { todayIso } from "../context";
import { type ContactEvents, firstName } from "../contacts";
import { type DialError, dialContact, dialTestCall, ringTimeoutMs, trackIncomingCall } from "../dial";
import { datesHe, FORMAT_HE, type KnowledgeBase } from "../knowledge";

export interface PhoneHolder {
  line: PhoneLine | null;
  /** Why there is no line (missing settings, registration failed). */
  reason: string | null;
  /** main.ts calls it with the line it made (before it registers): incoming calls are followed from then on */
  onLine?: (line: PhoneLine) => void;
}

const DialRequest = z
  .strictObject({
    number: z.string().trim().min(6).max(30).optional(),
    /** a contact in Supabase (its gold_record_id): its phone, name, day and gender; the call updates that contact */
    contact_id: z.string().trim().min(1).max(64).optional(),
    scenario: z.string().trim().max(20).optional(),
    name: z.string().trim().max(40).optional(),
    day: z.string().trim().max(100).optional(),
    /** a Gemini voice for this test call (the line checks it is one of PHONE_VOICES) */
    voice: z.string().trim().max(30).optional(),
    /** a Gemini Live model for this test call (one of PHONE_MODELS) */
    model: z.enum(PHONE_MODELS as [string, ...string[]]).optional(),
  })
  .refine((v) => v.number || v.contact_id, { message: "number or contact_id" });

export interface PhoneRouteDeps {
  /** Supabase contacts (none: dial numbers only) */
  contacts?: ContactEvents;
  settings: Settings;
  /** logs/transcripts: a contact call's transcript is stored in Supabase at its end */
  transcriptsDir?: string;
  /** the study days a test call can be about (Mishlav's own test call) */
  knowledge?: () => KnowledgeBase;
  now?: () => Date;
  /** the line's alerts (a service fell back to length): the dashboard's red bar and the admins' WhatsApp */
  alerts?: Alerts;
}

// "שיחה אליי": the day the caller is interested in, and a voice to try on this call (any of the bot's voices)
const SelfDial = z.strictObject({
  day_id: z.string().trim().max(100).optional(),
  // 4 Live's extra voices (voices-4.js) only on a 4 Live call: checked in the route, with the model in use
  voice: z.enum([...PHONE_VOICES, ...LIVE4_VOICES] as [string, ...string[]]).optional(),
  model: z.enum(PHONE_MODELS as [string, ...string[]]).optional(),
});

export async function registerPhoneRoutes(app: FastifyInstance, holder: PhoneHolder, deps: PhoneRouteDeps): Promise<void> {
  // a test call without a contact (a typed number, "שיחה אליי") is kept in calls too: number, name, recording
  const testDeps = (line: PhoneLine) => ({ line, contacts: deps.contacts, settings: deps.settings, transcriptsDir: deps.transcriptsDir });
  // someone called the line (it answers with the active test session): kept in calls the same way
  const followIncoming = (line: PhoneLine) => {
    if (deps.alerts) line.on?.("alert", (a: { key: string; text: string }) => deps.alerts!.raise(a.key, a.text));
    if (!deps.contacts) return;
    const contacts = deps.contacts;
    line.on("call", (s: ReturnType<PhoneLine["status"]>) => {
      const c = s.call;
      // status() masks the number; the line gives the running call's own
      if (c?.direction === "in") void trackIncomingCall({ ...testDeps(line), contacts }, c.id, line.numberFor(c.id) ?? "", c.scenario);
    });
  };
  holder.onLine = followIncoming;
  if (holder.line) followIncoming(holder.line);

  // the contacts to dial from the dashboard
  app.get("/test/contacts", async (_req, reply) => {
    if (!deps.contacts) return { ok: true, available: false, contacts: [] };
    try {
      return { ok: true, available: true, contacts: await deps.contacts.store.list() };
    } catch (err) {
      return reply.code(502).send({ ok: false, error: "supabase_error", message_he: (err as Error).message });
    }
  });

  // status + the call log since `since` (a seq number), for the dashboard's live view
  app.get("/test/phone", async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const line = holder.line;
    if (!line) return { ok: true, available: false, reason: holder.reason, status: null, log: [] };
    const since = Number(q.since ?? 0) || 0;
    // the line's log is ours (numbers, SIP details); Mishlav's users get its state only
    const log = isAdmin(req.principal) ? line.recent.filter((l) => l.seq > since) : [];
    return { ok: true, available: true, reason: null, status: line.status(), log };
  });

  // ---- a test call to the logged-in user's own phone (Mishlav's people; admins can use it too)
  // the system key (from `npm run lab`) says "admin" but not who: there is no phone to call
  const NOT_A_USER_HE = "שיחה אליי צריכה כניסה עם מספר טלפון וסיסמה (נכנסת עם המפתח של המערכת): צא והיכנס עם הטלפון והסיסמה שלך.";
  const mine = new Map<string, string>(); // call_id -> the user who placed it (for their hangup)
  const now = deps.now ?? (() => new Date());
  const upcomingDays = () => {
    const kb = deps.knowledge?.();
    if (!kb) return [];
    const today = todayIso(now());
    return [...kb.days.values()]
      .filter((d) => (d.end_date ?? d.date) >= today)
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((d) => ({ id: d.id, label: `${d.title} · ${FORMAT_HE[d.format]} · ${datesHe(d)}` }));
  };
  app.get("/api/me/test-call", async (req, reply) => {
    const user = req.principal?.user;
    if (!user) return reply.code(409).send({ ok: false, error: "not_a_user", message_he: NOT_A_USER_HE });
    const line = holder.line;
    return {
      ok: true,
      phone: user.phone.replace(/^\+972/, "0"),
      line: { available: !!line, reason: line ? null : holder.reason, busy: !!line?.status().busy },
      days: upcomingDays(),
      // the bot's voices to try; voice = the one every call uses now (picked in סקירה, else the server's)
      voices: PHONE_VOICES.map((id) => ({ id, he: VOICE_HE[id] })),
      voice: (await deps.contacts?.store.botVoice?.().catch(() => null)) ?? holder.line?.status().voice ?? null,
      // the models to try (Guy, 1.12); model = the one every call uses now
      models: PHONE_MODELS.map((id) => ({ id, he: MODEL_HE[id] })),
      model: (await deps.contacts?.store.botModel?.().catch(() => null)) ?? holder.line?.status().model ?? null,
      // 4 Live's extra voices, shown when 4 Live is picked for the call
      live4_model: LIVE4_MODEL,
      live4_voices: LIVE4_VOICES.map((id) => ({ id, he: LIVE4_VOICE_HE[id] })),
    };
  });
  app.post("/api/me/test-call", async (req, reply) => {
    const user = req.principal?.user;
    if (!user) return reply.code(409).send({ ok: false, error: "not_a_user", message_he: NOT_A_USER_HE });
    const parsed = SelfDial.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    const day = parsed.data.day_id;
    if (day && !upcomingDays().some((d) => d.id === day)) {
      return reply.code(400).send({ ok: false, error: "unknown_day_id", message_he: "אין יום עיון כזה" });
    }
    if (parsed.data.voice && LIVE4_VOICES.includes(parsed.data.voice)) {
      const model = parsed.data.model ?? (await deps.contacts?.store.botModel?.().catch(() => null)) ?? holder.line?.status().model;
      if (model !== LIVE4_MODEL) return reply.code(400).send({ ok: false, error: "voice_needs_live4", message_he: "הקול הזה זמין רק עם המודל 4 Live" });
    }
    if (!holder.line) {
      return reply.code(409).send({ ok: false, error: "no_phone_line", message_he: `קו הטלפון לא פעיל: ${holder.reason ?? "לא ידוע"}` });
    }
    try {
      const r = await dialTestCall(
        testDeps(holder.line),
        user.phone,
        {
          name: firstName(user.name) ?? undefined,
          ...(day ? { day } : {}),
          ...(parsed.data.voice ? { voice: parsed.data.voice } : {}),
          ...(parsed.data.model ? { model: parsed.data.model } : {}),
          ringTimeoutMs: ringTimeoutMs(deps.settings),
        },
        { contact_name: user.name },
      );
      mine.set(r.call_id, user.id);
      if (mine.size > 200) mine.delete(mine.keys().next().value!);
      return { ok: true, call_id: r.call_id };
    } catch (err) {
      return reply.code(409).send({ ok: false, error: "dial_failed", message_he: (err as Error).message });
    }
  });
  app.post("/api/me/hangup", async (req) => {
    const current = holder.line?.status().call?.id;
    const own = current && (isAdmin(req.principal) || mine.get(current) === req.principal?.user?.id);
    return { ok: true, hung_up: own ? ((await holder.line?.hangup()) ?? false) : false };
  });

  app.post("/test/phone/call", async (req, reply) => {
    const parsed = DialRequest.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params", details: z.prettifyError(parsed.error) });
    if (!holder.line) {
      return reply.code(409).send({ ok: false, error: "no_phone_line", message_he: `קו הטלפון לא פעיל: ${holder.reason ?? "לא ידוע"}` });
    }
    const { number, contact_id, ...opts } = parsed.data;
    const line = holder.line;
    if (contact_id) {
      if (!deps.contacts) return reply.code(409).send({ ok: false, error: "no_contacts", message_he: "Supabase לא מחובר (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)" });
      const r = await dialContact({ contacts: deps.contacts, settings: deps.settings, line, transcriptsDir: deps.transcriptsDir }, contact_id, { ...opts, number, origin: "manual" });
      if (!r.ok) return reply.code(DIAL_ERROR_CODE[r.error]).send(r);
      return { ok: true, call_id: r.call_id, contact_id: r.contact.gold_record_id };
    }
    try {
      return { ok: true, ...(await dialTestCall(testDeps(line), number!, { ...opts, ringTimeoutMs: ringTimeoutMs(deps.settings) })) };
    } catch (err) {
      return reply.code(409).send({ ok: false, error: "dial_failed", message_he: (err as Error).message });
    }
  });

  app.post("/test/phone/hangup", async () => ({ ok: true, hung_up: (await holder.line?.hangup()) ?? false }));
}

const DIAL_ERROR_CODE: Record<DialError, number> = {
  unknown_contact: 404,
  supabase_error: 502,
  notes_check_failed: 502,
  do_not_call: 409,
  no_phone: 409,
  not_allowed: 409,
  dial_failed: 409,
};
