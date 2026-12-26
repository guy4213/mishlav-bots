/**
 * The check of new fixed sentences before they are activated (Guy, 26.12): every scenario runs as text with them
 * (scripts/text-run.ts, in its own process - the live calls never see sentences not activated yet). A scenario that
 * fails runs again with the current sentences: failing there too, it is not the change (a scenario that is shaky on
 * its own), and it does not block; passing there, the change broke it - activation stays closed.
 * Gemini Flash text only: a few cents a run, no voice, no ElevenLabs.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SentenceOverrides } from "./sentences";

export interface ScenarioResult {
  id: string;
  name: string;
  pass: boolean;
  reasons: string[];
  /** failed with the new sentences and with the current ones too: not the change */
  failsAnyway?: boolean;
}
export interface ScenarioRun {
  results: ScenarioResult[];
}
/** Runs the scenarios (all, or these ids) with these sentences; progress(done, total) after each one. */
export type ScenarioRunner = (overrides: SentenceOverrides, ids: string[] | null, progress: (done: number, total: number) => void) => Promise<ScenarioRun>;

/** The real runner: `tsx scripts/text-run.ts --json` with the sentences in SENTENCE_OVERRIDES. */
export function textRunRunner(root: string, timeoutMs = 20 * 60 * 1000): ScenarioRunner {
  return (overrides, ids, progress) =>
    new Promise((resolve, reject) => {
      const out = join(mkdtempSync(join(tmpdir(), "sentences-")), "result.json");
      const args = [join(root, "node_modules", "tsx", "dist", "cli.mjs"), join(root, "scripts", "text-run.ts"), "--json", out];
      for (const id of ids ?? []) args.push("--scenario", id);
      const p = spawn(process.execPath, args, {
        cwd: root,
        env: { ...process.env, SENTENCE_OVERRIDES: JSON.stringify(overrides) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let total = ids?.length ?? 0;
      let done = 0;
      let errText = "";
      const timer = setTimeout(() => p.kill(), timeoutMs);
      p.stdout.on("data", (b: Buffer) => {
        const text = b.toString();
        const t = /text run: (\d+) scenario/.exec(text);
        if (t) total = Number(t[1]);
        done += (text.match(/^▶ /gm) ?? []).length;
        progress(Math.max(0, done - 1), total);
      });
      p.stderr.on("data", (b: Buffer) => (errText = (errText + b.toString()).slice(-2000)));
      p.on("error", (err) => (clearTimeout(timer), reject(err)));
      p.on("close", (code) => {
        clearTimeout(timer);
        try {
          const r = JSON.parse(readFileSync(out, "utf8")) as ScenarioRun;
          progress(total, total);
          resolve({ results: r.results });
        } catch {
          reject(new Error(`the scenarios did not run (exit ${code}): ${errText.trim().split("\n").pop() ?? ""}`));
        }
      });
    });
}

/** The whole check: the new sentences, then the failures again with the current ones. */
export async function checkScenarios(
  run: ScenarioRunner,
  next: SentenceOverrides,
  current: SentenceOverrides,
  progress: (done: number, total: number) => void,
): Promise<ScenarioResult[]> {
  const first = await run(next, null, progress);
  const failed = first.results.filter((r) => !r.pass).map((r) => r.id);
  if (!failed.length) return first.results;
  const again = await run(current, failed, () => {});
  const passedBefore = new Set(again.results.filter((r) => r.pass).map((r) => r.id));
  return first.results.map((r) => (r.pass || passedBefore.has(r.id) ? r : { ...r, failsAnyway: true }));
}
