// Words the caller says while the bot talks: stop for them, or go on? (13.12) By length alone a cough or a "בסדר גמור"
// can't be told from "איזה מלון?" (200 ms cut the bot on coughs; 600 ms dropped short questions), and Gemini's own
// transcript of the caller is too weak to tell (it gave "ג'ורג'ה מלון", "כן", "לוד"). So, as voice platforms do: a
// dedicated streaming transcription of the caller (ElevenLabs Scribe v2 Realtime: on 10 real moments it wrote every
// one right, word for word, and nothing for a cough), then the meaning of those words, judged by a small Gemini text
// model with the bot's own sentence: listening / agreeing -> the bot goes on; anything it should answer -> it stops.
// No word list: no words at all (a cough, noise) is the only rule here.

const SCRIBE_URL = 'wss://api.elevenlabs.io/v1/speech-to-text/realtime';
const SAMPLE_RATE = 8000;
const CHUNK_SAMPLES = 800; // 100 ms per message
const MIN_COMMIT_SAMPLES = 2400; // Scribe closes the session on a commit of under 0.3 s of audio: padded with silence
const KEEPALIVE_MS = 10000; // Scribe wants a message now and then, not a ping
const TEXT_TIMEOUT_MS = 2000;
const JUDGE_TIMEOUT_MS = 2000;
// The first model hasn't answered this long: the second is asked too, and the first answer counts. Most answers take
// 0.35-1 s; the slow ones (up to 2 s and beyond) made the judge fail 9 times in 2 days (16.12) - a timeout left no time
// for the second model, and two failures put the line on "by length" for 30 minutes.
const HEDGE_MS = 1000;

// One after the other, not both at once: on the free tier (about 15 a minute) asking two models counts every moment
// twice. The second is asked only if the first fails (a quota or overload answer comes back within ~0.3 s), or is slow
// (HEDGE_MS).
const MODELS = ['gemini-flash-lite-latest', 'gemini-3.1-flash-lite'];
const GEMINI_URL = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const ASK =
  'שיחת טלפון בעברית: נציגה (בוט) של מכללת מישלב מדברת עם לקוח, ובאמצע המשפט שלה הלקוח אמר משהו.\n' +
  'מה שהלקוח אמר תומלל מקו הטלפון בזמן שהנציגה מדברת, ולכן התמלול לפעמים משובש.\n' +
  'המשפט שהנציגה אומרת עכשיו: «{bot}»\n' +
  'מה שהלקוח אמר תוך כדי: «{caller}»\n\n' +
  'מה הלקוח אמר?\n' +
  'ack – מאשר שהוא מקשיב, מבין או מסכים (גם אם זה עונה על שאלה של הנציגה)\n' +
  'unclear – לא ברור או לא הגיוני (תמלול משובש)\n' +
  'echo – מילים מהמשפט של הנציגה עצמה (ההד שלה על הקו)\n' +
  'question – שואל משהו\n' +
  'objection – מתנגד, לא מעוניין\n' +
  'request – מבקש משהו, מתקן אותה, אומר שהוא לא שומע או שתחכה רגע';
// The judge names what it heard; what the bot does is decided here (13.12: asked "stop or continue" directly, it
// stopped the bot for a "כן" answering the bot's question). Listening / agreeing and the bot's own echo: it goes on.
// Unclear words (the phone line's transcript is sometimes garbled: a "כן" came back as «היי, פה אימ»): it goes on too,
// and Gemini gets the caller's own voice once the bot finishes - it hears better than the transcript, and asks if it
// didn't understand ('later'). A question, an objection, a request: it stops.
const OUTCOME = { ack: 'continue', echo: 'continue', unclear: 'later', question: 'stop', objection: 'stop', request: 'stop' };

/** (args: { botSaid, callerSaid }) => Promise<'stop' | 'continue' | 'later'>; throws on failure / timeout (for all the models together). */
export function geminiOverlapJudge({ apiKey, models = MODELS, timeoutMs = JUDGE_TIMEOUT_MS, hedgeMs = HEDGE_MS, fetchImpl = fetch }) {
  const ask = async (model, text, ms) => {
    const res = await fetchImpl(GEMINI_URL(model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          temperature: 0,
          thinkingConfig: { thinkingLevel: 'minimal' },
          responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { kind: { type: 'STRING', enum: Object.keys(OUTCOME) } }, required: ['kind'] },
        },
      }),
      signal: AbortSignal.timeout(ms),
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = await res.json();
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? '';
    const kind = JSON.parse(part).kind;
    if (!(kind in OUTCOME)) throw new Error(`no decision in the answer: ${part.slice(0, 80)}`);
    return OUTCOME[kind];
  };
  return async ({ botSaid, callerSaid }) => {
    const text = ASK.replace('{bot}', botSaid || '(לא ידוע)').replace('{caller}', callerSaid);
    const deadline = Date.now() + timeoutMs;
    const errors = [];
    return new Promise((resolve, reject) => {
      let next = 0;
      let asking = 0;
      let settled = false;
      let slow = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(slow);
        fn(value);
      };
      // the next model, if there is one and time left; false if not
      const askNext = () => {
        const left = deadline - Date.now();
        if (next >= models.length || left < 100) return false;
        const m = models[next++];
        asking++;
        ask(m, text, left).then(
          (decision) => finish(resolve, decision),
          (err) => {
            asking--;
            errors.push(`${m}: ${err.message}`);
            if (settled) return;
            clearTimeout(slow);
            if (!askNext() && !asking) finish(reject, new Error(errors.join(' / ') || 'no time left to ask'));
          },
        );
        if (next < models.length) slow = setTimeout(askNext, hedgeMs);
        return true;
      };
      if (!askNext()) finish(reject, new Error('no time left to ask'));
    });
  };
}

/**
 * One call's streaming transcription of the caller (Scribe v2 Realtime, manual commits). Audio goes only while the
 * caller talks over the bot: begin(), audio(frame)..., then finish() resolves with what they said ('' for no words,
 * null if it failed or took too long).
 */
export class ScribeStream {
  #ws = null;
  #pending = []; // finish() waiting for their committed transcript, in order
  #chunk = [];
  #chunkSamples = 0;
  #uncommitted = 0;
  #keepalive = null;

  constructor({ apiKey, language = 'he', log = () => {}, WebSocketImpl = globalThis.WebSocket, onBroken = () => {} }) {
    this.apiKey = apiKey;
    this.onBroken = onBroken;
    this.language = language;
    this.log = log;
    this.WebSocketImpl = WebSocketImpl;
    this.ready = false;
    this.broken = false; // an error said it won't work in this call (a bad key, no quota): the line judges by length
    this.onPartial = null; // (text) => ..., set by the line for the current stretch of speech
  }

  open() {
    if (this.#ws || this.broken) return;
    const q = new URLSearchParams({ model_id: 'scribe_v2_realtime', audio_format: `pcm_${SAMPLE_RATE}`, commit_strategy: 'manual', language_code: this.language });
    let ws;
    try {
      ws = new this.WebSocketImpl(`${SCRIBE_URL}?${q}`, { headers: { 'xi-api-key': this.apiKey } });
    } catch (err) {
      this.#fail(`could not connect: ${err.message}`);
      return;
    }
    this.#ws = ws;
    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
      } catch {
        return;
      }
      const type = msg.message_type;
      if (type === 'session_started') {
        this.ready = true;
        return;
      }
      if (type === 'partial_transcript') {
        const text = String(msg.text ?? '').trim();
        if (text) this.onPartial?.(text); // the words so far, while the caller still talks
        return;
      }
      if (type === 'committed_transcript') {
        this.#pending.shift()?.(String(msg.text ?? '').trim());
        return;
      }
      if (type && type !== 'partial_transcript' && type !== 'committed_transcript_with_timestamps' && /error|exceeded|invalid|unauthor/i.test(type)) {
        this.#fail(`${type}: ${msg.error ?? msg.message ?? ''}`.trim());
      }
    });
    ws.addEventListener('error', () => {}); // 'close' follows
    ws.addEventListener('close', (ev) => {
      const wasReady = this.ready;
      this.ready = false;
      this.#ws = null;
      clearInterval(this.#keepalive);
      for (const done of this.#pending.splice(0)) done(null);
      if (!this.closed && !this.broken) {
        if (!wasReady) this.#fail(`closed before it started (${ev.code}${ev.reason ? `: ${ev.reason}` : ''})`);
        else this.open(); // dropped mid-call: once more
      }
    });
    this.#keepalive = setInterval(() => this.#send({ message_type: 'input_audio_chunk', audio_base_64: '', commit: false, sample_rate: SAMPLE_RATE }), KEEPALIVE_MS);
    this.#keepalive.unref?.();
  }

  /** A new stretch of the caller's speech starts (what came before it was committed). */
  begin() {
    this.#chunk = [];
    this.#chunkSamples = 0;
  }

  /** 20 ms of the caller (8 kHz). */
  audio(samples) {
    if (!this.ready) return;
    this.#chunk.push(samples);
    this.#chunkSamples += samples.length;
    if (this.#chunkSamples >= CHUNK_SAMPLES) this.#flushChunk(false);
  }

  /** The caller stopped: what did they say? '' = no words; null = no answer in time. */
  finish(timeoutMs = TEXT_TIMEOUT_MS) {
    if (!this.ready) return Promise.resolve(null);
    if (this.#uncommitted + this.#chunkSamples < MIN_COMMIT_SAMPLES) {
      const pad = MIN_COMMIT_SAMPLES - this.#uncommitted - this.#chunkSamples;
      this.#chunk.push(new Int16Array(pad));
      this.#chunkSamples += pad;
    }
    this.#flushChunk(true);
    return new Promise((resolve) => {
      let settled = false;
      const done = (text) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(text);
      };
      const timer = setTimeout(() => {
        const i = this.#pending.indexOf(done);
        if (i >= 0) this.#pending[i] = () => {}; // its answer, if it still comes, belongs to it - not to the next one
        done(null);
      }, timeoutMs);
      this.#pending.push(done);
    });
  }

  close() {
    this.closed = true;
    clearInterval(this.#keepalive);
    for (const done of this.#pending.splice(0)) done(null);
    try {
      this.#ws?.close();
    } catch {}
    this.#ws = null;
    this.ready = false;
  }

  #flushChunk(commit) {
    const out = new Int16Array(this.#chunkSamples);
    let o = 0;
    for (const c of this.#chunk) {
      out.set(c, o);
      o += c.length;
    }
    this.#chunk = [];
    this.#chunkSamples = 0;
    this.#uncommitted = commit ? 0 : this.#uncommitted + out.length;
    this.#send({
      message_type: 'input_audio_chunk',
      audio_base_64: Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64'),
      commit,
      sample_rate: SAMPLE_RATE,
    });
  }

  #send(obj) {
    if (this.#ws?.readyState === 1) this.#ws.send(JSON.stringify(obj));
  }

  #fail(reason) {
    if (this.broken) return;
    this.broken = true;
    this.ready = false;
    this.log(`⚠ the caller's transcription over the bot (ElevenLabs) is off for this call: ${reason}. Cutting in by length, as before`);
    for (const done of this.#pending.splice(0)) done(null);
    this.onBroken(reason);
  }
}

/**
 * When a service fails (ElevenLabs, or the judge twice in a call), the next calls go by length for this long, then
 * try again - nobody needs to touch anything (Guy, 13.12). Kept in this process: a restart tries again at once.
 */
export const OVERLAP_REST_MS = 30 * 60_000;
/** The judge failing this many times in one call: the rest of the call goes by length. */
export const JUDGE_FAILS_MAX = 2;
const rest = { until: 0, why: null };

/** Why the calls go by length now, and until when; null: words over the bot are judged by meaning. */
export function overlapResting(now = Date.now()) {
  return now < rest.until ? { until: rest.until, why: rest.why } : null;
}
export function resetOverlapRest() {
  rest.until = 0;
  rest.why = null;
}

/**
 * The line's helper for one call, or null: by length, as in 2.6 - no ElevenLabs key, turned off in the admins'
 * settings (judgeByMeaning false), or resting after a service failed. `longMs`: the caller talking this long stops the
 * bot without waiting for the judge (the admins' settings). `onTrouble(why)`: a service failed (an alert).
 */
export function createOverlap({ elevenLabsKey, googleKey, log, judgeByMeaning = true, longMs, onTrouble = () => {}, now = Date.now, WebSocketImpl, fetchImpl }) {
  if (!elevenLabsKey || !googleKey || !judgeByMeaning) return null;
  const resting = overlapResting(now());
  if (resting) {
    log(`words over the bot by length for this call: ${resting.why} - tried again in ${Math.ceil((resting.until - now()) / 60000)} min`);
    return null;
  }
  const trouble = (why) => {
    rest.until = now() + OVERLAP_REST_MS;
    rest.why = why;
    onTrouble(why);
  };
  const overlap = {
    stream: new ScribeStream({ apiKey: elevenLabsKey, log, onBroken: (why) => trouble(`ElevenLabs: ${why}`), ...(WebSocketImpl ? { WebSocketImpl } : {}) }),
    off: false, // the judge failed JUDGE_FAILS_MAX times: the rest of this call goes by length
    longMs,
    fails: 0,
  };
  const judge = geminiOverlapJudge({ apiKey: googleKey, ...(fetchImpl ? { fetchImpl } : {}) });
  overlap.judge = async (args) => {
    if (overlap.off) throw new Error('the judge is off for this call');
    try {
      return await judge(args);
    } catch (err) {
      if (++overlap.fails >= JUDGE_FAILS_MAX && !overlap.off) {
        overlap.off = true;
        log(`⚠ the judge failed ${overlap.fails} times in this call (${err.message}): the rest of the call goes by length, as before`);
        trouble(`the judge (Gemini): ${err.message}`);
      }
      throw err;
    }
  };
  return overlap;
}

/**
 * A check when the line starts, so it's seen working before the first call: the transcription opens and answers half a
 * second of silence, and the judge stops the bot for a question. Logs one line; never throws.
 */
export async function checkOverlap({ elevenLabsKey, googleKey, log, WebSocketImpl, fetchImpl }) {
  if (!elevenLabsKey || !googleKey) {
    log('words over the bot: by length (no ELEVENLABS_API_KEY)');
    return false;
  }
  const t0 = Date.now();
  let problem = null;
  const stream = new ScribeStream({ apiKey: elevenLabsKey, log: (text) => (problem = text), WebSocketImpl });
  try {
    stream.open();
    while (!stream.ready && !stream.broken && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    if (!stream.ready) throw new Error(problem ?? 'ElevenLabs did not answer in 5 s');
    const opened = Date.now() - t0;
    stream.begin();
    for (let i = 0; i < 25; i++) stream.audio(new Int16Array(160));
    const heard = await stream.finish(4000);
    if (heard === null) throw new Error(problem ?? 'no transcript back from ElevenLabs');
    const t1 = Date.now();
    const judge = geminiOverlapJudge({ apiKey: googleKey, timeoutMs: 4000, ...(fetchImpl ? { fetchImpl } : {}) });
    const decision = await judge({ botSaid: 'הסדנה מתקיימת במלון בתל אביב, ביום ראשון בבוקר', callerSaid: 'באיזה מלון?' });
    if (decision !== 'stop') throw new Error(`the judge let "באיזה מלון?" go on (${decision})`);
    log(`✓ words over the bot judged by meaning: ElevenLabs opened in ${opened}ms and answered, the judge answered in ${Date.now() - t1}ms`);
    return true;
  } catch (err) {
    log(`⚠ words over the bot by length only: ${err.message.replace(/^⚠ /, '')}`);
    return false;
  } finally {
    stream.close();
  }
}
