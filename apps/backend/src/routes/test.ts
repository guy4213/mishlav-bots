import { MetricsInput, SessionStartInput, ToolCallLogEntry, type MetricsLogEntry, type Settings } from "@mishlav/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { loadScenarios } from "../../../../scripts/lib/scenarios";
import { aiCostUsd } from "../ai-cost";
import { buildCallVariables } from "../context";
import { addressRulesHe, GENDERS, type Gender, type GenderClassifier } from "../gender";
import type { JsonlFile } from "../jsonl";
import type { KnowledgeBase } from "../knowledge";
import type { SessionStore } from "../sessions";
import { docTemplateValues } from "../whatsapp";

export interface TestRouteDeps {
  /** pricing: a call's Gemini tokens -> cost_usd in the metrics log */
  settings?: Settings;
  sessions: SessionStore;
  toolLog: JsonlFile;
  metricsLog: JsonlFile;
  now: () => Date;
  knowledge: KnowledgeBase;
  /** tests/scenarios — read per request so edits to a scenario apply without a restart. */
  scenariosDir: string;
  /** BOT_NAME (default נועה). */
  botName?: string;
  /** The customer's gender from the first name, before the call (none: "unknown" -> neutral wording). */
  classifyGender?: GenderClassifier;
  /** config/address: the prompt's address rules, one file per gender (none: no rules in the prompt) */
  addressDir?: string;
}

const GENDER_WAIT_MS = 6000;

/** `p`, or `fallback` once `ms` pass first. */
export function withinMs<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const badRequest = (error: z.ZodError) => ({ ok: false, error: "invalid_params", details: z.prettifyError(error) });

/** The tool calls in the tool log that `keep` accepts, as the dashboard shows them (oldest first). */
export function toolCallsWhere(toolLog: JsonlFile, keep: (e: ToolCallLogEntry) => boolean) {
  return toolLog
    .readAll()
    .map((l) => ToolCallLogEntry.safeParse(l))
    .filter((r) => r.success)
    .map((r) => r.data)
    .filter(keep)
    .map(({ ts, tool, params, ok, error, response, call_id, provider }) => ({ ts, tool, params, ok, error, response, call_id, provider }));
}

/** Test-session plumbing used during Part 3 calls. */
export async function registerTestRoutes(app: FastifyInstance, deps: TestRouteDeps): Promise<void> {
  app.post("/test/session", async (req, reply) => {
    const parsed = SessionStartInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(badRequest(parsed.error));
    return { ok: true, session: deps.sessions.start(parsed.data) };
  });

  app.post("/test/session/end", async () => ({ ok: true, ended: deps.sessions.end() }));

  app.get("/test/session", async () => ({ ok: true, session: deps.sessions.current() }));

  app.post("/test/metrics", async (req, reply) => {
    const parsed = MetricsInput.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send(badRequest(parsed.error));
    const { ai_usage, ...metrics } = parsed.data;
    // the phone line reports Gemini tokens; the cost is ours to compute (the price table is in settings.yaml)
    const cost = metrics.cost_usd ?? (ai_usage && deps.settings ? aiCostUsd(ai_usage, deps.settings) : null);
    const entry: MetricsLogEntry = {
      type: "metrics",
      ts: deps.now().toISOString(),
      ...metrics,
      ...(cost !== null && cost !== undefined && { cost_usd: cost }),
      ...(ai_usage && { ai_usage }),
      session_id: parsed.data.session_id ?? deps.sessions.current()?.session_id ?? null,
    };
    deps.metricsLog.append(entry);
    return { ok: true, session_id: entry.session_id };
  });

  app.get("/test/calls", async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const sessionId = q.session_id ?? deps.sessions.current()?.session_id ?? null;
    const byCall = q.call_id; // one phone call from the dashboard, with or without a test session
    const calls = toolCallsWhere(deps.toolLog, (e) => (byCall ? e.call_id === byCall : e.session_id === sessionId));
    return { ok: true, session_id: sessionId, count: calls.length, calls };
  });

  /**
   * Prompt variables for one call — the same for every provider (C worker, A dynamic variables, B).
   * ?scenario=S1 uses that scenario's `context:` block; without it, the active session's scenario.
   * ?first_name= / ?day_id= override.
   */
  app.get("/test/context", async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const scenarioId = q.scenario ?? deps.sessions.current()?.scenario;
    let ctx: Record<string, unknown> = {};
    if (scenarioId) {
      const sc = loadScenarios(deps.scenariosDir).find((s) => s.id === scenarioId);
      if (!sc) return reply.code(404).send({ ok: false, error: "unknown_scenario", scenario: scenarioId });
      ctx = (sc.context ?? {}) as Record<string, unknown>;
    }
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    // the name as Gold has it (dial.ts sends the full name: the family name is first at times - "אביטבול אלישע")
    const written = str(q.first_name) ?? str(ctx.first_name);
    // ?gender= / the scenario's gender win; otherwise the classifier decides from the name
    const given = [q.gender, ctx.gender].find((g): g is Gender => GENDERS.includes(g as Gender));
    // at most GENDER_WAIT_MS: the line gives up on this request after 8 s, and a slow Gemini (two tries of 4 s) once
    // stopped a call before it dialed (8.12, 19:24). Too slow -> "unknown": gender-neutral wording, but the call goes
    // (the answer that comes later is still kept for the name's next call)
    // a name of several words is asked even when the gender is known: Gemini also says which word is the first name
    const asked = written && deps.classifyGender && (!given || /\s/.test(written)) ? await withinMs(deps.classifyGender(written), GENDER_WAIT_MS, "unknown" as const) : "unknown";
    const gender = given ?? asked;
    // the name field held no name ("אין שם"): as an empty one - the bot greets without a name (Guy, 29.12)
    const name = written && !deps.classifyGender?.notName?.(written) ? written : undefined;
    // the first name Gemini found, else the first word (as before)
    const firstName = name ? (deps.classifyGender?.first?.(name) ?? name.split(/\s+/)[0]) : undefined;
    const variables = buildCallVariables(
      deps.knowledge,
      {
        first_name: firstName,
        interested_day_id: str(q.day_id) ?? str(ctx.interested_day_id),
        bot_name: deps.botName,
        gender,
        notes: str(q.notes) ?? str(ctx.notes), // a follow-up call: the contact's notes (dial.ts)
        // how the name is said (its vowels), from the same answer as the gender (none when it wasn't asked)
        spoken_name: name ? deps.classifyGender?.spoken?.(name) : undefined,
        // the list on WhatsApp is offered only once its Texter template and link are set (settings whatsapp.catalog)
        catalog_ready: deps.settings ? docTemplateValues(deps.settings.whatsapp.catalog, null) !== null : undefined,
        // Texter refused a WhatsApp to this customer before (dial.ts): no list offered
        whatsapp_blocked: q.whatsapp === "blocked" || undefined,
        address_rules: addressRulesHe(deps.addressDir, gender),
        business_hours: deps.settings?.business_hours,
      },
      deps.now(),
    );
    return { ok: true, scenario: scenarioId ?? null, variables };
  });
}
