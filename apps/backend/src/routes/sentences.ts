/**
 * The bot's fixed sentences screen (admins only - not in access.ts' list for Mishlav's users):
 *   GET  /api/admin/sentences            the sentences now (and the originals), the versions, the check in progress
 *   POST /api/admin/sentences/check      { changes: { id: what they want it to say } } -> the AI words each one, the
 *                                         code checks it, then every scenario runs with them (in the background)
 *   POST /api/admin/sentences/activate   the checked sentences become a new version - the bot says them from its next call
 *   POST /api/admin/sentences/restore    { version } -> a new version with that version's sentences
 * One check at a time; it lives on this server (a restart drops it - check again).
 */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { SentenceStore, SentenceVersion } from "../contacts";
import { checkScenarios, type ScenarioResult, type ScenarioRunner } from "../sentence-test";
import type { SentenceWriter } from "../sentence-writer";
import {
  activeSentences,
  checkSentence,
  keepPlaceholders,
  originalText,
  SENTENCES,
  sentenceDef,
  type SentenceOverrides,
  type SentenceText,
} from "../sentences";

export interface SentenceRouteDeps {
  store?: SentenceStore;
  writer?: SentenceWriter;
  runner?: ScenarioRunner;
  addressDir: string;
  now: () => Date;
  log: (text: string) => void;
}

interface Check {
  id: number;
  state: "wording" | "invalid" | "testing" | "passed" | "failed" | "error";
  started_at: string;
  by: string;
  /** the version it was checked against: activating after another one was made needs a new check */
  base: number;
  wishes: Record<string, string>;
  worded: SentenceOverrides;
  /** the code's checks, by sentence (Hebrew) */
  errors: Record<string, string[]>;
  done: number;
  total: number;
  results: ScenarioResult[];
  error?: string;
}

const Changes = z.strictObject({ changes: z.record(z.string(), z.string().trim().max(1000)) });
const Restore = z.strictObject({ version: z.number().int().positive() });

/** Loads the latest version into the bot (at start, every minute, after a change). */
export async function refreshSentences(store: SentenceStore): Promise<void> {
  const [v] = await store.sentenceVersions(1);
  if (v) activeSentences.set(v.id, v.sentences as SentenceOverrides, { at: v.created_at, by: v.created_by });
}

export async function registerSentenceRoutes(app: FastifyInstance, deps: SentenceRouteDeps) {
  let check: Check | null = null;
  let seq = 0;
  const who = (req: { principal?: { user?: { name: string } | null } | null }) => req.principal?.user?.name ?? "צוות הפרויקט";
  const noStore = { ok: false, error: "no_supabase", message_he: "אין חיבור למסד הנתונים" };

  app.get("/api/admin/sentences", async (_req, reply) => {
    if (!deps.store) return reply.code(409).send(noStore);
    let versions: SentenceVersion[];
    try {
      versions = await deps.store.sentenceVersions(50);
    } catch (err) {
      return reply.code(502).send({ ok: false, error: "supabase", message_he: (err as Error).message });
    }
    const active = versions[0];
    const overrides = (active?.sentences ?? {}) as SentenceOverrides;
    return {
      ok: true,
      active: active?.id ?? 1,
      sentences: SENTENCES.map((d) => {
        const original = originalText(d, deps.addressDir);
        return { id: d.id, group: d.group, name: d.name, when: d.when, closing: !!d.closing, original, current: overrides[d.id] ?? original, changed: !!overrides[d.id] };
      }),
      versions: versions.map((v) => ({ id: v.id, created_at: v.created_at, created_by: v.created_by, note: v.note, changed: Object.keys(v.sentences ?? {}).length })),
      check,
    };
  });

  app.post("/api/admin/sentences/check", async (req, reply) => {
    if (!deps.store) return reply.code(409).send(noStore);
    if (!deps.writer || !deps.runner) return reply.code(409).send({ ok: false, error: "no_ai", message_he: "אין מפתח Gemini בשרת" });
    if (check && (check.state === "wording" || check.state === "testing"))
      return reply.code(409).send({ ok: false, error: "busy", message_he: "בדיקה אחרת רצה עכשיו – לחכות שתסתיים" });
    const parsed = Changes.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params" });
    const wishes = Object.fromEntries(Object.entries(parsed.data.changes).filter(([id, t]) => t && sentenceDef(id)));
    if (!Object.keys(wishes).length) return reply.code(400).send({ ok: false, error: "nothing", message_he: "לא שונה אף משפט" });
    const [base] = await deps.store.sentenceVersions(1);
    const c: Check = {
      id: ++seq,
      state: "wording",
      started_at: deps.now().toISOString(),
      by: who(req),
      base: base?.id ?? 1,
      wishes,
      worded: {},
      errors: {},
      done: 0,
      total: 0,
      results: [],
    };
    check = c;
    const current = (base?.sentences ?? {}) as SentenceOverrides;
    void (async () => {
      try {
        // 1. the AI words each one, the code checks it
        await Promise.all(
          Object.entries(wishes).map(async ([id, wish]) => {
            const def = sentenceDef(id)!;
            let text: SentenceText;
            try {
              text = await deps.writer!(def, wish);
            } catch (err) {
              c.errors[id] = [`הניסוח לא הצליח: ${(err as Error).message}`];
              return;
            }
            const original = originalText(def, deps.addressDir);
            text = keepPlaceholders(text, original); // the AI lost <היום שבחר>: the code puts it back
            c.worded[id] = text;
            const errors = checkSentence(def, text, original);
            if (errors.length) c.errors[id] = errors;
          }),
        );
        if (Object.keys(c.errors).length) {
          c.state = "invalid";
          return;
        }
        // 2. every scenario with them
        c.state = "testing";
        c.results = await checkScenarios(deps.runner!, { ...current, ...c.worded }, current, (done, total) => {
          c.done = done;
          c.total = total;
        });
        c.state = c.results.every((r) => r.pass || r.failsAnyway) ? "passed" : "failed";
        deps.log(`fixed sentences checked (${Object.keys(wishes).join(", ")}): ${c.state} - ${c.results.filter((r) => r.pass).length}/${c.results.length} scenarios`);
      } catch (err) {
        c.state = "error";
        c.error = (err as Error).message;
        deps.log(`fixed sentences check failed: ${c.error}`);
      }
    })();
    return { ok: true, check: c };
  });

  app.post("/api/admin/sentences/activate", async (req, reply) => {
    if (!deps.store) return reply.code(409).send(noStore);
    if (!check || check.state !== "passed") return reply.code(409).send({ ok: false, error: "not_checked", message_he: "צריך בדיקה שעברה לפני ההפעלה" });
    const [base] = await deps.store.sentenceVersions(1);
    if ((base?.id ?? 1) !== check.base)
      return reply.code(409).send({ ok: false, error: "changed", message_he: "בינתיים הופעלה גרסה אחרת – לבדוק שוב" });
    const names = Object.keys(check.worded).map((id) => sentenceDef(id)!.name);
    const v = await deps.store.addSentenceVersion({
      created_by: who(req),
      note: `שינוי: ${names.join(", ")}`,
      sentences: { ...((base?.sentences ?? {}) as SentenceOverrides), ...check.worded },
    });
    activeSentences.set(v.id, v.sentences as SentenceOverrides, { at: v.created_at, by: v.created_by });
    deps.log(`fixed sentences: version ${v.id} by ${v.created_by} (${names.join(", ")})`);
    check = null;
    return { ok: true, version: v.id };
  });

  app.post("/api/admin/sentences/restore", async (req, reply) => {
    if (!deps.store) return reply.code(409).send(noStore);
    const parsed = Restore.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ ok: false, error: "invalid_params" });
    const versions = await deps.store.sentenceVersions(500);
    const to = versions.find((v) => v.id === parsed.data.version);
    if (!to) return reply.code(404).send({ ok: false, error: "not_found", message_he: "אין גרסה כזו" });
    if (versions[0]?.id === to.id) return reply.code(409).send({ ok: false, error: "active", message_he: "זו כבר הגרסה הפעילה" });
    const v = await deps.store.addSentenceVersion({ created_by: who(req), note: `חזרה לגרסה ${to.id}`, sentences: to.sentences });
    activeSentences.set(v.id, v.sentences as SentenceOverrides, { at: v.created_at, by: v.created_by });
    deps.log(`fixed sentences: back to version ${to.id} (as version ${v.id}) by ${v.created_by}`);
    check = null;
    return { ok: true, version: v.id };
  });
}
