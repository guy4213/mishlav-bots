// Gemini 4 Live on its own files (Guy, 16.12): picking it must change nothing for 3.1, the production model.
import { describe, expect, it } from "vitest";

import { CallAgent } from "../src/call-agent.js";
import { CallAgent4 } from "../src/call-agent-4.js";
import { buildSetup, DEFAULT_PHONE_MODEL, PHONE_MODELS } from "../src/gemini-live.js";
import { buildSetup4, GeminiLive4, LIVE4_MODEL } from "../src/gemini-live-4.js";
import { PHONE_VOICES } from "../src/voices.js";
import { LIVE4_VOICES, voicesFor } from "../src/voices-4.js";

const tools = [
  { name: "send_purchase_link", description: "d", parameters: { type: "object", properties: {} } },
  { name: "get_day_info", description: "d", parameters: { type: "object", properties: {} } },
];

describe("3.1 (production): the setup it sends is exactly what it sent before 4 Live was added", () => {
  it("byte for byte", () => {
    const setup = buildSetup({ instructions: "x", tools: [tools[0]], manualVad: true, temperature: 0.6, voice: "Callirrhoe" });
    expect(JSON.stringify(setup)).toBe(
      '{"model":"models/gemini-3.1-flash-live-preview","generationConfig":{"responseModalities":["AUDIO"],"temperature":0.6,' +
        '"speechConfig":{"voiceConfig":{"prebuiltVoiceConfig":{"voiceName":"Callirrhoe"}}}},"systemInstruction":{"parts":[{"text":"x"}]},' +
        '"tools":[{"functionDeclarations":[{"name":"send_purchase_link","description":"d","parametersJsonSchema":{"type":"object","properties":{}}}]}],' +
        '"realtimeInputConfig":{"automaticActivityDetection":{"disabled":true}},"inputAudioTranscription":{"languageCodes":["he-IL"]},' +
        '"outputAudioTranscription":{},"contextWindowCompression":{"triggerTokens":64000,"slidingWindow":{"targetTokens":48000}}}',
    );
  });

  it("stays the default model, and runs on its own agent (not 4 Live's)", () => {
    expect(DEFAULT_PHONE_MODEL).toBe("gemini-3.1-flash-live-preview");
    expect(CallAgent4).not.toBe(CallAgent);
  });
});

describe("the voices a call may use (voices-4.js): 4 Live's extra ones on 4 Live only", () => {
  it("3.1 and the other models: the five, as before", () => {
    expect(PHONE_VOICES).toHaveLength(5);
    for (const m of PHONE_MODELS.filter((m) => m !== LIVE4_MODEL)) expect(voicesFor(m)).toEqual(PHONE_VOICES);
    expect(voicesFor(undefined)).toEqual(PHONE_VOICES);
  });

  it("4 Live: the five and its own, all female classic voices (no voice tied to another language)", () => {
    expect(voicesFor(LIVE4_MODEL)).toEqual([...PHONE_VOICES, "Sulafat", "Erinome", "Despina", "Autonoe", "Kore"]);
    expect(LIVE4_VOICES.some((v) => PHONE_VOICES.includes(v))).toBe(false);
  });
});

describe("Gemini 4 Live's setup (gemini-live-4.js)", () => {
  const setup = buildSetup4({ instructions: "x", tools, manualVad: true, voice: "Callirrhoe" });

  it("can be picked in the dashboard", () => {
    expect(PHONE_MODELS).toContain(LIVE4_MODEL);
    expect(setup.model).toBe("models/gemini-4-live");
  });

  it("every tool is waited for (BLOCKING): the line is built on the tool's answer, as on 3.1", () => {
    expect(setup.tools[0].functionDeclarations.map((d: { behavior: string }) => d.behavior)).toEqual(["BLOCKING", "BLOCKING"]);
  });

  it("no thinking level (the default, MINIMAL: the only one where tools can be BLOCKING); the voice speaks Hebrew", () => {
    expect(setup.generationConfig).not.toHaveProperty("thinkingConfig");
    expect(setup.generationConfig.speechConfig).toEqual({ voiceConfig: { prebuiltVoiceConfig: { voiceName: "Callirrhoe" } }, languageCode: "he" });
  });

  it("the line's own turns, the caller transcribed as Hebrew (as 3.1), the same context trim", () => {
    expect(setup.realtimeInputConfig).toEqual({ automaticActivityDetection: { disabled: true } });
    expect(setup.inputAudioTranscription).toEqual({ languageCodes: ["he-IL"] });
    expect(setup.outputAudioTranscription).toEqual({});
    expect(setup.contextWindowCompression).toEqual({ triggerTokens: 64000, slidingWindow: { targetTokens: 48000 } });
  });
});

/** A Live WebSocket stand-in: answers each setup as `answer` says, keeps every setup it got. */
function fakeLive(answers: ("ok" | number)[]) {
  const setups: { generationConfig: { speechConfig: Record<string, unknown> }; inputAudioTranscription: unknown }[] = [];
  class FakeWs extends EventTarget {
    static OPEN = 1;
    readyState = 0;
    binaryType = "";
    constructor() {
      super();
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
      });
    }
    send(text: string) {
      const msg = JSON.parse(text);
      if (!msg.setup) return;
      setups.push(msg.setup);
      const answer = answers.shift();
      queueMicrotask(() => {
        if (answer === "ok") this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify({ setupComplete: {} }) }));
        else this.dispatchEvent(Object.assign(new Event("close"), { code: answer, reason: "Request contains an invalid argument." }));
      });
    }
    close() {}
  }
  return { FakeWs, setups };
}

describe("Gemini 4 Live's connection: the Hebrew settings refused -> opened again without them", () => {
  const withWs = async (ws: unknown, run: () => Promise<void>) => {
    const real = globalThis.WebSocket;
    (globalThis as { WebSocket: unknown }).WebSocket = ws;
    try {
      await run();
    } finally {
      (globalThis as { WebSocket: unknown }).WebSocket = real;
    }
  };

  it("accepted: one connection, with the language", async () => {
    const { FakeWs, setups } = fakeLive(["ok"]);
    await withWs(FakeWs, async () => {
      const live = new GeminiLive4({ apiKey: "k", setup: buildSetup4({ instructions: "x", tools }) });
      await live.connect();
      expect(live.ready).toBe(true);
    });
    expect(setups).toHaveLength(1);
    expect(setups[0].generationConfig.speechConfig.languageCode).toBe("he");
    expect(setups[0].inputAudioTranscription).toEqual({ languageCodes: ["he-IL"] });
  });

  it("refused (1007): opened again without the two Hebrew settings, and says why", async () => {
    const { FakeWs, setups } = fakeLive([1007, "ok"]);
    const why: string[] = [];
    await withWs(FakeWs, async () => {
      const live = new GeminiLive4({ apiKey: "k", setup: buildSetup4({ instructions: "x", tools }) });
      live.on("setupRetry", (w: string) => why.push(w));
      await live.connect();
      expect(live.ready).toBe(true);
    });
    expect(setups).toHaveLength(2);
    expect(setups[1].generationConfig.speechConfig).toEqual({ voiceConfig: { prebuiltVoiceConfig: { voiceName: "Callirrhoe" } } });
    expect(setups[1].inputAudioTranscription).toEqual({});
    expect(why[0]).toContain("the Hebrew settings were refused");
  });

  it("refused again without it: the call fails as any failed connection (no third try)", async () => {
    const { FakeWs, setups } = fakeLive([1007, 1007]);
    await withWs(FakeWs, async () => {
      const live = new GeminiLive4({ apiKey: "k", setup: buildSetup4({ instructions: "x", tools }) });
      await expect(live.connect()).rejects.toThrow("(1007)");
    });
    expect(setups).toHaveLength(2);
  });
});
