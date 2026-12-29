import type { Alerts } from "../alerts";
import { performance } from "node:perf_hooks";
import { buildToolInputSchemas, TOOL_NAMES, type ToolCallLogEntry, type ToolName } from "@mishlav/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { z } from "zod";
import { maskNumber } from "../../../phone/src/numbers.js";
import { type ContactEvents, toE164 } from "../contacts";
import type { JsonlFile } from "../jsonl";
import { redactDeep } from "../redact";
import type { SessionStore } from "../sessions";
import { SAY_LINK_UNSUBSCRIBED } from "../tools/closings";
import { CATALOG_SENT, REP_REQUESTED, isUnsubscribed, toolHandlers, type ToolContext, type ToolResponse } from "../tools/handlers";
import type { PhoneHolder } from "./phone";

export interface ToolRouteDeps extends Omit<ToolContext, "recipient" | "recipientName" | "sentDays" | "onLinkFailed" | "onDocFailed"> {
  toolLog: JsonlFile;
  sessions: SessionStore;
  /** Supabase contacts: every tool of a contact's call updates that contact (by call_id) */
  contacts?: ContactEvents;
  /** a WhatsApp that didn't go out: an alert (the dashboard's red bar and the admins' WhatsApp) */
  alerts?: Alerts;
  /** the phone line: who a scenario call is on (send_purchase_link's recipient) */
  phone?: PhoneHolder;
  /** the automatic-dialing test's call: callbacks and rep times at any hour (the test runs in the evening too) */
  anyHourCall?: (callId: string | null) => boolean;
  /** after each tool call (the dashboard's live log) */
  onToolCall?: (callId: string | null, tool: ToolName, ok: boolean, error?: string) => void;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim().slice(0, 200) : null);

function callMeta(req: FastifyRequest) {
  const q = (req.query ?? {}) as Record<string, unknown>;
  return {
    call_id: str(req.headers["x-call-id"]) ?? str(q.call_id),
    provider: str(req.headers["x-provider"]) ?? str(q.provider),
  };
}

export async function registerToolRoutes(app: FastifyInstance, deps: ToolRouteDeps): Promise<void> {
  const schemas = buildToolInputSchemas({ captureDictatedDetails: deps.settings.testing.capture_dictated_details });

  // the links sent on each call (no second WhatsApp for the same day on the same call); the last 500 calls
  const sentByCall = new Map<string, Set<string>>();
  const sentDaysFor = (callId: string | null) => {
    if (!callId) return undefined;
    let set = sentByCall.get(callId);
    if (!set) {
      set = new Set();
      sentByCall.set(callId, set);
      if (sentByCall.size > 500) sentByCall.delete(sentByCall.keys().next().value!);
    }
    return set;
  };
  // the WhatsApp failed: a rep task with a note, so a person sends the link (the bot says it from the tool's answer)
  const linkFailed = (callId: string | null) => (error: string, daysHe: string) => {
    deps.alerts?.raise("whatsapp", `קישור בוואטסאפ ללקוח לא נשלח (${error}) – נפתחה משימה לנציג לשלוח אותו`);
    if (!callId || !deps.contacts) return;
    // a plain Hebrew note for the rep: the days, and why (Texter's English error stays in the alert)
    const why = isUnsubscribed(error) ? "הלקוח הסיר את עצמו בעבר מהודעות הוואטסאפ" : "תקלה בשליחה בוואטסאפ";
    const note = `לשלוח ללקוח קישור לרכישה: ${daysHe}. לא נשלח בוואטסאפ – ${why}`;
    void deps.contacts.run(callId, "link failed", (s) =>
      s.toolEvent(callId, "request_human", { reason: "other", note }, { ok: true, status: "handed_to_rep", day_he: daysHe }),
    );
  };

  // the study-day list sent in the background failed: the bot hears it on the line and says so (an alert too)
  const docFailed = (callId: string | null) => (error: string) => {
    deps.alerts?.raise("whatsapp", `רשימת ימי העיון בוואטסאפ לא נשלחה ללקוח (${error})`);
    if (callId) deps.phone?.line?.notify(callId, CATALOG_FAILED_CUE);
  };

  // the test's calls: every hour of every day is "business hours" (only for the callback / rep time)
  const bh = deps.settings.business_hours;
  const anyHour = {
    ...deps.settings,
    business_hours: { ...bh, days: ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as typeof bh.days, open: "00:00", close: "23:59", holidays: [], half_days: [] },
  };

  for (const tool of TOOL_NAMES) {
    app.post(`/tools/${tool}`, async (req) => {
      const started = performance.now();
      const { body: sent, exactWords } = exactWordsOf(req.body ?? {});
      const body = oneTime(tool, sent);
      const parsed = (schemas[tool] as z.ZodType).safeParse(body);

      let response: ToolResponse;
      let recipient: string | null = null;
      let recipientName: string | null = null;
      if (!parsed.success) {
        response = {
          ok: false,
          error: "invalid_params",
          message_he: "הפרמטרים לא תקינים. בדקי את שמות השדות והערכים המותרים.",
          issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        };
      } else {
        try {
          // the WhatsApp recipient comes from the call, never from the bot (the schema has no phone)
          if (WHATSAPP_TOOLS.has(tool)) {
            const callId = callMeta(req).call_id;
            recipient = await recipientFor(deps, callId, req);
            recipientName = callId ? (deps.phone?.line?.nameFor?.(callId) ?? null) : null; // the WhatsApp greeting (a line without it: none)
          }
          const handler = toolHandlers[tool] as (i: unknown, c: ToolContext) => ToolResponse | Promise<ToolResponse>;
          const callId = callMeta(req).call_id;
          response = await handler(parsed.data, {
            ...deps,
            ...(deps.anyHourCall?.(callId) ? { settings: anyHour } : {}),
            recipient,
            recipientName,
            sentDays: sentDaysFor(callId),
            onLinkFailed: linkFailed(callId),
            onDocFailed: docFailed(callId),
            exactWords,
          });
        } catch (err) {
          req.log.error({ err, tool }, "tool handler failed");
          response = { ok: false, error: "internal_error", message_he: "תקלה זמנית. להציע שנציג יחזור." };
        }
      }

      const params = logToolCall(deps, req, tool, body, response, performance.now() - started, recipient);
      const callId = callMeta(req).call_id;
      deps.onToolCall?.(callId, tool, response.ok, response.ok ? undefined : String(response.error));
      // after the answer is ready, not before: the bot never waits for Supabase. A link already sent on this call isn't
      // written again
      const again = response.ok && response.status === "already_sent";
      const event = callId && deps.contacts && !again ? contactEvent(tool, params, response, sentByCall.get(callId)) : null;
      if (event) void deps.contacts!.run(callId!, tool, (s) => s.toolEvent(callId!, event.tool, event.params, response));
      // a rep was asked for: a list sent after it in this call says only that it was sent (handlers.ts send_catalog)
      if (callId && tool === "request_human" && response.ok && response.status === "handed_to_rep") sentDaysFor(callId)?.add(REP_REQUESTED);
      // Texter refused it (the customer unsubscribed): remembered, the next call doesn't offer WhatsApp (Guy, 29.12)
      if (callId && deps.contacts && (response.error === "unsubscribed" || response.say_he === SAY_LINK_UNSUBSCRIBED)) {
        void deps.contacts.run(callId, "whatsapp blocked", async (s) => s.whatsAppBlocked?.(callId));
      }
      return response;
    });
  }
}

/**
 * What the customer said before a callback time, as ElevenLabs transcribed it on the line (call-agent.js): added by
 * the line, never by the bot, so it is taken out before the tool's own fields are checked.
 */
export function exactWordsOf(body: unknown): { body: unknown; exactWords: string | null } {
  if (!body || typeof body !== "object" || !("exact_words" in body)) return { body, exactWords: null };
  const { exact_words, ...rest } = body as Record<string, unknown>;
  return { body: rest, exactWords: typeof exact_words === "string" && exact_words.trim() ? exact_words.trim().slice(0, 300) : null };
}

/**
 * One callback time. "asap" with an hour as well (16.12 08:32: "מחר, מבחינת שעה אני לא יודע, שפשוט יתקשר" came as
 * asap + 08:30 it made up, was refused twice as invalid_params and no rep was noted): no specific hour was said, so
 * asap - a rep calls back soon (Guy). An hour and "in N minutes": the hour.
 */
export function oneTime(tool: string, body: unknown): unknown {
  if ((tool !== "request_human" && tool !== "schedule_callback") || !body || typeof body !== "object") return body;
  const { requested_time, in_minutes, ...rest } = body as Record<string, unknown>;
  if (rest.asap === true) return rest;
  if (requested_time !== undefined) return { ...rest, requested_time };
  return body;
}

/** Told to the bot when the list it said was sent didn't go (sendDocLater). */
export const CATALOG_FAILED_CUE =
  "(הודעת מערכת: רשימת ימי העיון בוואטסאפ לא נשלחה בגלל תקלה. לומר ללקוח במשפט אחד שההודעה לא הגיעה, ולהמשיך: לשאול מה נוח לו יותר – זום או יום במלון – ולהציע את המועד הקרוב.)";

/** The tools that send a WhatsApp: the recipient and the greeting's name come from the call, never from the bot. */
const WHATSAPP_TOOLS = new Set<ToolName>(["send_purchase_link", "send_catalog", "send_company_form"]);

/**
 * What a tool writes on the contact (SQL bot_tool_event). The company form is a rep task like request_human with
 * company_purchase (status "דרך החברה"), its note saying whether the form went out. The study-day list changes no
 * status; a callback booked after it says the list was sent, so the next call starts from there.
 */
export function contactEvent(
  tool: ToolName,
  params: unknown,
  response: ToolResponse,
  sentOnCall: Set<string> | undefined,
): { tool: ToolName; params: unknown } | null {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const botNote = typeof p.note === "string" && p.note.trim() ? p.note.trim() : null;
  if (tool === "send_catalog") return null;
  if (tool === "send_company_form") {
    const form = response.form_sent ? "נשלח טופס רישום לחברות בוואטסאפ" : "לשלוח ללקוח טופס רישום לחברות (לא נשלח בוואטסאפ)";
    return { tool: "request_human", params: { reason: "company_purchase", day_id: p.day_id, note: [form, botNote].filter(Boolean).join(" · ") } };
  }
  if (tool === "schedule_callback" && sentOnCall?.has(CATALOG_SENT)) {
    return { tool, params: { ...p, note: ["נשלחה רשימת ימי העיון בוואטסאפ", botNote].filter(Boolean).join(" · ") } };
  }
  return { tool, params };
}

/**
 * Who is on the call: a contact's call -> its phone in Supabase (bot_call_number, the phone in use); otherwise
 * (a scenario call, or Supabase down) -> the number the line dialed for this call. null: neither knows it.
 */
async function recipientFor(deps: ToolRouteDeps, callId: string | null, req: FastifyRequest): Promise<string | null> {
  if (!callId) return null;
  if (deps.contacts) {
    try {
      const n = toE164(await deps.contacts.store.callNumber(callId));
      if (n) return n;
    } catch (err) {
      req.log.warn({ err, call_id: callId }, "could not read the call's phone from Supabase; trying the line");
    }
  }
  return deps.phone?.line?.numberFor(callId) ?? null;
}

function logToolCall(
  deps: ToolRouteDeps,
  req: FastifyRequest,
  tool: ToolName,
  rawParams: unknown,
  response: ToolResponse,
  durationMs: number,
  recipient: string | null,
): unknown {
  const meta = callMeta(req);
  const session = deps.sessions.current();
  const { value: params, count } = redactDeep(rawParams);
  const entry: ToolCallLogEntry = {
    type: "tool_call",
    ts: deps.now().toISOString(),
    session_id: session?.session_id ?? null,
    scenario: session?.scenario ?? null,
    provider: meta.provider ?? session?.provider ?? null,
    call_id: meta.call_id,
    tool,
    params,
    redactions: count,
    ok: response.ok,
    ...(response.ok ? {} : { error: response.error }),
    response,
    ...(recipient && { recipient: maskNumber(recipient) }),
    duration_ms: Math.round(durationMs * 100) / 100,
  };
  deps.toolLog.append(entry);
  req.log.info({ tool, ok: response.ok, session: entry.session_id, call_id: entry.call_id }, "tool call");
  return params; // card numbers already masked
}
