// Gemini Live over a raw WebSocket (Node's built-in WebSocket), for the phone line.
// Same session shape as gemini-live-agent/agent.js (the setup that works on real Zadarma calls), with the
// Mishlav prompt + knowledge and the 5 Mishlav tools instead of web search.
import { EventEmitter } from 'node:events';

import { DEFAULT_PHONE_MODEL, MODEL_HE, PHONE_MODELS } from './models.js';

export { DEFAULT_PHONE_MODEL, MODEL_HE, PHONE_MODELS };
import { DEFAULT_VOICE, PHONE_VOICES } from './voices.js';

export { DEFAULT_VOICE, PHONE_VOICES };
export const DEFAULT_SILENCE_MS = 500;
// The caller's speech is transcribed as Hebrew (not by automatic language detection). The reply language
// comes from the prompt: the Live audio models take no speech language code.
export const LANGUAGE = 'he-IL';
// The system instructions count toward these and always stay (google-genai SlidingWindow): ours are ~13,000 tokens,
// so the old 20,000 -> 12,000 dropped the whole conversation 3 minutes into a call - the bot said its opening again
// (11.12, 18:51). A 5-minute call is ~30,000 tokens with the instructions: a normal call is never cut now.
export const CONTEXT_TRIGGER_TOKENS = 64000;
export const CONTEXT_TARGET_TOKENS = 48000;

const LIVE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

/**
 * Per-model setup (from gemini-live-agent's live-config.js MODELS). 2.5 models: thinking off and the model's
 * own end-of-speech detection (custom VAD settings made them answer after ~5 s).
 */
function modelSetup(model) {
  if (model.startsWith('gemini-2.5-')) return { generation: { thinkingConfig: { thinkingBudget: 0 } }, defaultVad: true };
  // 3.8 Extended thinks before it answers: low, for the delay. It refuses tools it must wait for (the LiveKit worker
  // saw it), so its tools go as they come: it may talk while one runs (Guy, 1.12: try it anyway)
  if (model.includes('extended-thinking')) return { generation: { thinkingConfig: { thinkingLevel: 'low' } }, defaultVad: false };
  // 3.8 doesn't wait for a tool's answer unless told: the line is built on waiting (the link, the goodbye)
  if (model.startsWith('gemini-3.8-')) return { generation: {}, defaultVad: false, toolBehavior: 'BLOCKING' };
  return { generation: {}, defaultVad: false };
}

/** config/tools.json entries -> Live API function declarations (JSON Schema, as live_text.py sends them). */
export function functionDeclarations(tools, behavior) {
  return tools.map((t) => ({ name: t.name, description: t.description, parametersJsonSchema: t.parameters, ...(behavior && { behavior }) }));
}

/** The Live API `setup` message. */
export function buildSetup({
  model = DEFAULT_PHONE_MODEL,
  voice = DEFAULT_VOICE,
  instructions,
  tools,
  temperature = 0.6,
  silenceMs = DEFAULT_SILENCE_MS,
  manualVad = false,
}) {
  const info = modelSetup(model);
  return {
    model: `models/${model}`,
    generationConfig: {
      responseModalities: ['AUDIO'],
      temperature,
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
      ...info.generation,
    },
    systemInstruction: { parts: [{ text: instructions }] },
    ...(tools?.length && { tools: [{ functionDeclarations: functionDeclarations(tools, info.toolBehavior) }] }),
    // manualVad: the line tells Gemini when the caller starts and stops talking (activityStart / activityEnd).
    // Gemini's own detection missed short answers on the phone line - a "כן", "לא", "הכל טוב" of 0.1-0.4 s got no
    // transcript and no reply, or half of one became a made-up sentence (1.12, 07:41-07:54).
    ...(manualVad && { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } }),
    // Gemini's end-of-speech detection: once the caller is quiet for silenceMs, the bot answers.
    ...(!manualVad && !info.defaultVad && {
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
export class GeminiLive extends EventEmitter {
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

  /** Connects and sends the setup. Resolves on setupComplete. */
  connect() {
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
