// Gemini 4 Live's own copy of gemini-live.js (Guy, 16.12: 4 Live tried on test calls, fully apart from 3.1). Only a
// call on gemini-4-live uses this file (with call-agent-4.js); every other model uses gemini-live.js, untouched.
// What 4 Live needs that 3.1 doesn't (Google's Live API docs, Dec 2026):
// - Tools: 4 Live runs a tool in the background and goes on talking (NON_BLOCKING) unless told otherwise. The line is
//   built on waiting for the answer (the link, the rep, the callback time, the goodbye), so every tool is BLOCKING -
//   as 3.1 always does. BLOCKING is allowed only at the default (MINIMAL) thinking level: no thinkingConfig is sent.
// - Speech language: without one, 4 Live's voices lean to an American accent, so the voice gets languageCode "he".
// - The caller's transcript is Hebrew (languageCodes, as 3.1). Without it (v3.34) the transcript made up sentences the
//   caller never said, in the bot's own words (16.12 17:40: «מעולה, אני שולחת לך עכשיו קישור…» for 1.2 s of voice).
// - Both are missing from 4 Live's docs: if Google refuses the setup, it is opened again without them
//   (GeminiLive4.connect) - the call still starts.
import { EventEmitter } from 'node:events';

import { DEFAULT_VOICE } from './voices.js';

export const LIVE4_MODEL = 'gemini-4-live';
// Gemini Live 1 (Google, 16.12: the upgrade from 4 Live, same Live API and the same rules - tools wait only at the
// default thinking level, proactive audio always on) runs on these files too (Guy, 30.12: try it on test calls).
export const LIVE1_MODEL = 'gemini-live-1';
export const LIVE4_MODELS = [LIVE4_MODEL, LIVE1_MODEL];

export const DEFAULT_SILENCE_MS = 500;
// The bot's voice speaks Hebrew (speechConfig.languageCode); the caller's speech is transcribed as Hebrew.
export const SPEECH_LANGUAGE = 'he';
export const LANGUAGE = 'he-IL';
// The system instructions count toward these and always stay (google-genai SlidingWindow): ours are ~13,000 tokens,
// so the old 20,000 -> 12,000 dropped the whole conversation 3 minutes into a call - the bot said its opening again
// (11.12, 18:51). A 5-minute call is ~30,000 tokens with the instructions: a normal call is never cut now.
export const CONTEXT_TRIGGER_TOKENS = 64000;
export const CONTEXT_TARGET_TOKENS = 48000;

const LIVE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/** config/tools.json entries -> Live API function declarations: every tool waited for (BLOCKING, see the top). */
export function functionDeclarations(tools) {
  return tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters, behavior: 'BLOCKING' }));
}

/** The Live API `setup` message for gemini-4-live (or gemini-live-1). */
export function buildSetup4({
  model = LIVE4_MODEL,
  voice = DEFAULT_VOICE,
  instructions,
  tools,
  temperature = 0.6,
  silenceMs = DEFAULT_SILENCE_MS,
  manualVad = false,
}) {
  return {
    model: `models/${model}`,
    generationConfig: {
      responseModalities: ['AUDIO'],
      temperature,
      // no thinkingConfig: the default (MINIMAL) - the fastest, and the only level where tools can be BLOCKING
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }, languageCode: SPEECH_LANGUAGE },
    },
    systemInstruction: { parts: [{ text: instructions }] },
    ...(tools?.length && { tools: [{ functionDeclarations: functionDeclarations(tools) }] }),
    // manualVad: the line tells Gemini when the caller starts and stops talking (activityStart / activityEnd).
    // Gemini's own detection missed short answers on the phone line - a "כן", "לא", "הכל טוב" of 0.1-0.4 s got no
    // transcript and no reply, or half of one became a made-up sentence (1.12, 07:41-07:54).
    ...(manualVad && { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } }),
    // Gemini's end-of-speech detection: once the caller is quiet for silenceMs, the bot answers.
    ...(!manualVad && {
      realtimeInputConfig: {
        automaticActivityDetection: {
          startOfSpeechSensitivity: 'START_SENSITIVITY_HIGH',
          endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH',
          prefixPaddingMs: 20,
          silenceDurationMs: silenceMs,
        },
      },
    }),
    inputAudioTranscription: { languageCodes: [LANGUAGE] },
    outputAudioTranscription: {},
    // Every turn is billed on the whole context: once it passes CONTEXT_TRIGGER_TOKENS, the oldest turns are dropped
    // down to CONTEXT_TARGET_TOKENS (the system instructions always stay, and count). Only a very long call gets there.
    contextWindowCompression: { triggerTokens: CONTEXT_TRIGGER_TOKENS, slidingWindow: { targetTokens: CONTEXT_TARGET_TOKENS } },
  };
}

/**
 * Events:
 *  'audio' (Buffer pcm16le)          a chunk of the reply (24 kHz)
 *  'inputTranscript' (text)          the caller's words (in pieces)
 *  'outputTranscript' (text)         the bot's words (in pieces)
 *  'interrupted'                     the caller cut in: drop the playback queue
 *  'toolCall' (functionCalls[])      the model calls tools: answer with sendToolResponse
 *  'toolCancel' (ids[])              the model cancelled tool calls (the caller cut in)
 *  'turnComplete'
 *  'turnHeld'                        the turn end held after a tool call (not a turnComplete)
 *  'voiceActivity' (obj)
 *  'goAway' (timeLeft)
 *  'close' ({ code, reason })        the connection closed (only after it was ready)
 *  'error' (Error)
 */
export class GeminiLive4 extends EventEmitter {
  #ws = null;
  #ready = false;
  #holdTurnComplete = false; // after a tool call: the turn isn't over until the model answers with the result

  constructor({ apiKey, setup }) {
    super();
    if (!apiKey) throw new Error('GOOGLE_API_KEY is empty (.env)');
    this.apiKey = apiKey;
    this.setup = setup;
  }

  get ready() {
    return this.#ready;
  }

  /**
   * Connects and sends the setup. Resolves on setupComplete. The setup refused by Google: opened once more without the
   * two Hebrew settings its docs don't list (the voice's languageCode, the transcript's languageCodes), so the call
   * still starts ('setupRetry' says why, for the log).
   */
  async connect() {
    try {
      await this.#open();
    } catch (err) {
      const speech = this.setup.generationConfig?.speechConfig;
      const heard = this.setup.inputAudioTranscription;
      if ((!speech?.languageCode && !heard?.languageCodes) || !/\((1007|1008)\)/.test(err.message)) throw err;
      const { languageCode, ...voiceOnly } = speech ?? {};
      this.setup = {
        ...this.setup,
        generationConfig: { ...this.setup.generationConfig, speechConfig: voiceOnly },
        inputAudioTranscription: {},
      };
      this.emit('setupRetry', `the Hebrew settings were refused (${err.message}) - opened without them (the voice's and the transcript's language)`);
      await this.#open();
    }
  }

  #open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${LIVE_URL}?key=${encodeURIComponent(this.apiKey)}`);
      ws.binaryType = 'arraybuffer';
      this.#ws = ws;
      const decoder = new TextDecoder();

      ws.addEventListener('open', () => ws.send(JSON.stringify({ setup: this.setup })));
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : decoder.decode(ev.data));
        } catch {
          return;
        }
        if (msg.setupComplete && !this.#ready) {
          this.#ready = true;
          resolve();
          return;
        }
        this.#handle(msg);
      });
      ws.addEventListener('error', (ev) => {
        const err = ev.error instanceof Error ? ev.error : new Error(ev.message || 'WebSocket error');
        if (this.#ready) this.emit('error', err);
        else reject(err);
      });
      ws.addEventListener('close', (ev) => {
        if (!this.#ready) {
          reject(new Error(`Gemini closed the connection (${ev.code})${ev.reason ? `: ${ev.reason}` : ''}`));
          return;
        }
        this.#ready = false;
        this.emit('close', { code: ev.code, reason: ev.reason });
      });
    });
  }

  /** Caller audio: 16-bit little-endian mono PCM. Gemini resamples rates other than 16 kHz (the phone: 8 kHz). */
  sendAudio(pcm, rate) {
    this.#send({ realtimeInput: { audio: { data: Buffer.from(pcm).toString('base64'), mimeType: `audio/pcm;rate=${rate}` } } });
  }

  /** The caller started talking (manualVad): the audio from here on is their turn. */
  activityStart() {
    this.#send({ realtimeInput: { activityStart: {} } });
  }

  /** The caller stopped talking (manualVad): Gemini answers the turn. */
  activityEnd() {
    this.#send({ realtimeInput: { activityEnd: {} } });
  }

  /** A text message (the bot still answers in voice). */
  sendText(text) {
    this.#send({ realtimeInput: { text } });
  }

  /** [{ id, name, response }] */
  sendToolResponse(functionResponses) {
    if (functionResponses.length) this.#send({ toolResponse: { functionResponses } });
  }

  close() {
    this.#ready = false;
    try {
      this.#ws?.close();
    } catch {}
  }

  #send(obj) {
    if (this.#ready && this.#ws?.readyState === WebSocket.OPEN) this.#ws.send(JSON.stringify(obj));
  }

  #handle(msg) {
    if (msg.toolCall) {
      this.#holdTurnComplete = true;
      this.emit('toolCall', msg.toolCall.functionCalls ?? []);
    }
    if (msg.toolCallCancellation) this.emit('toolCancel', msg.toolCallCancellation.ids ?? []);
    const sc = msg.serverContent;
    if (sc) {
      if (sc.inputTranscription?.text) this.emit('inputTranscript', sc.inputTranscription.text);
      if (sc.outputTranscription?.text) this.emit('outputTranscript', sc.outputTranscription.text);
      for (const part of sc.modelTurn?.parts ?? []) {
        if (part.inlineData?.data) {
          this.#holdTurnComplete = false;
          this.emit('audio', Buffer.from(part.inlineData.data, 'base64'));
        }
      }
      if (sc.interrupted) this.emit('interrupted');
      if (sc.turnComplete) {
        // Some models close the turn right after a tool call; the real turn ends after the answer.
        if (this.#holdTurnComplete) {
          this.#holdTurnComplete = false;
          this.emit('turnHeld'); // logged only (call-agent.js)
        } else this.emit('turnComplete');
      }
    }
    if (msg.voiceActivity) this.emit('voiceActivity', msg.voiceActivity);
    if (msg.goAway) this.emit('goAway', msg.goAway.timeLeft);
    if (msg.usageMetadata) this.emit('usage', msg.usageMetadata); // per turn, on the whole context
  }
}
