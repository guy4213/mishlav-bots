// A/B listening test on the server (the Live model is reached only from here). For a few hours after a start it looks
// for recordings/ab/job.json in Supabase storage: caller sentences from real calls, each in versions (e.g. after the
// noise filter / the original voice). Each one is played to the phone's Live model in its own session, and what it
// heard (its input transcript, and its own repeat of the words) is written to recordings/ab/result.json.
// Nothing here touches calls; without the job file it does nothing.
import { GeminiLive, buildSetup } from './gemini-live.js';
import { DEFAULT_PHONE_MODEL } from './models.js';
import { pcmBuffer } from './audio.js';

const WATCH_MS = 3 * 60 * 60 * 1000;
const POLL_MS = 60 * 1000;
const ITEM_TIMEOUT_MS = 20000;
const CONCURRENCY = 3;
const INSTRUCTIONS = 'אתה מקשיב לקטע קצר מתוך שיחת טלפון בעברית בין נציגה של מכללה ללקוח. ' +
  'חזור מילה במילה, בעברית, על מה שהלקוח אמר - בלי להוסיף ובלי לענות לו. אם לא הבנת - אמור רק: לא הבנתי.';

/** One sentence to the Live model: what its transcript heard and what it repeats. */
async function listen(apiKey, model, pcm) {
  const live = new GeminiLive({ apiKey, setup: buildSetup({ model, instructions: INSTRUCTIONS, tools: [], manualVad: true }) });
  let input = '', output = '';
  live.on('inputTranscript', (t) => { input += t; });
  live.on('outputTranscript', (t) => { output += t; });
  live.on('error', () => {});
  try {
    await live.connect();
    const done = new Promise((resolve) => { live.on('turnComplete', resolve); live.on('close', resolve); setTimeout(resolve, ITEM_TIMEOUT_MS); });
    live.activityStart();
    for (let i = 0; i < pcm.length; i += 320) { // 40 ms per message, twice as fast as a call
      live.sendAudio(pcmBuffer(pcm.subarray(i, i + 320)), 8000); // bytes, as the line sends
      await new Promise((r) => setTimeout(r, 20));
    }
    live.activityEnd();
    await done;
  } catch (err) {
    return { input, output, error: err.message };
  } finally {
    live.close();
  }
  return { input: input.trim(), output: output.trim() };
}

export function startAbWatcher({ apiKey, supabaseUrl, serviceKey, model = DEFAULT_PHONE_MODEL, log = console.log }) {
  if (!apiKey || !supabaseUrl || !serviceKey) return;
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
      log(`[ab] ${job.items.length} sentences to the Live model (${model})`);
      const results = [];
      let i = 0;
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        while (i < job.items.length) {
          const { pcm, ...item } = job.items[i++];
          const b = Buffer.from(pcm, 'base64');
          const heard = await listen(apiKey, model, new Int16Array(new Uint8Array(b).buffer)); // a copy: aligned
          results.push({ ...item, ...heard });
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
