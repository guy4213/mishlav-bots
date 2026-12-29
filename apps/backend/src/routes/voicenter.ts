/**
 * Voicenter's External Layer (Guy, 28.12): customers the bot called see the office number (03-5262135) and call it
 * back - the rep got many calls from people who never wanted anything. Voicenter's call router asks this route,
 * for every call coming in on the office line, where to send it:
 *
 *   POST /api/voicenter/layer?key=<VOICENTER_LAYER_KEY>
 *   {"METHOD":"IVR_LAYER_INPUT","DATA":{"DID":"035262135","CALLER_ID":"0501234567","IVR_UNIQUE_ID":"...", ...}}
 *   -> {"STATUS":0,"ACTION":"GO_TO_LAYER","LAYER":<n>}
 *
 * A number the dialer called -> settings voicenter_layer.ivr_layer (a recording and "press 1" for the rep, built in
 * Voicenter's router); anyone else -> rep_layer. Any failure (the database slow or down, a bad request) -> rep_layer:
 * the office line must never get stuck because of this server. Both layers unset: STATUS 1 (Voicenter's fallback).
 * Guarded by the key in the URL Voicenter is given (VOICENTER_LAYER_KEY, else server_secrets in the database), and
 * by allowed_ips when set.
 */
import type { Settings } from "@mishlav/shared";
import type { FastifyInstance } from "fastify";
import { secretMatches } from "../auth";
import { type CallerLookup, toE164 } from "../contacts";

export const VOICENTER_LAYER_PATH = "/api/voicenter/layer";

export interface VoicenterRouteDeps {
  lookup?: CallerLookup;
  settings: Settings;
  /** VOICENTER_LAYER_KEY (none: the route refuses everything) */
  apiKey?: string;
  /** The key from the database (server_secrets), when the environment has none - set there without a visit to the
   * server (Guy, 29.12). Read once a minute at most. */
  loadKey?: () => Promise<string | null>;
  log?: (text: string) => void;
}

const masked = (n: string) => (n.length > 4 ? `${"*".repeat(n.length - 4)}${n.slice(-4)}` : "****");

export async function registerVoicenterRoutes(app: FastifyInstance, deps: VoicenterRouteDeps): Promise<void> {
  let cached: { key: string | undefined; at: number } | null = null;
  const currentKey = async () => {
    if (deps.apiKey || !deps.loadKey) return deps.apiKey;
    if (cached && Date.now() - cached.at < 60_000) return cached.key;
    const key = (await deps.loadKey().catch(() => null))?.trim() || undefined;
    cached = { key, at: Date.now() };
    return key;
  };
  app.post(VOICENTER_LAYER_PATH, async (req, reply) => {
    const cfg = deps.settings.voicenter_layer;
    const key = ((req.query ?? {}) as Record<string, string | undefined>).key;
    const expected = await currentKey();
    if (!expected || !secretMatches(key, expected)) {
      req.log.warn({ ip: req.ip }, "voicenter layer: bad key");
      return reply.code(401).send({ STATUS: 1, error: "unauthorized" });
    }
    if (cfg.allowed_ips.length && !cfg.allowed_ips.includes(req.ip)) {
      req.log.warn({ ip: req.ip }, "voicenter layer: address not allowed");
      return reply.code(403).send({ STATUS: 1, error: "forbidden" });
    }
    if (!cfg.ivr_layer || !cfg.rep_layer) return { STATUS: 1, error: "not_configured" };

    const go = (layer: number) => ({ STATUS: 0, ACTION: "GO_TO_LAYER", LAYER: layer });
    const raw = (req.body as { DATA?: { CALLER_ID?: unknown } } | null)?.DATA?.CALLER_ID;
    const caller = toE164(typeof raw === "string" || typeof raw === "number" ? String(raw) : null);
    if (!caller) return go(cfg.rep_layer); // hidden / foreign number: the normal route

    let called = false;
    try {
      called = await deps.lookup!.botCalled(caller, cfg.timeout_ms);
    } catch (err) {
      req.log.error({ err }, "voicenter layer: lookup failed - the rep's layer");
      deps.log?.(`☎️ Voicenter: הבדיקה נכשלה (${masked(caller)}) – הועבר לנציגה`);
      return go(cfg.rep_layer);
    }
    const layer = called ? cfg.ivr_layer : cfg.rep_layer;
    deps.log?.(`☎️ Voicenter: ${masked(caller)} ${called ? "– הבוט התקשר אליו, לשכבת \"הקש 1\"" : "– לנציגה"} (שכבה ${layer})`);
    return go(layer);
  });
}
