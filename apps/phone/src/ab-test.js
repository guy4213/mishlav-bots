// Interruption test on the server (the Live model is reached only from here). For a few hours after a start it looks
// for recordings/ab/job.json in Supabase storage: moments from real calls where the caller said something short while
// the bot spoke. Each is played to the phone's Live model with the real prompt: the call so far, the bot's sentence up
// to where the caller spoke, then the caller's own audio. What the bot answers is written to recordings/ab/result.json:
// does it answer a question, and go on after a plain "כן"? Nothing here touches calls; without the job file it does nothing.
import { GeminiLive, buildSetup } from './gemini-live.js';
import { DEFAULT_PHONE_MODEL } from './models.js';
import { pcmBuffer } from './audio.js';
import { ToolsClient, buildInstructions } from './mishlav.js';

const WATCH_MS = 3 * 60 * 60 * 1000;
const POLL_MS = 60 * 1000;
const ITEM_TIMEOUT_MS = 25000;
const CONCURRENCY = 2;

const asText = (history) =>
  history.map((t) => `${t.role === 'model' ? 'את' : 'הלקוח'}: ${t.text}`).join('\n');

/** One moment: the bot's answer to the caller's audio. mode 'prompt': the call so far in the instructions; 'history': as turns. */
async function play(apiKey, model, instructions, item, pcm, mode) {
  const sys = mode === 'prompt'
    ? `${instructions}\n\n# השיחה עד עכשיו (המשפט האחרון שלך נקטע כשהלקוח התחיל לדבר)\n${asText(item.history)}`
    : instructions;
  const setup = buildSetup({ model, instructions: sys, tools: [], manualVad: true });
  if (mode === 'history') setup.historyConfig = { initialHistoryInClientContent: true };
  const live = new GeminiLive({ apiKey, setup });
  let input = '', output = '';
  live.on('inputTranscript', (t) => { input += t; });
  live.on('outputTranscript', (t) => { output += t; });
  live.on('error', () => {});
  const t0 = Date.now();
  let firstMs = null;
  live.on('audio', () => { firstMs ??= Date.now() - t0; });
  try {
    await live.connect();
    if (mode === 'history') {
      live.sendRaw({ clientContent: { turns: item.history.map((t) => ({ role: t.role, parts: [{ text: t.text }] })), turnComplete: true } });
      await new Promise((r) => setTimeout(r, 300));
    }
    const done = new Promise((resolve) => { live.on('turnComplete', resolve); live.on('close', resolve); setTimeout(resolve, ITEM_TIMEOUT_MS); });
    live.activityStart();
    for (let i = 0; i < pcm.length; i += 160) { // 20 ms per message, as the line sends
      live.sendAudio(pcmBuffer(pcm.subarray(i, i + 160)), 8000);
      await new Promise((r) => setTimeout(r, 20));
    }
    live.activityEnd();
    await done;
  } catch (err) {
    return { mode, input, output, error: err.message };
  } finally {
    live.close();
  }
  return { mode, input: input.trim(), output: output.trim() };
}

export function startAbWatcher({ apiKey, supabaseUrl, serviceKey, root, toolsUrl, toolsSecret, model = DEFAULT_PHONE_MODEL, log = console.log }) {
  if (!apiKey || !supabaseUrl || !serviceKey || !root || !toolsUrl || !toolsSecret) return;
  const url = (p) => `${supabaseUrl}/storage/v1/object/recordings/ab/${p}`;
  const headers = { authorization: `Bearer ${serviceKey}`, apikey: serviceKey };
  const until = Date.now() + WATCH_MS;
  let busy = false;
  const timer = setInterval(async () => {
    if (Date.now() > until) return clearInterval(timer);
    if (busy) return;
    busy = true;
    try {
      const res = await fetch(url('job.json'), { headers });
      if (!res.ok) return;
      const job = await res.json();
      await fetch(url('job.json'), { method: 'DELETE', headers }); // runs once
      log(`[ab] ${job.items.length} interruptions to the Live model (${model})`);
      const tools = new ToolsClient({ baseUrl: toolsUrl, secret: toolsSecret, provider: 'C' });
      const tasks = job.items.flatMap((item) => (job.modes ?? ['prompt']).map((mode) => ({ item, mode })));
      const results = [];
      let i = 0;
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        while (i < tasks.length) {
          const { item, mode } = tasks[i++];
          const { pcm, ...rest } = item;
          try {
            const ctx = await tools.callContext({ firstName: item.name, gender: item.gender });
            const instructions = buildInstructions(root, ctx.variables);
            const b = Buffer.from(pcm, 'base64');
            const heard = await play(apiKey, model, instructions, item, new Int16Array(new Uint8Array(b).buffer), mode); // a copy: aligned
            results.push({ ...rest, ...heard });
          } catch (err) {
            results.push({ ...rest, mode, error: err.message });
          }
        }
      }));
      await fetch(url('result.json'), { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'x-upsert': 'true' }, body: JSON.stringify(results) });
      log(`[ab] done: ${results.length} results, ${results.filter((r) => r.error).length} errors`);
    } catch (err) {
      log(`[ab] failed: ${err.message}`);
    } finally {
      busy = false;
    }
  }, POLL_MS);
  timer.unref?.();
}
