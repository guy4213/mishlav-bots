import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module
import { ScribeStream, geminiOverlapJudge, createOverlap, checkOverlap, overlapResting, resetOverlapRest, OVERLAP_REST_MS } from "../src/overlap-judge.js";

/** A WebSocket stand-in: keeps what was sent, lets the test answer as Scribe would. */
class FakeWs {
  static last: FakeWs;
  readyState = 1;
  sent: Record<string, unknown>[] = [];
  listeners: Record<string, ((ev: unknown) => void)[]> = {};
  constructor(public url: string, public init: { headers: Record<string, string> }) {
    FakeWs.last = this;
  }
  addEventListener(type: string, fn: (ev: unknown) => void) {
    (this.listeners[type] ??= []).push(fn);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  emit(type: string, ev: unknown) {
    for (const fn of this.listeners[type] ?? []) fn(ev);
  }
  reply(msg: Record<string, unknown>) {
    this.emit("message", { data: JSON.stringify(msg) });
  }
}

const opened = () => {
  const logs: string[] = [];
  const s = new ScribeStream({ apiKey: "k", log: (t: string) => logs.push(t), WebSocketImpl: FakeWs });
  s.open();
  FakeWs.last.reply({ message_type: "session_started" });
  return { s, ws: FakeWs.last, logs };
};

describe("the caller's transcription over the bot (ElevenLabs Scribe v2 Realtime)", () => {
  it("connects for Hebrew at 8 kHz with manual commits, the key in a header", () => {
    const { s, ws } = opened();
    expect(ws.url).toMatch(/^wss:\/\/api\.elevenlabs\.io\/v1\/speech-to-text\/realtime\?/);
    const q = new URL(ws.url).searchParams;
    expect(q.get("model_id")).toBe("scribe_v2_realtime");
    expect(q.get("audio_format")).toBe("pcm_8000");
    expect(q.get("commit_strategy")).toBe("manual");
    expect(q.get("language_code")).toBe("he");
    expect(ws.init.headers["xi-api-key"]).toBe("k");
    expect(s.ready).toBe(true);
    s.close();
  });

  it("sends the audio in 100 ms chunks, commits (padded to 0.3 s) and gets back what was said", async () => {
    const { s, ws } = opened();
    s.begin();
    for (let i = 0; i < 6; i++) s.audio(new Int16Array(160).fill(100)); // 120 ms
    expect(ws.sent).toHaveLength(1); // one 100 ms chunk so far
    const text = s.finish();
    const commit = ws.sent.at(-1)!;
    expect(commit.commit).toBe(true);
    const samples = ws.sent.reduce((n, m) => n + Buffer.from(String(m.audio_base_64), "base64").length / 2, 0);
    expect(samples).toBe(2400); // 0.3 s: Scribe closes the session on less
    ws.reply({ message_type: "partial_transcript", text: "איזה" });
    ws.reply({ message_type: "committed_transcript", text: " איזה מלון? " });
    expect(await text).toBe("איזה מלון?");
    s.close();
  });

  it("passes on the words so far while the caller talks", () => {
    const { s, ws } = opened();
    const seen: string[] = [];
    s.onPartial = (t: string) => seen.push(t);
    ws.reply({ message_type: "partial_transcript", text: " איזה " });
    ws.reply({ message_type: "partial_transcript", text: "" });
    ws.reply({ message_type: "partial_transcript", text: "איזה מלון" });
    expect(seen).toEqual(["איזה", "איזה מלון"]);
    s.close();
  });

  it("no answer in time: null, and a late answer isn't taken for the next one", async () => {
    const { s, ws } = opened();
    s.begin();
    s.audio(new Int16Array(160));
    expect(await s.finish(30)).toBeNull();
    s.begin();
    s.audio(new Int16Array(160));
    const next = s.finish(500);
    ws.reply({ message_type: "committed_transcript", text: "ישן" }); // the first one's, late
    ws.reply({ message_type: "committed_transcript", text: "חדש" });
    expect(await next).toBe("חדש");
    s.close();
  });

  it("an error (a bad key, no quota) turns it off for the call, logged once; the line goes by length", async () => {
    const { s, ws, logs } = opened();
    s.begin();
    const text = s.finish();
    ws.reply({ message_type: "auth_error", error: "invalid api key" });
    expect(await text).toBeNull();
    expect(s.broken).toBe(true);
    expect(s.ready).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/auth_error/);
    s.close();
  });

  it("without an ElevenLabs key there is no judge: cut by length, as before", () => {
    expect(createOverlap({ elevenLabsKey: undefined, googleKey: "g" })).toBeNull();
    expect(createOverlap({ elevenLabsKey: "e", googleKey: "g" })).not.toBeNull();
  });
});

describe("the meaning of the caller's words over the bot (Gemini text)", () => {
  /** Gemini naming what it heard (a kind); the judge turns it into stop / continue. */
  const fake = (kind: string, seen: string[] = []) =>
    (async (_url: string, init: { body: string }) => {
      seen.push(JSON.parse(init.body).contents[0].parts[0].text);
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify({ kind }) }] } }] }) };
    }) as unknown as typeof fetch;

  it("asks with the bot's sentence and the caller's words, and returns the decision", async () => {
    const seen: string[] = [];
    const judge = geminiOverlapJudge({ apiKey: "g", fetchImpl: fake("question", seen) });
    expect(await judge({ botSaid: "יום העיון מתחיל בתשע", callerSaid: "איזה מלון?" })).toBe("stop");
    expect(seen[0]).toContain("«יום העיון מתחיל בתשע»");
    expect(seen[0]).toContain("«איזה מלון?»");
  });

  it("asks one model at a time: the second only when the first fails (a quota answer)", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string) => {
      asked.push(url.match(/models\/([^:]+)/)![1]);
      if (asked.length === 1) return { ok: false, status: 429, json: async () => ({}) };
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"kind":"ack"}' }] } }] }) };
    }) as unknown as typeof fetch;
    const judge = geminiOverlapJudge({ apiKey: "g", models: ["a", "b"], fetchImpl });
    expect(await judge({ botSaid: "", callerSaid: "כן" })).toBe("continue");
    expect(asked).toEqual(["a", "b"]);
    const once: string[] = [];
    const ok = geminiOverlapJudge({ apiKey: "g", models: ["a", "b"], fetchImpl: fake("question", once) });
    await ok({ botSaid: "", callerSaid: "מה?" });
    expect(once).toHaveLength(1); // the first answered: the second isn't asked
  });

  it("the first model slow (16.12: timeouts): the second is asked too after 1 s, and the first answer counts", async () => {
    const asked: string[] = [];
    const fetchImpl = (async (url: string, init: { signal: AbortSignal }) => {
      const m = url.match(/models\/([^:]+)/)![1];
      asked.push(m);
      const ms = m === "a" ? 5000 : 50;
      await new Promise((r, j) => {
        const t = setTimeout(r, ms);
        init.signal.addEventListener("abort", () => (clearTimeout(t), j(new Error("The operation was aborted due to timeout"))));
      });
      return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"kind":"question"}' }] } }] }) };
    }) as unknown as typeof fetch;
    const judge = geminiOverlapJudge({ apiKey: "g", models: ["a", "b"], hedgeMs: 100, timeoutMs: 1000, fetchImpl });
    const t0 = Date.now();
    expect(await judge({ botSaid: "", callerSaid: "איזה מלון?" })).toBe("stop");
    expect(Date.now() - t0).toBeLessThan(400);
    expect(asked).toEqual(["a", "b"]);
  });

  it("both fail: an error with both reasons", async () => {
    const fetchImpl = (async () => ({ ok: false, status: 503, json: async () => ({}) })) as unknown as typeof fetch;
    const judge = geminiOverlapJudge({ apiKey: "g", models: ["a", "b"], fetchImpl });
    await expect(judge({ botSaid: "", callerSaid: "כן" })).rejects.toThrow(/a: Gemini answered HTTP 503 \/ b: Gemini answered HTTP 503/);
  });

  it("listening and the bot's own echo go on; unclear words wait for the bot's end; a question, objection or request stops it", async () => {
    const decide = async (kind: string) => geminiOverlapJudge({ apiKey: "g", fetchImpl: fake(kind) })({ botSaid: "", callerSaid: "x" });
    for (const kind of ["ack", "echo"]) expect(await decide(kind)).toBe("continue");
    expect(await decide("unclear")).toBe("later");
    for (const kind of ["question", "objection", "request"]) expect(await decide(kind)).toBe("stop");
  });

  it("an answer that is neither: an error (the line goes by length)", async () => {
    const judge = geminiOverlapJudge({ apiKey: "g", fetchImpl: fake("maybe") });
    await expect(judge({ botSaid: "", callerSaid: "כן" })).rejects.toThrow(/no decision/);
  });
});

describe("the check when the line starts", () => {
  /** Answers as Scribe would: started, then an empty transcript for the silence. */
  class AutoWs extends FakeWs {
    constructor(url: string, init: { headers: Record<string, string> }) {
      super(url, init);
      setTimeout(() => this.reply({ message_type: "session_started" }), 5);
    }
    send(data: string) {
      super.send(data);
      if (JSON.parse(data).commit) setTimeout(() => this.reply({ message_type: "committed_transcript", text: "" }), 5);
    }
  }
  class BadKeyWs extends FakeWs {
    constructor(url: string, init: { headers: Record<string, string> }) {
      super(url, init);
      setTimeout(() => this.reply({ message_type: "auth_error", error: "invalid api key" }), 5);
    }
  }
  const stop = (async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"kind":"question"}' }] } }] }) })) as unknown as typeof fetch;

  it("logs ✓ when the transcription answers and the judge stops for a question", async () => {
    const logs: string[] = [];
    const ok = await checkOverlap({ elevenLabsKey: "k", googleKey: "g", log: (t: string) => logs.push(t), WebSocketImpl: AutoWs, fetchImpl: stop });
    expect(ok).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^✓ words over the bot judged by meaning/);
  });

  it("a bad key: one ⚠ line with ElevenLabs' reason", async () => {
    const logs: string[] = [];
    const ok = await checkOverlap({ elevenLabsKey: "k", googleKey: "g", log: (t: string) => logs.push(t), WebSocketImpl: BadKeyWs, fetchImpl: stop });
    expect(ok).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^⚠ words over the bot by length only: .*auth_error: invalid api key/);
  });

  it("no key: says it goes by length", async () => {
    const logs: string[] = [];
    expect(await checkOverlap({ elevenLabsKey: "", googleKey: "g", log: (t: string) => logs.push(t) })).toBe(false);
    expect(logs[0]).toMatch(/by length \(no ELEVENLABS_API_KEY\)/);
  });
});

describe("falling back to length by itself (as in 2.6), nobody touching anything (13.12)", () => {
  const failing = (async () => ({ ok: false, status: 429 })) as unknown as typeof fetch;
  const make = (t: { now: number }, extra: Record<string, unknown> = {}) => {
    const logs: string[] = [];
    const troubles: string[] = [];
    const o = createOverlap({
      elevenLabsKey: "e", googleKey: "g", WebSocketImpl: FakeWs, fetchImpl: failing, now: () => t.now,
      log: (x: string) => logs.push(x), onTrouble: (x: string) => troubles.push(x), ...extra,
    });
    return { o, logs, troubles };
  };

  it("turned off in the admins' settings: by length", () => {
    resetOverlapRest();
    expect(createOverlap({ elevenLabsKey: "e", googleKey: "g", judgeByMeaning: false })).toBeNull();
    expect(make({ now: 0 }, { longMs: 1500 }).o.longMs).toBe(1500);
  });

  it("the judge failing twice in a call: the rest of the call by length, the next calls too for 30 minutes, then again", async () => {
    resetOverlapRest();
    const t = { now: 1_000_000 };
    const { o, logs, troubles } = make(t);
    await expect(o.judge({ botSaid: "a", callerSaid: "b" })).rejects.toThrow();
    expect(o.off).toBe(false); // once may be a blip
    await expect(o.judge({ botSaid: "a", callerSaid: "b" })).rejects.toThrow();
    expect(o.off).toBe(true);
    expect(logs.at(-1)).toMatch(/rest of the call goes by length/);
    expect(troubles).toHaveLength(1);
    expect(overlapResting(t.now)).not.toBeNull();
    const next = make(t);
    expect(next.o).toBeNull();
    expect(next.logs[0]).toMatch(/by length for this call/);
    t.now += OVERLAP_REST_MS;
    expect(make(t).o).not.toBeNull(); // half an hour later: tried again
  });

  it("ElevenLabs failing (no credits, a bad key): the next calls by length for 30 minutes", () => {
    resetOverlapRest();
    const t = { now: 5_000_000 };
    const { o, troubles } = make(t);
    o.stream.open();
    FakeWs.last.reply({ message_type: "quota_exceeded", error: "no credits" });
    expect(o.stream.broken).toBe(true);
    expect(troubles[0]).toMatch(/ElevenLabs/);
    expect(make(t).o).toBeNull();
    resetOverlapRest();
  });
});
