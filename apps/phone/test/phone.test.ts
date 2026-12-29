import { EventEmitter } from "node:events";
import dgram from "node:dgram";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain JS module (apps/phone is not type-checked)
import { decodeG711, Downsampler, encodeG711, FRAME_SAMPLES } from "../src/audio.js";
// @ts-expect-error plain JS module
import { asksToSendLink, botNotHebrew, CallAgent, CUES, GENDER_TOOL, MEMORY_NOTE_TOKENS, heardPart, instructionProse, isHebrewOpening, labelled, notHebrew, readsInstructions, saysLabel, saysLinkSent } from "../src/call-agent.js";
// @ts-expect-error plain JS module
import { createDenoiser } from "../src/denoise.js";
// @ts-expect-error plain JS module
import { FixedLines, SAY_ANOTHER_DAY, SAY_LINK_SENDING, saidTheSentence } from "../src/fixed-lines.js";
// @ts-expect-error plain JS module
import { buildSetup, DEFAULT_PHONE_MODEL } from "../src/gemini-live.js";
// @ts-expect-error plain JS module
import { buildInstructions, findRepoRoot, knowledgeAppendix, loadToolDefinitions, render } from "../src/mishlav.js";
// @ts-expect-error plain JS module
import { dialable, maskNumber } from "../src/numbers.js";
// @ts-expect-error plain JS module
import { buildSdp, digestResponse, parseSdp, parseSip, pickCodec, SipUA } from "../src/sip.js";
import { missingPhoneEnv, phoneEnv } from "../src/line.js";
import { geminiTalkSummarizer } from "../src/talk-summary.js";

const ROOT = findRepoRoot();
const VARS = {
  first_name: "דנה",
  bot_name: "נועה",
  interested_day_id: "2027-05-17-hotel",
  current_datetime: "יום ראשון, 15 בנובמבר 2026, 10:00",
  customer_context: "הלקוח התעניין ביום העיון \"דיני עבודה ומס הכנסה\".",
  day_catalog: "- `2027-05-17-hotel` – דיני עבודה ומס הכנסה · מלון · 17.5.2027 · 09:00–16:00",
};

describe("modules load", () => {
  // line.js is not imported by the other tests: a syntax error there (a duplicate `gender`) took the line down
  it("every phone module loads (line.js too)", async () => {
    for (const m of ["line", "call-agent", "gemini-live", "mishlav", "sip", "rtp", "audio", "numbers"]) {
      await expect(import(`../src/${m}.js`)).resolves.toBeTruthy();
    }
  });
});

describe("audio", () => {
  it("G.711 round trip keeps the signal (A-law and μ-law)", () => {
    const pcm = new Int16Array(FRAME_SAMPLES).map((_, i) => Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / 8000)));
    for (const pt of [8, 0]) {
      const back = decodeG711(encodeG711(pcm, pt), pt);
      for (let i = 0; i < pcm.length; i++) expect(Math.abs(back[i] - pcm[i])).toBeLessThan(300);
    }
  });

  it("24 kHz -> 8 kHz gives a third of the samples", () => {
    const down = new Downsampler();
    expect(down.push(new Int16Array(2400)).length).toBe(800);
  });
});

describe("numbers", () => {
  it("dials in international format with +", () => {
    expect(dialable("050-123-4567")).toBe("+972501234567");
    expect(dialable("+972 0501234567")).toBe("+972501234567");
    expect(dialable("00972501234567")).toBe("+972501234567");
    expect(() => dialable("abc")).toThrow();
  });

  it("masks the middle of a number for the console", () => {
    expect(maskNumber("+972501234567")).toBe("+97250***4567");
  });
});

describe("sip", () => {
  it("parses a response with compact and list headers", () => {
    const raw = [
      "SIP/2.0 200 OK",
      "v: SIP/2.0/UDP 10.0.0.1:5060;branch=z9hG4bKabc;received=1.2.3.4;rport=4000",
      "Contact: <sip:a@1.2.3.4:4000>;expires=120, <sip:b@5.6.7.8>",
      "CSeq: 2 REGISTER",
      "Content-Length: 0",
      "",
      "",
    ].join("\r\n");
    const msg = parseSip(Buffer.from(raw));
    expect(msg.status).toBe(200);
    expect(msg.headers.get("via")[0]).toContain("received=1.2.3.4");
    expect(msg.headers.get("contact")).toHaveLength(2);
  });

  it("SDP round trip and codec choice", () => {
    const sdp = parseSdp(buildSdp({ ip: "1.2.3.4", port: 40002, payloadTypes: [0] }));
    expect(sdp).toEqual({ ip: "1.2.3.4", port: 40002, payloads: [0, 101] });
    expect(pickCodec([101, 0, 8])).toBe(0);
    expect(pickCodec([101])).toBeNull();
  });

  it("digest response (RFC 2617 example)", () => {
    const r = digestResponse({
      user: "Mufasa",
      password: "Circle Of Life",
      realm: "testrealm@host.com",
      nonce: "dcd98b7102dd2f0e8b11d0f600bfb0c093",
      method: "GET",
      uri: "/dir/index.html",
      qop: "auth",
      nc: "00000001",
      cnonce: "0a4f113b",
    });
    expect(r).toBe("6629fae49393a05397450978507c4ef1");
  });

  it("by IP address (Voicenter's outgoing calls): no REGISTER, the public address from an OPTIONS, then dials", async () => {
    // a fake provider: answers OPTIONS with our "public" address, refuses the INVITE (busy) - and records what came
    const server = dgram.createSocket("udp4");
    await new Promise<void>((r) => server.bind(0, "127.0.0.1", () => r()));
    const got: string[] = [];
    server.on("message", (buf, rinfo) => {
      const req = parseSip(buf);
      if (!req || req.status) return;
      got.push(buf.toString().split("\r\n")[0]);
      if (req.method === "ACK") return;
      const via = `${req.headers.get("via")[0]};received=203.0.113.5;rport=5555`;
      const status = req.method === "INVITE" ? "486 Busy Here" : "200 OK";
      const to = req.method === "INVITE" ? `${req.headers.get("to")[0]};tag=x1` : req.headers.get("to")[0];
      const head = [`SIP/2.0 ${status}`, `Via: ${via}`, `From: ${req.headers.get("from")[0]}`, `To: ${to}`, `Call-ID: ${req.headers.get("call-id")[0]}`, `CSeq: ${req.headers.get("cseq")[0]}`, "Content-Length: 0", "", ""];
      server.send(Buffer.from(head.join("\r\n")), rinfo.port, rinfo.address);
    });
    const ua = new SipUA({ server: "127.0.0.1", port: server.address().port, user: "0501234567", register: false });
    try {
      const info = await ua.start();
      expect(info).toMatchObject({ publicIp: "203.0.113.5", publicPort: 5555, answered: true, status: 200 });
      const call = ua.invite("0529876543", buildSdp({ ip: ua.publicIp, port: 40002 }));
      await expect(call.answered).rejects.toThrow("486");
      expect(got.some((l) => l.startsWith("REGISTER"))).toBe(false);
      expect(got[0]).toBe("OPTIONS sip:127.0.0.1 SIP/2.0");
      expect(got).toContain("INVITE sip:0529876543@127.0.0.1 SIP/2.0");
    } finally {
      await ua.stop();
      server.close();
    }
  });

  it("by IP address: no password needed, the number can stand in for the login", () => {
    const base = { GOOGLE_API_KEY: "k", TOOLS_SECRET: "s" };
    expect(missingPhoneEnv(phoneEnv({ ...base, SIP_REGISTER: "0", ZADARMA_NUMBER: "035551234" }, "/repo"))).toEqual([]);
    expect(missingPhoneEnv(phoneEnv({ ...base, SIP_REGISTER: "0" }, "/repo"))).toEqual(["ZADARMA_SIP_LOGIN or ZADARMA_NUMBER"]);
    expect(missingPhoneEnv(phoneEnv({ ...base, ZADARMA_SIP_LOGIN: "u" }, "/repo"))).toEqual(["ZADARMA_SIP_PASSWORD"]);
  });
});

describe("mishlav prompt", () => {
  it("renders every variable and appends the knowledge base", () => {
    const text = buildInstructions(ROOT, VARS);
    expect(text).not.toMatch(/\{\{/);
    expect(text).toContain("נועה – נציגה טלפונית של מכללת מישלב");
    expect(text).toContain("היי דנה");
    expect(text).toContain("# מאגר ידע");
    expect(text).not.toContain("\r");
  });

  it("knowledge block: the general knowledge only, without our TODO notes (days come from get_day_info)", () => {
    const k = knowledgeAppendix(ROOT);
    expect(k).toContain("מבנה ימי העיון");
    expect(k).not.toContain("## day_id"); // every turn bills the whole prompt: no copy of what the tool returns
    expect(k).not.toContain("TODO"); // notes for us, some with unconfirmed prices
    expect(k).not.toMatch(/\n{3,}/);
    // the day ids are in the prompt: the closed catalogue the server sends (day_catalog)
    expect(buildInstructions(ROOT, VARS)).toContain("`2027-05-17-hotel`");
  });

  it("long calls: the context is trimmed only far past a normal call, never down into the instructions (11.12)", () => {
    const setup = buildSetup({ instructions: "x", tools: [] });
    const { triggerTokens, slidingWindow } = setup.contextWindowCompression;
    // the instructions count toward the target and always stay: what is kept after a trim must hold them (their
    // characters are more than their tokens) and ~5 minutes of the call (25 audio tokens a second each way)
    expect(slidingWindow.targetTokens).toBeGreaterThan(buildInstructions(ROOT, VARS).length + 15_000);
    expect(triggerTokens).toBeGreaterThan(slidingWindow.targetTokens);
    // the summary goes in before the trim, and after a trim the next one can go again (call-agent.js)
    expect(MEMORY_NOTE_TOKENS).toBeLessThan(triggerTokens);
    expect(slidingWindow.targetTokens).toBeLessThan(MEMORY_NOTE_TOKENS * 0.9);
  });

  it("the call summary: the talk as לקוח / נציגה lines to a small Gemini text model, its items back", async () => {
    const asked: { url: string; body: { contents: { parts: { text: string }[] }[] } }[] = [];
    const fetchImpl = (async (url: string, init: RequestInit) => {
      asked.push({ url, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: ["א", "ב"] }) }] } }] }));
    }) as unknown as typeof fetch;
    const summarize = geminiTalkSummarizer({ apiKey: "k", models: ["m"], fetchImpl });
    expect(await summarize([{ who: "agent", text: "זה מתאים?" }, { who: "lead", text: "כן" }])).toEqual(["א", "ב"]);
    expect(asked[0]!.url).toContain("/models/m:generateContent");
    expect(asked[0]!.body.contents[0]!.parts[0]!.text).toContain("נציגה: זה מתאים?\nלקוח: כן");
  });

  it("an unknown variable is an error", () => {
    expect(() => render("{{nope}}", {})).toThrow(/nope/);
  });
});

describe("Gemini Live setup", () => {
  it("default model, the 5 tools as JSON Schema, Hebrew transcription", () => {
    const tools = loadToolDefinitions(ROOT);
    const setup = buildSetup({ instructions: "x", tools });
    expect(DEFAULT_PHONE_MODEL).toBe("gemini-3.1-flash-live-preview");
    expect(setup.model).toBe("models/gemini-3.1-flash-live-preview");
    const decls = setup.tools[0].functionDeclarations;
    expect(decls.map((d: { name: string }) => d.name)).toEqual(
      JSON.parse(readFileSync(join(ROOT, "config", "tools.json"), "utf8")).tools.map((t: { name: string }) => t.name),
    );
    expect(decls[0].parametersJsonSchema.type).toBe("object");
    expect(setup.inputAudioTranscription.languageCodes).toEqual(["he-IL"]);
  });

  it("manualVad: Gemini's own speech detection is off (the line sends activityStart / activityEnd)", () => {
    const manual = buildSetup({ instructions: "x", tools: [], manualVad: true });
    expect(manual.realtimeInputConfig).toEqual({ automaticActivityDetection: { disabled: true } });
    const own = buildSetup({ instructions: "x", tools: [] });
    expect(own.realtimeInputConfig.automaticActivityDetection.startOfSpeechSensitivity).toBe("START_SENSITIVITY_HIGH");
  });

  it("per model (Guy, 1.12): 3.8 is told to wait for the tools; Extended thinks low and its tools go as they come", () => {
    const tools = loadToolDefinitions(ROOT);
    const behaviors = (model: string) =>
      buildSetup({ model, instructions: "x", tools }).tools[0].functionDeclarations.map((d: { behavior?: string }) => d.behavior);
    expect(new Set(behaviors("gemini-3.1-flash-live-preview"))).toEqual(new Set([undefined])); // as it has been
    expect(new Set(behaviors("gemini-3.8-live"))).toEqual(new Set(["BLOCKING"]));
    expect(new Set(behaviors("gemini-3.8-live-extended-thinking"))).toEqual(new Set([undefined])); // it refuses BLOCKING
    const ext = buildSetup({ model: "gemini-3.8-live-extended-thinking", instructions: "x", tools: [] });
    expect(ext.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low" });
    expect(buildSetup({ model: "gemini-3.8-live", instructions: "x", tools: [] }).generationConfig.thinkingConfig).toBeUndefined();
  });
});

/** A fake Gemini session and tools server, to drive the call logic without the network. */
class FakeLive extends EventEmitter {
  ready = true;
  sent: string[] = [];
  toolResponses: unknown[] = [];
  connect = async () => {};
  sendText = (t: string) => this.sent.push(t);
  sendAudio = () => {};
  sendToolResponse = (r: unknown[]) => this.toolResponses.push(...r);
  close = () => {};
}

class FakeRtp extends EventEmitter {
  nextFrame: () => Int16Array | null = () => null;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("call agent", () => {
  it("opens with the cue when the callee stays silent", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 100 });
    agent.start(new FakeRtp());
    await wait(250);
    expect(live.sent).toEqual([CUES.open]);
    agent.end();
  });

  it("does not open when the callee said hello first", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 100 });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "הלו");
    await wait(250);
    expect(live.sent).toEqual([]);
    agent.end();
  });

  it("end_call: the tool result goes back as JSON text and the line drops after the goodbye", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const tools = {
      callTool: async (name: string) => {
        calls.push(name);
        return { ok: true, status: "ending", message_he: "..." };
      },
    };
    const agent = new CallAgent({ live, tools, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "completed" } }]);
    await wait(10);
    expect(calls).toEqual(["end_call"]);
    expect(live.toolResponses).toEqual([{ id: "1", name: "end_call", response: { output: JSON.stringify({ ok: true, status: "ending", message_he: "הוראה פנימית: ..." }) } }]);
    // the goodbye after the result: 0.3 s of audio at 24 kHz, played out frame by frame
    live.emit("audio", Buffer.alloc(24000 * 0.3 * 2, 1));
    live.emit("turnComplete");
    const player = setInterval(() => rtp.nextFrame(), 20);
    await wait(300);
    expect(reasons).toEqual([]); // still playing / grace
    await wait(1200);
    clearInterval(player);
    expect(reasons).toEqual(["end_call"]);
    agent.end();
  });

  it("end_call after a whole answer (the goodbye) since the caller spoke: its reply is not played", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "ending" }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("inputTranscript", "לא מתאים לי, ביי");
    live.emit("audio", Buffer.alloc(4800, 1)); // the goodbye
    live.emit("turnComplete");
    while (rtp.nextFrame()); // played out
    live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "not_interested" } }]);
    await wait(10);
    live.emit("audio", Buffer.alloc(4800, 1)); // the goodbye again: muted
    live.emit("outputTranscript", "בסדר גמור, יום נעים, להתראות!"); // ...and not written (it showed twice)
    expect(agent.queued).toBe(0);
    expect(agent.turnText).toBe("");
    await wait(1200);
    expect(reasons).toEqual(["end_call"]);
    agent.end();
  });

  it("end_call in the same turn as the words before it: the reply still plays", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "ending" }) }, openAfterSilenceMs: 0 });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "תעבירי אותי לנציג");
    live.emit("audio", Buffer.alloc(4800, 1)); // "אני מעבירה את הבקשה..." (no turnComplete yet)
    live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "completed" } }]);
    await wait(10);
    const before = agent.queued;
    live.emit("audio", Buffer.alloc(4800, 1)); // the goodbye
    live.emit("outputTranscript", "יום נעים, להתראות."); // its first word: not a label - it plays
    expect(agent.queued).toBeGreaterThan(before);
    agent.end();
  });

  it("a closing action hangs up after the goodbye even without end_call (S1-S3: 'יום טוב' and an open line)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent", closing: true }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    live.emit("outputTranscript", "הקישור נשלח בוואטסאפ. יום נעים, להתראות.");
    live.emit("audio", Buffer.alloc(4800, 1)); // "הקישור נשלח עכשיו בוואטסאפ. יום נעים, להתראות."
    live.emit("turnComplete");
    while (rtp.nextFrame()); // played out
    await wait(1000);
    expect(reasons).toEqual([]); // the customer still has a moment to say something
    await wait(1300);
    expect(reasons).toEqual(["closing"]);
    agent.end();
  });

  it("a closing action, then the bot goes on without a goodbye: the call goes on (9.12 22:41: dropped mid-call)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "accepted", closing: true }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "schedule_callback", args: { requested_time: "2026-12-14T10:15:00" } }]);
    await wait(10);
    live.emit("outputTranscript", "מעולה! מדובר ביום העיון במלון בנובמבר.");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete");
    while (rtp.nextFrame());
    await wait(2500);
    expect(reasons).toEqual([]);
    agent.end();
  });

  it("an action while the caller is still talking waits; they said more -> nothing runs (9.12: a link on 'אני רוצה קישור…')", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
    agent.benefitSaid = true; // the caller heard the benefit earlier in the call
    agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
    const rtp = new FakeRtp();
    agent.start(rtp);
    const voice = new Int16Array(160).fill(3000);
    const talk = async (frames: number) => {
      for (let i = 0; i < frames; i++) {
        rtp.emit("audio", voice);
        await wait(20);
      }
    };
    const talking = talk(10); // the caller starts...
    await wait(60);
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await talking;
    await talk(30); // ...and goes on 0.6 s
    await wait(900);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("caller_kept_talking");
    // a short end of the sentence and quiet: it runs
    const t2 = talk(3);
    await wait(10);
    live.emit("toolCall", [{ id: "2", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await t2;
    await wait(900);
    expect(calls).toEqual(["send_purchase_link"]);
    agent.end();
  });

  it("the benefit is no longer the bot's to say (Mishlav, 15.12): a link goes without it", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.askedPrivateOrCompany = true;
    agent.askedLinkOrRep = true;
    agent.talk.push({ who: "agent", text: "אז סיכמנו על יום העיון במלון במאי." });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "קישור");
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "2027-05-17-hotel", registration: "private" } }]);
    await wait(10);
    expect(calls).toEqual(["send_purchase_link"]);
    agent.end();
  });

  it("the company form before 'פרטי או דרך החברה?' was asked: held once, the bot asks it (13.12 11:18: 'אני משלם' heard as 'המעסיק משלם')", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, form_sent: true }) }, openAfterSilenceMs: 0 });
    agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
    agent.benefitSaid = true;
    agent.talk.push({ who: "agent", text: "יש בפברואר יום עיון בזום. זה מתאים?" });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "לא, ניר, אני זה דרך המעסיק, הוא משלם.");
    live.emit("turnComplete");
    live.emit("toolCall", [{ id: "1", name: "send_company_form", args: { day_id: "2027-02-21-zoom" } }]);
    await wait(10);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("who_pays_not_asked");
    // it asks, the caller answers, the right tool goes
    live.emit("audio", Buffer.alloc(480, 1));
    live.emit("outputTranscript", "ההרשמה תתבצע באופן פרטי או דרך החברה?");
    live.emit("turnComplete");
    live.emit("inputTranscript", "פרטי");
    live.emit("turnComplete");
    live.emit("toolCall", [{ id: "2", name: "send_purchase_link", args: { day_id: "2027-02-21-zoom", registration: "private" } }]);
    await wait(10);
    expect(calls).toEqual(["send_purchase_link"]);
    agent.end();
  });

  it("'פרטי או דרך החברה?' is held for only once a call: asked in other words, the link still goes the second time", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
    agent.benefitSaid = true;
    agent.start(new FakeRtp());
    const link = (id: string) => [{ id, name: "send_purchase_link", args: { day_id: "x", registration: "private" } }];
    live.emit("toolCall", link("1"));
    await wait(10);
    expect(calls).toEqual([]);
    live.emit("toolCall", link("2"));
    await wait(10);
    expect(calls).toEqual(["send_purchase_link"]);
    agent.end();
  });

  it("a day the bot never mentioned: held once, the bot checks it with the caller (13.12 11:18: 'פברואר' heard as 'פברואר וגם מאי במלון')", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, form_sent: true }) }, openAfterSilenceMs: 0 });
    agent.benefitSaid = true;
    agent.askedPrivateOrCompany = true;
    agent.talk.push({ who: "agent", text: "אז סיכמנו על יום העיון בזום בפברואר. יש עניין גם ביום עיון נוסף?" });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "אוקיי, אז תשלחי לי את פברואר, אני אירשם.");
    live.emit("turnComplete");
    const form = (id: string, more: string[]) => [{ id, name: "send_company_form", args: { day_id: "2027-02-21-zoom", more_day_ids: more } }];
    live.emit("toolCall", form("1", ["2027-05-17-hotel"]));
    await wait(10);
    expect(calls).toEqual([]);
    const held = JSON.stringify(live.toolResponses);
    expect(held).toContain("day_not_mentioned");
    expect(held).toContain("מאי במלון"); // what to check with the caller
    // February alone was said: it goes at once
    live.emit("toolCall", form("2", []));
    await wait(10);
    expect(calls).toEqual(["send_company_form"]);
    agent.end();
  });

  it("days the bot said go at once, in any form ('ביוני וביולי'); a day held once goes the second time", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
    agent.benefitSaid = true;
    agent.askedPrivateOrCompany = true;
    agent.talk.push({ who: "agent", text: "אז סיכמנו על ימי העיון ביוני וביולי. ככה משלימים את כל ההשתלמות השנתית." });
    agent.start(new FakeRtp());
    const link = (id: string, day: string, more: string[] = []) => [{ id, name: "send_purchase_link", args: { day_id: day, more_day_ids: more, registration: "private" } }];
    live.emit("toolCall", link("1", "2027-06-21-zoom", ["2027-07-20-zoom"]));
    await wait(10);
    expect(calls).toEqual(["send_purchase_link"]);
    live.emit("toolCall", link("2", "2027-09-21-zoom"));
    await wait(10);
    expect(calls).toHaveLength(1); // September never came up: held
    live.emit("toolCall", link("3", "2027-09-21-zoom"));
    await wait(10);
    expect(calls).toHaveLength(2); // the second time it goes
    agent.end();
  });

  it("a link right after the bot's own question, before the caller answered: not sent, the bot is told to wait (8.12 20:14)", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
    agent.benefitSaid = true; // the caller heard the benefit earlier in the call
    agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "בואי נלך גם על נובמבר");
    live.emit("turnComplete");
    live.emit("audio", Buffer.alloc(480, 1));
    live.emit("outputTranscript", "אז אתה רוצה להירשם גם ליוני וגם לנובמבר?");
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("not_answered_yet");
    // the caller answers: now it goes
    live.emit("turnComplete");
    live.emit("inputTranscript", "כן, פרטי");
    await wait(10);
    live.emit("toolCall", [{ id: "2", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    expect(calls).toEqual(["send_purchase_link"]);
    agent.end();
  });

  it("its question cut short by the caller's 'מה?' and the link in the same breath: not sent (15.12 12:19)", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.benefitSaid = true;
    agent.askedPrivateOrCompany = true;
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "פרטי");
    live.emit("turnComplete");
    live.emit("audio", Buffer.alloc(480, 1));
    live.emit("outputTranscript", "אפשר לשלוח קישור לרכישה בוואטסאפ, או שנציג יחזור להשלמת ההרשמה והתשלום. מה נוח יותר?");
    live.emit("inputTranscript", "מה?"); // over the question: not an answer to it
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("not_answered_yet");
    agent.end();
  });

  it("a private link before 'קישור או נציג?' was asked (15.12 12:24): held once, the bot asks it; after the answer it goes", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.benefitSaid = true;
    agent.askedPrivateOrCompany = true;
    agent.talk.push({ who: "agent", text: "אז סיכמנו על יום העיון במלון במאי." });
    agent.start(new FakeRtp());
    const link = (id: string) => [{ id, name: "send_purchase_link", args: { day_id: "2027-05-17-hotel", registration: "private" } }];
    live.emit("inputTranscript", "אמרתי פרטי, אני לא רוצה עוד יום");
    live.emit("toolCall", link("1"));
    await wait(10);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("link_or_rep_not_asked");
    live.emit("audio", Buffer.alloc(480, 1));
    live.emit("outputTranscript", "אפשר לשלוח קישור לרכישה בוואטסאפ, או שנציג יחזור להשלמת ההרשמה והתשלום. מה נוח יותר?");
    live.emit("turnComplete");
    live.emit("inputTranscript", "קישור");
    await wait(10);
    live.emit("toolCall", link("2"));
    await wait(10);
    expect(calls).toEqual(["send_purchase_link"]);
    agent.end();
  });

  it("'קישור או נציג?' started in the breath of the link, cut by the line before the '?' (15.12 12:23): not sent", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "sent" }) }, openAfterSilenceMs: 0 });
    agent.benefitSaid = true;
    agent.askedPrivateOrCompany = true;
    agent.askedLinkOrRep = true; // asked earlier in the call: still, this time it acts before the answer
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "אני פרטי");
    live.emit("turnComplete");
    live.emit("audio", Buffer.alloc(480, 1));
    live.emit("outputTranscript", "אפשר לשלוח קישור");
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("not_answered_yet");
    agent.end();
  });

  it("two questions in one answer (15.12 17:06): its voice stops after 'יום עיון נוסף?', the second isn't heard or written", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
    const lines: string[] = [];
    agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && lines.push(l.text));
    agent.start(new FakeRtp());
    const first = "אז סיכמנו על יום העיון בזום ביוני, תרצה להירשם ליום עיון נוסף?";
    const second = " ההרשמה תתבצע באופן פרטי או דרך החברה?";
    live.emit("audio", Buffer.alloc(first.length * 400, 1));
    live.emit("outputTranscript", first);
    live.emit("audio", Buffer.alloc(second.length * 400, 1));
    const before = agent.queued;
    live.emit("outputTranscript", second);
    expect(agent.queued).toBeLessThan(before); // its words after the question are taken off
    expect(agent.queued).toBeGreaterThan(before * 0.55); // the question itself stays
    live.emit("audio", Buffer.alloc(4800, 1)); // more of it: not played
    const after = agent.queued;
    expect(after).toBeLessThanOrEqual(before);
    live.emit("turnComplete");
    await wait(10);
    expect(lines).toEqual([first]);
    expect(agent.askedPrivateOrCompany).toBe(false); // not heard: still to be asked
    agent.end();
  });

  it("a callback time said back, then a goodbye (15.12 17:10): the goodbye isn't played and the line doesn't hang up", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({
      live,
      tools: { callTool: async () => ({ ok: true, status: "confirm_time", say_he: "רק לוודא – נציג יחזור מחר בארבע אחר הצהריים, נכון?", message_he: "עוד לא נרשם." }) },
      openAfterSilenceMs: 60_000,
    });
    const lines: string[] = [];
    agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && lines.push(l.text));
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "מחר בארבע");
    live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep", requested_time: "2026-12-16T16:00:00" } }]);
    await wait(10);
    expect(agent.confirmingTime).toBe(true);
    const ask = "רק לוודא – נציג יחזור מחר בארבע אחר הצהריים, נכון?";
    live.emit("audio", Buffer.alloc(ask.length * 400, 1));
    live.emit("outputTranscript", ask);
    live.emit("audio", Buffer.alloc(8000, 1));
    live.emit("outputTranscript", " יום נעים, להתראות.");
    live.emit("turnComplete");
    await wait(10);
    expect(lines).toEqual([ask]);
    expect(agent.closing).toBeFalsy(); // no hang-up: the caller hasn't answered
    // the caller answers: the next goodbye is the real one
    live.emit("inputTranscript", "כן");
    expect(agent.confirmingTime).toBe(false);
    agent.end();
  });

  it("a quiet line: \"are you there?\" only after 12 s, the goodbye 10 s after that (16.12: asked after a few seconds)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 10 });
    agent.start(new FakeRtp());
    await wait(100);
    expect(live.sent).toEqual([CUES.open]);
    agent.agentSpoke = true;
    agent.waitingSince = 0;
    const quiet = (ms: number) => {
      agent.quietSince = performance.now() - ms;
      agent.lastVoice = performance.now() - ms;
    };
    quiet(11_000);
    await wait(120);
    expect(live.sent).toEqual([CUES.open]); // 11 s: still waiting for the customer
    quiet(12_100);
    await wait(120);
    expect(live.sent).toEqual([CUES.open, CUES.silence]);
    agent.waitingSince = 0;
    quiet(9_000);
    await wait(120);
    expect(live.sent).toEqual([CUES.open, CUES.silence]);
    quiet(10_100);
    await wait(120);
    expect(live.sent).toEqual([CUES.open, CUES.silence, CUES.hangup]);
    agent.end();
  });

  it("the opening: a \"הלו\" over it (0.6-1.4 s) doesn't cut it, so the caller hears who calls (16.12 08:27)", () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    agent._open();
    expect(agent.inOpening).toBe(true);
    // the caller's voice in 20 ms frames: true once it is long enough to cut in
    const cutAt = (from: number) => {
      agent.seg = null;
      for (let t = 0; t <= 3000; t += 20) if (agent._leadTalking(from + t, true, 0.3)) return t;
      return -1;
    };
    const now = performance.now();
    expect(cutAt(now)).toBeGreaterThanOrEqual(1400); // "הלו" (0.6 s) and more: the opening goes on
    agent.inOpening = false;
    expect(cutAt(now + 10_000)).toBeLessThan(700); // later answers: 0.6 s as before
    agent.end();
  });

  describe("a callback time is checked against the caller's exact words (ElevenLabs, 16.12: '11 וחצי' heard as 1:30)", () => {
    const setup = (heardText: string | null, ready = true) => {
      const live = new FakeLive();
      const sent: Record<string, unknown>[] = [];
      let transcribed = 0;
      const stream = { ready, open() {}, close() {}, begin() {}, audio() {}, finish: async () => (transcribed++, heardText) };
      const agent = new CallAgent({
        live,
        tools: { callTool: async (_n: string, a: Record<string, unknown>) => (sent.push(a), { ok: true, status: "handed_to_rep" }) },
        openAfterSilenceMs: 60_000,
        overlap: { stream, judge: async () => "continue" },
      });
      agent.start(new FakeRtp());
      Object.assign(agent, { opened: true, agentSpoke: true });
      const lines: string[] = [];
      agent.on("line", (l: { text: string }) => lines.push(l.text));
      // the caller's answer, as Gemini got it
      agent.inFrames.push(new Int16Array(8000).fill(1000));
      agent._flushToAgent();
      return { live, agent, sent, lines, transcribed: () => transcribed };
    };
    const call = (name: string, args: Record<string, unknown>) => [{ id: String(Math.random()), name, args }];

    it("request_human with an hour: the caller's words go with it", async () => {
      const { live, agent, sent, lines } = setup("מחר באחת עשרה וחצי");
      live.emit("toolCall", call("request_human", { reason: "pay_via_rep", requested_time: "2026-12-17T13:30:00" }));
      await wait(20);
      expect(sent[0]).toMatchObject({ requested_time: "2026-12-17T13:30:00", exact_words: "מחר באחת עשרה וחצי" });
      expect(lines.some((t) => /exact words \(ElevenLabs, 1000ms of voice.*«מחר באחת עשרה וחצי»/.test(t))).toBe(true);
      agent.end();
    });

    it("schedule_callback too; asked again for the same words - not transcribed again", async () => {
      const { live, agent, sent, transcribed } = setup("ביום ראשון בעשר");
      live.emit("toolCall", call("schedule_callback", { requested_time: "2026-12-20T10:00:00" }));
      await wait(20);
      live.emit("toolCall", call("schedule_callback", { requested_time: "2026-12-20T10:00:00" }));
      await wait(20);
      expect(sent.map((a) => a.exact_words)).toEqual(["ביום ראשון בעשר", "ביום ראשון בעשר"]);
      expect(transcribed()).toBe(1);
      agent.end();
    });

    it("ElevenLabs gets the caller's raw voice, not the filtered one (16.12 09:59: the filter took the start of 'אחת עשרה')", async () => {
      const live = new FakeLive();
      const fed: number[] = [];
      const stream = { ready: true, open() {}, close() {}, begin() {}, audio: (f: Int16Array) => fed.push(...f), finish: async () => "אחת עשרה וחצי" };
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, overlap: { stream, judge: async () => "continue" } });
      agent.start(new FakeRtp());
      const silenced = Object.assign(new Int16Array(160), { raw: new Int16Array(160).fill(300) }); // filtered to silence
      agent.inFrames.push(silenced, new Int16Array(160).fill(2000));
      agent._flushToAgent();
      await agent._exactWords();
      expect(fed.slice(0, 160).every((v) => v === 300)).toBe(true);
      expect(fed.slice(160).every((v) => v === 2000)).toBe(true);
      agent.end();
    });

    it("no hour (asap), another tool, or no transcription: nothing added", async () => {
      const { live, agent, sent } = setup("לא משנה");
      live.emit("toolCall", call("request_human", { reason: "pay_via_rep", asap: true }));
      await wait(20);
      expect(sent[0]).not.toHaveProperty("exact_words");
      agent.end();
      const off = setup(null);
      off.live.emit("toolCall", call("request_human", { reason: "pay_via_rep", requested_time: "2026-12-17T11:30:00" }));
      await wait(20);
      expect(off.sent[0]).not.toHaveProperty("exact_words");
      expect(off.lines.some((t) => /no words from ElevenLabs \(not in time.*as the bot heard it/.test(t))).toBe(true);
      off.agent.end();
    });

    it("a new answer of the bot: what came before it isn't sent", async () => {
      const { live, agent, sent, lines } = setup("מחר באחת עשרה וחצי");
      live.emit("audio", Buffer.alloc(4800, 1)); // the bot answers something else
      live.emit("turnComplete");
      live.emit("toolCall", call("request_human", { reason: "pay_via_rep", requested_time: "2026-12-17T11:30:00" }));
      await wait(20);
      expect(sent[0]).not.toHaveProperty("exact_words");
      expect(lines.some((t) => /nothing heard since the bot spoke/.test(t))).toBe(true);
      agent.end();
    });
  });

  describe("Gemini ends its turn without a word after the caller's sentence (16.12 08:20: 8 s until \"הלו?\")", () => {
    const call = () => {
      const live = Object.assign(new FakeLive(), { activityStart() {}, activityEnd() {} });
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent" }) }, openAfterSilenceMs: 60_000, manualVad: true });
      agent.start(new FakeRtp());
      agent.opened = true;
      agent.agentSpoke = true;
      return { live, agent };
    };
    // the caller talked from `ms` ago until 500 ms ago, and the line ends their turn now
    const turn = (agent: CallAgent, ms: number) => {
      const now = performance.now();
      agent.inTurn = true;
      agent.turnStartAt = now - ms;
      agent.turnVoiceAt = now - 500;
      agent._turnEndIfQuiet(now);
    };

    it("a sentence, then an empty turn: told once to answer it", () => {
      const { live, agent } = call();
      turn(agent, 3000);
      live.emit("turnComplete");
      expect(live.sent).toEqual([CUES.lookReply]);
      live.emit("turnComplete");
      expect(live.sent).toEqual([CUES.lookReply]);
      agent.end();
    });

    it("no word, no tool and no turn end 3 s after it (08:31: 25 s until \"הלו\"): told once to answer it", () => {
      const { live, agent } = call();
      turn(agent, 3000);
      agent.leadReply!.at -= 2900;
      agent._watch(performance.now());
      expect(live.sent).toEqual([]); // 2.9 s: it may still be on its way
      agent.leadReply!.at -= 200;
      agent._watch(performance.now());
      expect(live.sent).toEqual([CUES.lookReply]);
      live.emit("turnComplete"); // its empty turn after all: not told again
      agent._watch(performance.now());
      expect(live.sent).toEqual([CUES.lookReply]);
      agent.end();
    });

    it("a short sound (a cough), an empty turn: left alone", () => {
      const { live, agent } = call();
      turn(agent, 900);
      live.emit("turnComplete");
      expect(live.sent).toEqual([]);
      agent.end();
    });

    it("it answered, or acted on it: no cue", async () => {
      const { live, agent } = call();
      turn(agent, 3000);
      live.emit("audio", Buffer.alloc(4800, 1));
      live.emit("turnComplete");
      expect(live.sent).toEqual([]);
      turn(agent, 3000);
      live.emit("toolCall", [{ id: "1", name: "get_day_info", args: {} }]);
      await wait(10);
      expect(live.sent).toEqual([]);
      agent.end();
    });

    it("the caller talks again, or the goodbye was said: no cue", () => {
      const { live, agent } = call();
      turn(agent, 3000);
      agent.inTurn = true;
      live.emit("turnComplete");
      expect(live.sent).toEqual([]);
      agent.inTurn = false;
      turn(agent, 3000);
      agent.closing = { spoke: true, doneAt: 0, voiced: 0 };
      live.emit("turnComplete");
      expect(live.sent).toEqual([]);
      agent.end();
    });
  });

  describe("Gemini ends its turn without a word after a tool's answer (15.12 20:08: 5 s until the caller's \"הלו\")", () => {
    const call = (body: Record<string, unknown>) => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => body }, openAfterSilenceMs: 60_000 });
      const notes: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "note" && notes.push(l.text));
      agent.start(new FakeRtp());
      return { live, agent, notes };
    };
    const confirm = { ok: true, status: "confirm_time", say_he: "רק לוודא – נציג יחזור מחר בשתים עשרה, נכון?", message_he: "עוד לא נרשם." };
    const ask = (live: FakeLive) => live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep", requested_time: "2026-12-16T12:00:00" } }]);

    it("its turn ends silent: told once to answer the caller", async () => {
      const { live, agent, notes } = call(confirm);
      ask(live);
      await wait(10);
      live.emit("turnHeld"); // the tool call's own turn end: only logged
      await wait(5);
      expect(live.sent).toEqual([]);
      live.emit("turnComplete"); // its answer: no word
      await wait(5);
      expect(live.sent).toEqual([CUES.answerTool]);
      live.emit("turnComplete"); // silent again: no second cue
      await wait(5);
      expect(live.sent).toEqual([CUES.answerTool]);
      expect(notes.some((n) => n.includes("told to answer the caller"))).toBe(true);
      agent.end();
    });

    it("it answered: no cue", async () => {
      const { live, agent } = call(confirm);
      ask(live);
      await wait(10);
      live.emit("audio", Buffer.alloc(4800, 1));
      live.emit("outputTranscript", confirm.say_he);
      live.emit("turnComplete");
      await wait(5);
      expect(live.sent).toEqual([]);
      agent.end();
    });

    it("a tool's answer that says to wait for the caller (waiting_for_time): no cue", async () => {
      const { live, agent } = call({ ok: true, status: "waiting_for_time", message_he: "עוד לא נרשם." });
      live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep" } }]);
      await wait(10);
      live.emit("turnComplete");
      await wait(5);
      expect(live.sent).toEqual([]);
      agent.end();
    });

    it("the caller is talking: no cue (Gemini answers them)", async () => {
      const { live, agent, notes } = call(confirm);
      ask(live);
      await wait(10);
      agent.inTurn = true;
      live.emit("turnComplete");
      await wait(5);
      expect(live.sent).toEqual([]);
      expect(notes.some((n) => n.includes("the caller is talking: no cue"))).toBe(true);
      agent.end();
    });

    it("end_call: no cue (the line hangs up)", async () => {
      const { live, agent } = call({ ok: true, status: "ended" });
      live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "completed" } }]);
      await wait(10);
      live.emit("turnComplete");
      await wait(5);
      expect(live.sent).not.toContain(CUES.answerTool);
      agent.end();
    });
  });

  it("instructionProse / readsInstructions: its instructions read out; not a quoted line it was told to say", () => {
    const prose = [
      instructionProse("הלקוח המשיך לדבר אחרי שהתחלת את הפעולה – לא בוצע כלום. להקשיב לכל מה שאמר ולהחליט מחדש לפיו."),
      instructionProse('לומר רק את ההטבה, במשפט אחד: "ורק לידיעה: מי שנרשם לשני ימי עיון ומעלה, בזום או במלון, מקבל הנחה של 500 ש"ח לקורס במישלב." – ולסיים איתו את התור.'),
      instructionProse("המועד מחוץ לשעות הפעילות (א׳–ה׳ 09:00–17:00). המועד הקרוב האפשרי: מחר ב-9:00. להציע אותו ללקוח."),
    ];
    expect(readsInstructions("הלקוח המשיך לדבר אחרי שהתחלת את הפעולה – לא בוצע", prose)).toBe(true);
    expect(readsInstructions("ורק לידיעה: מי שנרשם לשני ימי עיון ומעלה, בזום או במלון", prose)).toBe(false);
    expect(readsInstructions("המועד מחוץ לשעות הפעילות, אז נציג יוכל לחזור מחר בתשע", prose)).toBe(false);
    expect(readsInstructions("הלקוח המשיך", prose)).toBe(false); // too short to tell yet
  });

  it("instructions go to the bot labelled 'הוראה פנימית:'; the bot saying the label is caught on its first word (Guy, 15.12)", () => {
    expect(labelled({ ok: false, error: "x", message_he: "לא בוצע כלום." }).message_he).toBe("הוראה פנימית: לא בוצע כלום.");
    expect(labelled({ ok: true, say_he: "יום נעים" }).say_he).toBe("יום נעים"); // what it says isn't labelled
    expect(saysLabel("הוראה")).toBe(true);
    expect(saysLabel("הוראה פנימית: הלקוח")).toBe(true);
    expect(saysLabel("(הודעת מערכת: שקט")).toBe(true);
    expect(saysLabel("הו")).toBe(false); // not yet a word
    expect(saysLabel("הודעתי לנציג, הוא יחזור אליך")).toBe(false);
    expect(saysLabel("אין בעיה, הוראה פנימית")).toBe(false);
  });

  it("it starts reading an instruction with its label: cut on the first word", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: false, error: "x", message_he: "הלקוח המשיך לדבר." }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "find_study_day", args: {} }]);
    await wait(10);
    expect(JSON.stringify(live.toolResponses)).toContain("הוראה פנימית: הלקוח המשיך לדבר.");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "הוראה");
    expect(agent.queue).toHaveLength(0);
    live.emit("turnComplete");
    expect(live.sent).toEqual([CUES.readInstructions]);
    agent.end();
  });

  it("the answer right after a tool's: its voice waits for its first word - played if it isn't a label, at most 0.5 s", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "noted", message_he: "נרשם." }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "find_study_day", args: {} }]);
    await wait(10);
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queue).toHaveLength(0); // held
    live.emit("outputTranscript", "הו");
    expect(agent.queue).toHaveLength(0); // may still be "הוראה"
    live.emit("outputTranscript", "דעתי לנציג");
    expect(agent.queue.length).toBeGreaterThan(0); // not a label: plays
    live.emit("turnComplete");
    // no words come with it: it plays after 0.5 s anyway
    live.emit("toolCall", [{ id: "2", name: "find_study_day", args: {} }]);
    await wait(10);
    agent.queue = [];
    agent.queued = 0;
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queue).toHaveLength(0);
    await wait(650);
    expect(agent.queue.length).toBeGreaterThan(0);
    agent.end();
  });

  it("it reads a tool's instructions out to the caller (15.12 12:20): its voice stops and it is told to answer instead", async () => {
    const live = new FakeLive();
    const told = "הלקוח המשיך לדבר אחרי שהתחלת את הפעולה – לא בוצע כלום. להקשיב לכל מה שאמר ולהחליט מחדש לפיו.";
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: false, error: "x", message_he: told }) }, openAfterSilenceMs: 60_000 });
    const notes: string[] = [];
    agent.on("line", (l: { who: string; text: string }) => l.who === "note" && notes.push(l.text));
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "find_study_day", args: {} }]);
    await wait(10);
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "הלקוח המשיך לדבר אחרי שהתחלת את הפעולה – לא בוצע");
    expect(agent.queue).toHaveLength(0); // stopped at once
    live.emit("turnComplete");
    expect(live.sent).toEqual([CUES.readInstructions]);
    expect(notes.some((n) => n.includes("read its instructions out"))).toBe(true);
    // a normal answer after it plays
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "בסדר גמור, אז נמשיך עם ההרשמה ליום העיון בפברואר");
    expect(agent.queue.length).toBeGreaterThan(0);
    agent.end();
  });

  it("the company form right after 'פרטי או דרך החברה?', before the caller answered: not sent either", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (name: string) => (calls.push(name), { ok: true, status: "handed_to_rep" }) }, openAfterSilenceMs: 0 });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "נשמע טוב");
    live.emit("turnComplete");
    live.emit("audio", Buffer.alloc(480, 1));
    live.emit("outputTranscript", "ההרשמה היא באופן פרטי או דרך החברה?");
    live.emit("toolCall", [{ id: "1", name: "send_company_form", args: { day_id: "x" } }]);
    await wait(10);
    expect(calls).toEqual([]);
    expect(JSON.stringify(live.toolResponses)).toContain("not_answered_yet");
    agent.end();
  });

  it("the study-day list went out (wait_s): a quiet line is the customer looking at it - no silence check, no hang-up", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent", wait_s: 90 }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    agent.start(new FakeRtp());
    const before = performance.now();
    live.emit("toolCall", [{ id: "1", name: "send_catalog", args: {} }]);
    await wait(20);
    // the window: 90 s from the tool's answer (capped at 3 minutes whatever a tool says)
    expect(agent.lookingUntil - before).toBeGreaterThan(89_000);
    expect(agent.lookingUntil - before).toBeLessThan(91_000);
    expect(live.toolResponses).toHaveLength(1);
    expect(reasons).toEqual([]);
    agent.end();
  });

  it("a closing action: talk on the line after the goodbye doesn't hold it (a room with several people, 30.11)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, closing: true }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    live.emit("outputTranscript", "הקישור נשלח בוואטסאפ. יום נעים, להתראות.");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete");
    while (rtp.nextFrame());
    await wait(100);
    const voice = new Int16Array(160).fill(3000);
    for (let i = 0; i < 100; i++) rtp.emit("audio", voice); // 2 s of talk in the room
    await wait(2300);
    expect(reasons).toEqual(["closing"]);
    agent.end();
  });

  it("a question after the goodbye: the line holds, the bot answers once, then it drops (Guy, 9.12)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, closing: true }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "send_company_form", args: { day_id: "x" } }]);
    await wait(10);
    live.emit("outputTranscript", "טופס הרישום לחברות נשלח בוואטסאפ. יום נעים, להתראות.");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete");
    while (rtp.nextFrame());
    await wait(600); // past the echo tail
    const voice = new Int16Array(160).fill(3000);
    for (let i = 0; i < 60; i++) {
      rtp.emit("audio", voice); // "רגע, מה צריך למלא בטופס?" (1.2 s)
      await wait(20);
    }
    await wait(2500);
    expect(reasons).toEqual([]); // not dropped while it should answer
    live.emit("outputTranscript", "פרטי החברה ופרטי המשתתף. יום נעים, להתראות.");
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queued).toBeGreaterThan(0); // played
    live.emit("turnComplete");
    while (rtp.nextFrame());
    await wait(2300);
    expect(reasons).toEqual(["closing"]);
    agent.end();
  });

  it("unknown from the name: neutral to the end, the bot can't change it (Guy, 16.12: 'עדן' was made a man)", async () => {
    const live = new FakeLive();
    const rules = { male: { reminder: "זכר", rules: "כללי זכר" }, female: { reminder: "נקבה", rules: "כללי נקבה" } };
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (n: string) => (calls.push(n), { ok: true }) }, openAfterSilenceMs: 60_000, genderReminder: "לא ידוע", gender: "unknown", genderRules: rules });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "אני מסתכל ברשימה");
    live.emit("toolCall", [{ id: "1", name: GENDER_TOOL.name, args: { gender: "male" } }]);
    await wait(10);
    const first = JSON.parse((live.toolResponses.at(-1) as { response: { output: string } }).response.output);
    expect(first).toMatchObject({ ok: false, error: "gender_stays_neutral" });
    expect(agent.gender).toBe("unknown");
    expect(calls).toEqual([]); // the line's own tool: not the tools server
    agent.end();
  });

  it("known from the name: one word in the other gender doesn't change it; the caller saying it again in a later turn does (15.12, ענת)", async () => {
    const live = new FakeLive();
    const rules = { male: { reminder: "זכר", rules: "כללי זכר" }, female: { reminder: "נקבה", rules: "כללי נקבה" } };
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, genderReminder: "נקבה", gender: "female", genderRules: rules });
    agent.start(new FakeRtp());
    const last = () => JSON.parse((live.toolResponses.at(-1) as { response: { output: string } }).response.output);
    live.emit("inputTranscript", "אני לא מצטרף, אני אקח אחד בזום");
    live.emit("toolCall", [{ id: "1", name: GENDER_TOOL.name, args: { gender: "male" } }]);
    await wait(10);
    expect(last()).toMatchObject({ ok: false, error: "gender_not_sure", customer_gender_he: "הוראה פנימית: נקבה" });
    // the same turn again: still not
    live.emit("toolCall", [{ id: "2", name: GENDER_TOOL.name, args: { gender: "male" } }]);
    await wait(10);
    expect(last()).toMatchObject({ error: "gender_not_sure" });
    // the bot answers, the caller speaks of himself as a man again: changed
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "בשמחה, איזה חודש?");
    live.emit("turnComplete");
    live.emit("inputTranscript", "אני מעדיף בפברואר");
    live.emit("toolCall", [{ id: "3", name: GENDER_TOOL.name, args: { gender: "male" } }]);
    await wait(10);
    expect(last()).toMatchObject({ ok: true, status: "set", customer_gender_he: "הוראה פנימית: זכר" });
    agent.end();
  });

  // 11.12 (מיכל, 19:10): 2:40 into the call the context reached the trim and the whole conversation was dropped -
  // the bot said its opening again. Near the trim the line reminds it what happened, from what it knows itself.
  it("the context nears the trim: one reminder of what happened, from the line's own facts; again only after a trim", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, gender: "female", memoryNoteTokens: 1000 });
    agent.start(new FakeRtp());
    agent.sentLinks.add("catalog");
    live.emit("outputTranscript", 'אז סיכמנו על יום העיון בזום בפברואר, ויום העיון הפרונטלי בנובמבר. ככה את משלימה את כל ההשתלמות השנתית. ההרשמה תתבצע באופן פרטי או דרך החברה?');
    live.emit("turnComplete");
    await wait(10);
    live.emit("usage", { promptTokenCount: 850 });
    await wait(10);
    expect(live.sent).toEqual([]); // far from the trim
    live.emit("usage", { promptTokenCount: 1200 });
    await wait(20);
    expect(live.sent).toHaveLength(1);
    const note = live.sent[0]!;
    expect(note).toContain("לא לפתוח מחדש");
    expect(note).toContain("הלקוח: אישה");
    expect(note).toContain("רשימת ימי העיון נשלחה");
    expect(note).toContain("סוכם על: יום העיון בזום בפברואר, ויום העיון הפרונטלי בנובמבר");
    expect(note).toContain('"פרטי או דרך החברה?"');
    live.emit("usage", { promptTokenCount: 1300 });
    await wait(20);
    expect(live.sent).toHaveLength(1); // once, not every turn
    agent.end();
  });

  it("a tool turn's usage counts the context twice (16.12 16:35: 18,361 -> 37,642): no summary, the log says so", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, memoryNoteTokens: 30000 });
    agent.start(new FakeRtp());
    const lines: string[] = [];
    agent.on("line", (l: { text: string }) => lines.push(l.text));
    live.emit("usage", { promptTokenCount: 18361 });
    live.emit("usage", { promptTokenCount: 37642 });
    await wait(10);
    expect(live.sent).toEqual([]); // the context is ~18,800, far from the trim
    expect(agent.contextTokens).toBe(18821);
    expect(lines.some((t) => /billed 37642 for 2 generations/.test(t))).toBe(true);
    live.emit("usage", { promptTokenCount: 57000 }); // three generations
    await wait(10);
    expect(agent.contextTokens).toBe(19000);
    expect(live.sent).toEqual([]);
    agent.end();
  });

  it("near the trim: a summary of the whole talk goes in too; after a trim, the next time again; a failed summary -> the facts alone", async () => {
    const live = new FakeLive();
    const seen: { who: string; text: string }[][] = [];
    let fail = false;
    const summarize = async (lines: { who: string; text: string }[]) => {
      seen.push(lines);
      if (fail) throw new Error("down");
      return ["הלקוחה רוצה זום בפברואר", "מחכים לתשובה על יום נוסף"];
    };
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, memoryNoteTokens: 1000, summarize });
    agent.start(new FakeRtp());
    live.emit("outputTranscript", "יש בפברואר יום עיון בזום. זה מתאים?");
    live.emit("turnComplete");
    live.emit("usage", { promptTokenCount: 1100 });
    await wait(30);
    expect(seen[0]!.map((l) => l.who)).toEqual(["agent"]);
    expect(live.sent[0]).toContain("- הלקוחה רוצה זום בפברואר");
    expect(live.sent[0]).toContain("לא לומר ללקוח שקיבלת סיכום");
    expect(live.sent[0]).not.toContain("סוכם על:"); // the summary has the days: not the line's older line
    live.emit("usage", { promptTokenCount: 800 }); // trimmed
    fail = true;
    live.emit("usage", { promptTokenCount: 1050 }); // near it again
    await wait(30);
    expect(seen).toHaveLength(2);
    expect(live.sent).toHaveLength(2);
    expect(live.sent[1]).toContain("הפתיחה כבר נאמרה");
    expect(live.sent[1]).not.toContain("מהשיחה עד עכשיו");
    agent.end();
  });

  it("a very long call: the bot offers a rep (one who wants to go on goes on); later it ends it with a rep, before the line drops", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, wrapUpMs: 100, finalMs: 400 });
    agent.start(new FakeRtp());
    await wait(250);
    expect(live.sent).toEqual([CUES.wrapUp]);
    expect(CUES.wrapUp).toContain("רוצה להמשיך – להמשיך איתו כרגיל");
    await wait(300);
    expect(live.sent).toEqual([CUES.wrapUp, CUES.finalWrap]);
    agent.end();
  });

  it("ending the call on the caller's word is checked with them once, then it runs (30.11: a misheard 'wrong number')", async () => {
    const live = new FakeLive();
    const ran: string[] = [];
    const lines: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (n: string) => (ran.push(n), { ok: true, status: "ending" }) }, openAfterSilenceMs: 60_000 });
    agent.on("line", (l: { text: string }) => lines.push(l.text));
    agent.start(new FakeRtp());
    const call = async (args: Record<string, unknown>) => {
      live.toolResponses.length = 0;
      live.emit("toolCall", [{ id: String(Math.random()), name: "end_call", args }]);
      await wait(20);
      return JSON.parse((live.toolResponses[0] as { response: { output: string } }).response.output);
    };
    const first = await call({ reason: "not_interested", customer_said: "לא מעוניין" });
    expect(first).toMatchObject({ ok: false, error: "confirm_first" });
    expect(first.message_he).toContain('"רק לוודא – אין עניין כרגע?"');
    expect(ran).toEqual([]);
    expect(lines).toContain("הבוט הבין: «לא מעוניין»");
    expect(await call({ reason: "not_interested", customer_said: "כן, אין עניין" })).toMatchObject({ ok: true }); // confirmed: it ends
    expect(ran).toEqual(["end_call"]);
    agent.end();
  });

  it("an action without what the bot understood is noted, and still runs", async () => {
    const live = new FakeLive();
    const lines: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "noted" }) }, openAfterSilenceMs: 60_000 });
    agent.on("line", (l: { text: string }) => lines.push(l.text));
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "schedule_callback", args: { in_minutes: 10 } }]);
    await wait(20);
    expect(lines).toContain("הבוט לא כתב מה הבין");
    expect(lines.some((t) => t.startsWith("schedule_callback("))).toBe(true);
    agent.end();
  });

  describe("the caller's transcript holds no action: the bot acts on what it understood (13.12)", () => {
    const run = async (heard: string, call: { name: string; args: Record<string, unknown> }) => {
      const live = new FakeLive();
      const ran: string[] = [];
      const agent = new CallAgent({ live, tools: { callTool: async (n: string) => (ran.push(n), { ok: true, status: "ending" }) }, openAfterSilenceMs: 60_000 });
      agent.start(new FakeRtp());
      live.emit("inputTranscript", heard);
      live.emit("toolCall", [{ id: "1", ...call }]);
      await wait(20);
      agent.end();
      return { ran, answer: JSON.parse((live.toolResponses[0] as { response: { output: string } }).response.output) };
    };

    it("words that came through as another language: the action runs (the transcript misheard, the bot didn't)", async () => {
      // 13.12 11:25: "C'est pas la même chose" was transcribed; 3 days of "באופן פרטי" held as «reparti», «Eh, frati»
      expect((await run("C'est pas la même chose.", { name: "schedule_callback", args: { in_minutes: 60 } })).ran).toEqual(["schedule_callback"]);
      expect((await run("Eh, frati", { name: "request_human", args: { reason: "wants_human" } })).ran).toEqual(["request_human"]);
    });

    it("Hebrew, a short word, voicemail: run as before; ending on the caller's word is checked with them first", async () => {
      expect((await run("כן", { name: "schedule_callback", args: { in_minutes: 10 } })).ran).toEqual(["schedule_callback"]);
      expect((await run("The number you have dialed is not available", { name: "end_call", args: { reason: "voicemail" } })).ran).toEqual(["end_call"]);
      const wrong = await run("טעות במספר, אין פה עדן", { name: "end_call", args: { reason: "wrong_number" } });
      expect(wrong.ran).toEqual([]);
      expect(wrong.answer).toMatchObject({ ok: false, error: "confirm_first" });
      expect(wrong.answer.message_he).toContain('"רק לוודא – הגעתי למספר הלא נכון?"');
    });

    it("notHebrew: another script or Latin letters; too few letters is not judged", () => {
      expect(notHebrew("यह लो, वह नहीं है")).toBe(true);
      expect(notHebrew("Good morning. Mo ko e?")).toBe(true);
      expect(notHebrew("לא, בסדר")).toBe(false);
      expect(notHebrew("da")).toBe(false);
      expect(notHebrew("אוקיי, send me the link")).toBe(true);
    });
  });

  it("the closing sentence played but its transcript lost the goodbye: still the goodbye - no second one (17.12 23:56)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "handed_to_rep", closing: true, say_he: "מעולה, נרשם. יום נעים, להתראות." }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep", requested_time: "2026-12-23T12:15:00" } }]);
    await wait(10);
    live.emit("outputTranscript", "מעולה, נרשם.");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete");
    while (rtp.nextFrame());
    await wait(2500);
    expect(reasons).toEqual(["closing"]);
    agent.end();
  });

  describe("a booked time's closing not heard: no hang-up, the time is said back (Guy, 17.12)", () => {
    const CONFIRM = "רק לוודא – נציג יחזור ביום שני בשתים עשרה וחצי בצהריים, נכון?";
    const booked = async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "handed_to_rep", closing: true, confirm_he: CONFIRM }) }, openAfterSilenceMs: 0 });
      const reasons: string[] = [];
      agent.on("hangup", (r: string) => reasons.push(r));
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep", requested_time: "2026-12-21T12:30:00" } }]);
      await wait(10);
      return { live, agent, rtp, reasons };
    };
    const voice = new Int16Array(160).fill(3000);

    it("'מה?' (0.4 s) after the closing: the line holds and the bot says the time back", async () => {
      const { live, agent, rtp, reasons } = await booked();
      live.emit("outputTranscript", "מעולה, נציג יחזור ביום שני בשתים עשרה וחצי בצהריים, כמו שסיכמנו. יום נעים, להתראות.");
      live.emit("audio", Buffer.alloc(4800, 1));
      live.emit("turnComplete");
      while (rtp.nextFrame());
      await wait(600); // past the echo tail
      for (let i = 0; i < 20; i++) {
        rtp.emit("audio", voice); // "מה? לא שמעתי"
        await wait(20);
      }
      await wait(2500);
      expect(reasons).toEqual([]);
      expect(live.sent.at(-1)).toContain(CONFIRM);
      agent.end();
    });

    it("a closing without a time (the link): a short word after it still drops the line", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent", closing: true }) }, openAfterSilenceMs: 0 });
      const reasons: string[] = [];
      agent.on("hangup", (r: string) => reasons.push(r));
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
      await wait(10);
      live.emit("outputTranscript", "הקישור נשלח בוואטסאפ. יום נעים, להתראות.");
      live.emit("audio", Buffer.alloc(4800, 1));
      live.emit("turnComplete");
      while (rtp.nextFrame());
      await wait(600);
      for (let i = 0; i < 20; i++) {
        rtp.emit("audio", voice);
        await wait(20);
      }
      await wait(2500);
      expect(reasons).toEqual(["closing"]);
      agent.end();
    });
  });

  it("after the goodbye, its reply to a short word isn't played (it asked 'יש משהו נוסף?', 26.11 18:02)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent", closing: true }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "x", registration: "private" } }]);
    await wait(10);
    live.emit("outputTranscript", "הקישור נשלח בוואטסאפ. יום נעים, להתראות.");
    live.emit("audio", Buffer.alloc(4800, 1)); // "הקישור נשלח בוואטסאפ. יום נעים, להתראות."
    live.emit("turnComplete");
    while (rtp.nextFrame());
    await wait(100); // the goodbye is over
    const voice = new Int16Array(160).fill(3000);
    for (let i = 0; i < 20; i++) rtp.emit("audio", voice); // "תודה" (0.4 s)
    live.emit("outputTranscript", "יש משהו נוסף שאוכל לעזור בו?");
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queued).toBe(0); // not played
    live.emit("turnComplete");
    await wait(2300);
    expect(reasons).toEqual(["closing"]); // and the line drops
    agent.end();
  });

  it("the bot explains the link and asks 'אפשר לשלוח?': no nudge - it waits for the answer (26.11 18:01)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    live.emit("outputTranscript", "בדיוק, התשלום נעשה בקישור מאובטח שאני שולחת בוואטסאפ, אין צורך להקריא לי פרטים. אפשר לשלוח לך את הקישור?");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete");
    await wait(80);
    expect(live.sent).toEqual([]);
    expect(asksToSendLink("מעולה, שולחת לך קישור עכשיו. משהו נוסף שאוכל לעזור בו?")).toBe(false); // that one IS nudged
    agent.end();
  });

  it("end_call right after the fixed goodbye in the same turn: the goodbye is not said twice (English removal call)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "ending" }) }, openAfterSilenceMs: 0 });
    agent.start(new FakeRtp());
    live.emit("inputTranscript", "Please remove me from your list");
    live.emit("outputTranscript", "בסדר, המספר הוסר מהרשימה. יום נעים, להתראות!");
    live.emit("audio", Buffer.alloc(4800, 1)); // no turnComplete yet
    live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "do_not_call" } }]);
    await wait(10);
    const before = agent.queued;
    live.emit("audio", Buffer.alloc(4800, 1)); // the same sentence again: muted
    expect(agent.queued).toBe(before);
    agent.end();
  });

  it("the fixed goodbye without end_call still hangs up, once (R2: the goodbye 4 times)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("inputTranscript", "לא תודה, יצאתי לפנסיה");
    live.emit("outputTranscript", "בסדר גמור, יום נעים, להתראות!");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete"); // and no end_call
    while (rtp.nextFrame());
    await wait(2300);
    expect(reasons).toEqual(["closing"]);
    expect(live.sent).toEqual([CUES.open]); // no silence check that makes it say goodbye again
    agent.end();
  });

  it("a server update (the WhatsApp link went out) waits until the bot finished answering the tool, then reaches it", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sending" }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "d", registration: "private" } }]);
    await wait(10);
    live.emit("outputTranscript", "אני שולחת לך עכשיו את הקישור בוואטסאפ, רק רגע.");
    live.emit("audio", Buffer.alloc(4800, 1)); // the bot is saying it
    agent.notify("(הודעת מערכת: הקישור נשלח)");
    await wait(80);
    expect(live.sent).toEqual([]); // not mid-sentence: that would cut it off
    live.emit("turnComplete");
    await wait(80);
    expect(live.sent).toEqual(["(הודעת מערכת: הקישור נשלח)"]);
    agent.end();
  });

  it("botNotHebrew: an English answer; not an email, a web address or one English word in Hebrew", () => {
    expect(botNotHebrew("I'm still here whenever")).toBe(true);
    expect(botNotHebrew("Okay")).toBe(false); // too short to tell
    expect(botNotHebrew("שולחים למייל edena@mishlav.co.il")).toBe(false);
    expect(botNotHebrew("דיני עבודה + AI ובקרות שכר, בזום Zoom")).toBe(false);
  });

  it("an answer in English (5.12, on 3.8): its voice stops, the rest is dropped, and it is asked again in Hebrew", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
    const notes: string[] = [];
    const lines: string[] = [];
    agent.on("line", (l: { who: string; text: string }) => (l.who === "note" ? notes : lines).push(l.text));
    const rtp = new FakeRtp();
    agent.start(rtp);
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "I'm still here whenever you're ready");
    expect(agent.queue).toHaveLength(0); // stopped at once
    expect(live.sent).toEqual([]); // not while Gemini is still sending it
    live.emit("audio", Buffer.alloc(4800, 1)); // the rest of it: dropped
    live.emit("outputTranscript", " to let me know which date you prefer.");
    expect(agent.queue).toHaveLength(0);
    live.emit("turnComplete");
    expect(live.sent).toEqual([CUES.notHebrew]);
    expect(lines.join(" ")).not.toContain("still here"); // not in the transcript; in the log
    expect(notes.some((n) => n.includes("not in Hebrew"))).toBe(true);
    // the answer in Hebrew plays as usual
    live.emit("outputTranscript", "אני עדיין כאן, מחכה שתגיד לי איזה יום מתאים.");
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queue.length).toBeGreaterThan(0);
    live.emit("turnComplete");
    expect(live.sent).toHaveLength(1);
    agent.end();
  });

  it("the caller's words came through far longer than they spoke: the answer plays anyway (13.12: a quiet voice was counted short)", async () => {
    const run = async (voiceFrames: number) => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      for (let i = 0; i < voiceFrames; i++) rtp.emit("audio", new Int16Array(160).fill(3000));
      live.emit("inputTranscript", "אני לא יודע. מה זה? אני אסתכל בגוגל עליו.");
      live.emit("outputTranscript", "מתי נוח שנחזור?");
      live.emit("audio", Buffer.alloc(4800, 1));
      const played = agent.queue.length > 0;
      live.emit("turnComplete");
      agent.end();
      return { played, sent: live.sent };
    };
    expect(await run(50)).toEqual({ played: true, sent: [] }); // 1 s of voice: not cut, no "סליחה, לא שמעתי"
    expect(await run(150)).toEqual({ played: true, sent: [] });
  });

  it("it says it sends the link but calls no tool (26.11): it is told nothing went, once", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    const say = (text: string) => {
      live.emit("outputTranscript", text);
      live.emit("audio", Buffer.alloc(4800, 1));
      live.emit("turnComplete");
    };
    say("מעולה, שולחת לך קישור עכשיו. משהו נוסף שאוכל לעזור בו?");
    await wait(80);
    expect(live.sent).toEqual([CUES.linkNotSent]);
    say("שולחת לך קישור עכשיו."); // once is enough
    await wait(80);
    expect(live.sent).toHaveLength(1);
    agent.end();
  });

  it("no nudge when the tool was called, or for the question 'לשלוח לך קישור?'", async () => {
    expect(saysLinkSent("לשלוח לך קישור להרשמה?")).toBe(false);
    expect(saysLinkSent("רוצה שאשלח לך קישור?")).toBe(false);
    expect(saysLinkSent("הקישור נשלח אליך בוואטסאפ.")).toBe(true);
    expect(saysLinkSent("אני שולחת לך עכשיו את הקישור בוואטסאפ, רק רגע.")).toBe(true);
    expect(saysLinkSent("אני שולחת עכשיו את הקישור בוואטסאפ, רק רגע.")).toBe(true); // the fixed sentence, without "לך"
    // explaining how paying works is no claim (it sent a link nobody agreed to, 26.11 18:49)
    expect(saysLinkSent("התשלום נעשה בקישור מאובטח שאני שולחת, לא ישירות דרכי. מתי נוח שנציג יחזור אליך?")).toBe(false);
    expect(saysLinkSent("בדיוק, התשלום נעשה בקישור מאובטח שאני שולחת בוואטסאפ.")).toBe(false);
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sending" }) }, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "d", registration: "private" } }]);
    await wait(10);
    live.emit("outputTranscript", "אני שולחת לך עכשיו את הקישור בוואטסאפ, רק רגע.");
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("turnComplete");
    await wait(80);
    expect(live.sent).toEqual([]);
    agent.end();
  });

  it("no word from Gemini 3 s after a tool's answer, its turn still open: told to answer the caller, once (16.12 15:53)", async () => {
    const live = new FakeLive();
    const tools = { callTool: async () => ({ ok: true, status: "alternative", say_he: "נציג יכול לחזור מחר בעשר בבוקר, זה מתאים?", message_he: "x" }) };
    const agent = new CallAgent({ live, tools, openAfterSilenceMs: 60_000 });
    agent.start(new FakeRtp());
    Object.assign(agent, { opened: true, agentSpoke: true });
    const lines: string[] = [];
    agent.on("line", (l: { text: string }) => lines.push(l.text));
    live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep", requested_time: "2026-12-17T10:00:00" } }]);
    await wait(20);
    const before = live.sent.length;
    await wait(3300);
    expect(lines.some((t) => /no word yet: told to answer the caller/.test(t))).toBe(true);
    expect(live.sent.length).toBe(before + 1);
    await wait(1200);
    expect(live.sent.length).toBe(before + 1); // once
    agent.end();
  });

  it("a rep asked for today: the line says 'נציג חוזר רק מיום העסקים הבא…' at once, Gemini only waits (16.12 15:53: 18 s)", async () => {
    const live = new FakeLive();
    const clip = new Int16Array(8000 * 3).fill(2000);
    const tools = { callTool: async () => ({ ok: true, status: "ask_another_day", say_he: SAY_ANOTHER_DAY, message_he: "x" }) };
    const agent = new CallAgent({ live, tools, openAfterSilenceMs: 60_000, anotherDay: () => clip });
    agent.start(new FakeRtp());
    const lines: { who: string; text: string }[] = [];
    agent.on("line", (l: { who: string; text: string }) => lines.push(l));
    live.emit("toolCall", [{ id: "1", name: "request_human", args: { reason: "pay_via_rep", in_minutes: 10 } }]);
    await wait(20);
    expect(agent.queued).toBe(clip.length); // playing now
    expect(lines.filter((l) => l.who === "agent").map((l) => l.text)).toEqual([SAY_ANOTHER_DAY]);
    const out = JSON.parse((live.toolResponses.at(-1) as { response: { output: string } }).response.output);
    expect(out).toMatchObject({ status: "asked_another_day" });
    expect(out).not.toHaveProperty("say_he");
    expect(agent.toolReply).toBeNull(); // the bot owes nothing: it waits for the caller
    // Gemini says it again anyway (16.12 16:18): not played, not written
    const queued = agent.queued;
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "נציג חוזר רק מיום העסקים הבא.");
    await wait(10);
    expect(agent.queued).toBeLessThanOrEqual(queued);
    expect(lines.filter((l) => l.who === "agent")).toHaveLength(1);
    expect(lines.some((l) => /not played - it waits for the caller/.test(l.text))).toBe(true);
    agent.end();
  });

  describe("the fixed 'sending' sentence (the bot said it twice and didn't send, 26.11 16:34)", () => {
    const clip = new Int16Array(8000 * 3).fill(2000); // 3 s in the bot's voice (fixed-lines.js)
    const linkCall = [{ id: "1", name: "send_purchase_link", args: { day_id: "d", registration: "private" } }];

    it("the tool is called: the line plays the sentence at once, while the link is sent, and writes it once", async () => {
      const live = new FakeLive();
      let release = () => {};
      const sending = new Promise<void>((r) => (release = r)); // Texter takes its time
      const tools = { callTool: async () => (await sending, { ok: true, status: "sent", closing: true, say_he: "הקישור נשלח בוואטסאפ. יום נעים, להתראות." }) };
      const agent = new CallAgent({ live, tools, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.start(new FakeRtp());
      const lines: { who: string; text: string }[] = [];
      agent.on("line", (l: { who: string; text: string }) => lines.push(l));
      live.emit("toolCall", linkCall);
      await wait(10);
      expect(agent.queued).toBe(clip.length); // playing while the tool runs
      expect(live.toolResponses).toEqual([]);
      expect(lines.filter((l) => l.who === "agent").map((l) => l.text)).toEqual(["אני שולחת עכשיו את הקישור בוואטסאפ, רק רגע."]);
      release();
      await wait(10);
      expect(live.toolResponses).toHaveLength(1); // then the result: the bot says "נשלח" after the sentence
      expect(live.sent).toEqual([]); // no nudge: the tool was called
      agent.end();
    });

    it("a link that already went out on the call (6.12: the list, after a 'כן' and an 'אוקיי'): not said again", async () => {
      const live = new FakeLive();
      const statuses = ["sent", "already_sent"];
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: statuses.shift() }) }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.start(new FakeRtp());
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      live.emit("toolCall", [{ id: "1", name: "send_catalog", args: {} }]);
      await wait(10);
      live.emit("inputTranscript", "אוקיי");
      live.emit("toolCall", [{ id: "2", name: "send_catalog", args: {} }]);
      await wait(10);
      expect(said).toEqual(["אני שולחת עכשיו את הקישור בוואטסאפ, רק רגע."]); // once
      expect(live.toolResponses).toHaveLength(2);
      agent.end();
    });

    it("Gemini cancelled the link call while Texter was sending (the caller spoke): the link counts as sent, no second sentence (9.12 19:28)", async () => {
      const live = new FakeLive();
      const statuses = ["sent", "already_sent"];
      const agent = new CallAgent({
        live,
        tools: { callTool: async () => (await wait(20), { ok: true, status: statuses.shift() }) },
        openAfterSilenceMs: 60_000,
        linkSending: () => clip,
      });
      agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.talk.push({ who: "agent", text: "אז סיכמנו על יום העיון במלון במאי." }); // the day came up
      agent.start(new FakeRtp());
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      const link = (id: string) => [{ id, name: "send_purchase_link", args: { day_id: "2027-05-17-hotel", registration: "private" } }];
      live.emit("toolCall", link("1"));
      await wait(5);
      live.emit("toolCancel", ["1"]); // the caller said "פרטי" during the 6 s
      await wait(30);
      expect(live.toolResponses).toHaveLength(0); // the cancelled call's answer isn't sent
      live.emit("inputTranscript", "פרטי");
      live.emit("toolCall", link("2")); // Gemini didn't see the result: it calls again
      await wait(40);
      expect(said).toEqual(["אני שולחת עכשיו את הקישור בוואטסאפ, רק רגע."]); // once
      agent.end();
    });

    it("Gemini cancelled the list's call and asked again: it gets the first call's answer, not 'already sent' (10.12 15:54)", async () => {
      const live = new FakeLive();
      const calls: string[] = [];
      const agent = new CallAgent({
        live,
        tools: { callTool: async (name: string) => (calls.push(name), await wait(20), { ok: true, status: "sent", say_he: "הרשימה נשלחה" }) },
        openAfterSilenceMs: 60_000,
        linkSending: () => clip,
      });
      agent.start(new FakeRtp());
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      live.emit("toolCall", [{ id: "1", name: "send_catalog", args: {} }]);
      await wait(5);
      live.emit("toolCancel", ["1"]); // the caller spoke
      live.emit("toolCall", [{ id: "2", name: "send_catalog", args: {} }]); // still running: asked again
      await wait(40);
      expect(calls).toEqual(["send_catalog"]); // sent once
      expect(said).toEqual(["אני שולחת עכשיו את הקישור בוואטסאפ, רק רגע."]); // said once
      expect(live.toolResponses).toHaveLength(1);
      expect(JSON.stringify(live.toolResponses)).toContain("הרשימה נשלחה"); // the fixed sentence, not "already sent"
      agent.end();
    });

    it("a link for another study day: the sentence is said for it too", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent" }) }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.talk.push({ who: "agent", text: "יש במאי יום במלון, ובפברואר יום בזום." }); // both days came up
      agent.start(new FakeRtp());
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      const link = (id: string, day: string) => [{ id, name: "send_purchase_link", args: { day_id: day, registration: "private" } }];
      live.emit("toolCall", link("1", "2027-05-17-hotel"));
      await wait(10);
      live.emit("inputTranscript", "וגם לפברואר");
      live.emit("toolCall", link("2", "2027-02-21-zoom"));
      await wait(10);
      expect(said).toHaveLength(2);
      agent.end();
    });

    it("a link without saying who pays: no sentence the first time (the server asks), said the second time (it sends)", async () => {
      const live = new FakeLive();
      const answers = [{ ok: false, error: "who_pays_not_answered", message_he: "x" }, { ok: true, status: "sent" }];
      const agent = new CallAgent({ live, tools: { callTool: async () => answers.shift() }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.start(new FakeRtp());
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      const link = (id: string) => [{ id, name: "send_purchase_link", args: { day_id: "x", registration: "not_answered" } }];
      live.emit("inputTranscript", "תשלחי לי קישור");
      live.emit("toolCall", link("1"));
      await wait(10);
      expect(said).toEqual([]);
      live.emit("inputTranscript", "אמרתי, תשלחי קישור");
      live.emit("toolCall", link("2"));
      await wait(10);
      expect(said).toEqual([SAY_LINK_SENDING]);
      agent.end();
    });

    it("the company form: the sentence is said while it is sent, and only once", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "handed_to_rep", form_sent: true }) }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.start(new FakeRtp());
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      live.emit("inputTranscript", "דרך החברה");
      live.emit("toolCall", [{ id: "1", name: "send_company_form", args: { day_id: "x" } }]);
      await wait(10);
      expect(said).toEqual([SAY_LINK_SENDING]);
      live.emit("inputTranscript", "תודה");
      live.emit("toolCall", [{ id: "2", name: "send_company_form", args: { day_id: "x" } }]);
      await wait(10);
      expect(said).toHaveLength(1);
      agent.end();
    });

    it("the bot already said it is sending (then was told to call the tool): not said again", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent" }) }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.start(new FakeRtp());
      live.emit("outputTranscript", "אני שולחת לך עכשיו את הקישור בוואטסאפ, רק רגע.");
      live.emit("audio", Buffer.alloc(4800, 1));
      live.emit("turnComplete");
      const before = agent.queued;
      live.emit("toolCall", linkCall);
      await wait(10);
      expect(agent.queued).toBe(before);
      agent.end();
    });

    it("its words before the tool that aren't 'sending' (\"מעולה.\"): the sentence still plays", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent" }) }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.start(new FakeRtp());
      live.emit("outputTranscript", "מעולה.");
      live.emit("audio", Buffer.alloc(4800, 1));
      const before = agent.queued;
      live.emit("toolCall", linkCall);
      await wait(10);
      expect(agent.queued).toBe(before + clip.length);
      agent.end();
    });

    it("not ready (a new voice, the first call after a restart): the tool still runs, the log says so", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent" }) }, openAfterSilenceMs: 60_000 });
      agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
      agent.benefitSaid = true; // the caller heard the benefit earlier in the call
      agent.askedPrivateOrCompany = true; // and was asked "פרטי או דרך החברה?"
      agent.start(new FakeRtp());
      const lines: { who: string; text: string }[] = [];
      agent.on("line", (l: { who: string; text: string }) => lines.push(l));
      live.emit("toolCall", linkCall);
      await wait(10);
      expect(live.toolResponses).toHaveLength(1);
      expect(lines.some((l) => l.who === "note" && l.text.includes("not ready"))).toBe(true);
      agent.end();
    });

    it("other tools play nothing", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000, linkSending: () => clip });
      agent.start(new FakeRtp());
      live.emit("toolCall", [{ id: "1", name: "request_human", args: {} }]);
      await wait(10);
      expect(agent.queued).toBe(0);
      agent.end();
    });
  });

  describe("FixedLines: the sentence made once per voice, in that voice", () => {
    /** A Live session that says `said` (its transcript; null: what it was given) with 2 s of audio. */
    const fakeSession = (said: string | null, made: string[]) => () => {
      const s = new FakeLive();
      s.sendText = (t: string) => {
        made.push(t);
        setTimeout(() => {
          s.emit("outputTranscript", said ?? t);
          s.emit("audio", Buffer.alloc(24000 * 2 * 2, 1));
          s.emit("turnComplete");
        }, 5);
        return 0;
      };
      return s;
    };

    it("made once, kept for every later call; a call asking meanwhile shares it", async () => {
      const made: string[] = [];
      const lines = new FixedLines({ apiKey: "k", model: "m", connect: fakeSession(null, made) });
      expect(lines.linkSending("Callirrhoe")).toBeNull();
      const [a, b] = await Promise.all([lines.prepare("Callirrhoe"), lines.prepare("Callirrhoe")]);
      expect(a).toBe(b);
      expect(a.length).toBe(16000); // 2 s at 8 kHz
      expect(lines.linkSending("Callirrhoe")).toBe(a);
      expect(lines.anotherDay("Callirrhoe")?.length).toBe(16000); // the "next business day - when?" sentence too
      await lines.prepare("Callirrhoe");
      expect(made).toEqual([SAY_LINK_SENDING, SAY_ANOTHER_DAY]);
    });

    it("it said something else: not used (tried again, then nothing - the call goes on without it)", async () => {
      const made: string[] = [];
      const lines = new FixedLines({ apiKey: "k", model: "m", connect: fakeSession("בטח! אני שולחת לך את הקישור ועוד הרבה מילים נוספות שלא ביקשנו בכלל, רק רגע אחד קטן", made) });
      expect(await lines.prepare("Puck")).toBeNull();
      expect(made).toHaveLength(6); // 3 tries for each sentence
      expect(lines.linkSending("Puck")).toBeNull();
    });

    it("the transcript may spell it differently: still the sentence", () => {
      expect(saidTheSentence("אני שולחת עכשיו את הקישור ב-WhatsApp, רק רגע.")).toBe(true);
      expect(saidTheSentence("אני שולחת לך עכשיו את הקישור בווטסאפ רק רגע")).toBe(true);
      expect(saidTheSentence("בסדר.")).toBe(false);
    });
  });

  it("every tool answer reminds the bot of the customer's gender", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, genderReminder: "הלקוח גבר" });
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "get_day_info", args: { day_id: "x" } }]);
    await wait(10);
    expect(live.toolResponses).toEqual([{ id: "1", name: "get_day_info", response: { output: JSON.stringify({ ok: true, customer_gender_he: "הוראה פנימית: הלקוח גבר" }) } }]);
    agent.end();
  });

  describe("the opening made while ringing", () => {
    const OPENING = "היי גיא, כאן נועה, הנציגה הדיגיטלית של מכללת מישלב. בתור בוגר שלנו, אני רוצה להציע לך להצטרף לימי עיון לשנת 2027. אפשר לשלוח לך את התוכנית בוואטסאפ?";
    const voice = new Int16Array(160).fill(3000);
    const setup = async (openAfterSilenceMs = 2500) => {
      const live = new FakeLive();
      const heard: Buffer[] = [];
      live.sendAudio = ((b: Buffer) => heard.push(b)) as never;
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs });
      const lines: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => lines.push(`${l.who}: ${l.text}`));
      const warmed = agent.warmUp();
      live.emit("audio", Buffer.alloc(24000 * 2, 1)); // 0.5 s of the opening, at 24 kHz
      live.emit("outputTranscript", OPENING);
      live.emit("turnComplete");
      await warmed;
      const rtp = new FakeRtp();
      agent.start(rtp);
      const callerHeard = () => heard.some((b) => b.some((x) => x !== 0));
      return { live, agent, rtp, lines, callerHeard };
    };

    it("plays 0.3 s after the callee's 'הלו' - Gemini doesn't make it then, and doesn't hear the 'הלו'", async () => {
      const { live, agent, rtp, lines, callerHeard } = await setup();
      for (let i = 0; i < 20; i++) rtp.emit("audio", voice); // 0.4 s of "הלו"
      await wait(100);
      expect(agent.queued).toBe(0); // the callee may still be talking
      await wait(400);
      expect(agent.queued).toBeGreaterThan(0); // the opening is playing
      expect(live.sent).toEqual([CUES.warmUp]); // no opening cue: Gemini isn't asked to make it again
      expect(callerHeard()).toBe(false);
      expect(lines).toContain(`agent: ${OPENING}`);
      expect(lines.some((l) => l.includes("opening made while ringing, played"))).toBe(true);
      agent.end();
    });

    it("the callee says nothing: it plays after the short silence", async () => {
      const { live, agent } = await setup(100);
      await wait(250);
      expect(agent.queued).toBeGreaterThan(0);
      expect(live.sent).toEqual([CUES.warmUp]);
      agent.end();
    });

    it("the callee talks at length first (a voicemail greeting): Gemini hears it all, the opening isn't played", async () => {
      const { agent, rtp, lines, callerHeard, live } = await setup();
      for (let i = 0; i < 85; i++) {
        rtp.emit("audio", voice); // 1.7 s of talk (85 frames of 20 ms), with no pause the opening would wait for
        await wait(5);
      }
      expect(callerHeard()).toBe(true);
      expect(agent.queued).toBe(0);
      expect(lines.some((l) => l.includes("opening made while ringing not played"))).toBe(true);
      // it "said" the opening while ringing, but nobody heard it: told so, it opens with the introduction (26.11)
      expect(live.sent.at(-1)).toBe(CUES.openingNotHeard);
      agent.end();
    });

    it("earbuds: a quiet voice before the opening (echo, people around) doesn't count as the callee talking", async () => {
      const { agent, rtp, lines } = await setup();
      const quiet = new Int16Array(160).fill(Math.round(0.03 * 32768)); // over the plain level, under 0.04
      for (let i = 0; i < 85; i++) {
        rtp.emit("audio", quiet);
        await wait(5);
      }
      expect(lines.some((l) => l.includes("opening made while ringing not played"))).toBe(false);
      agent.end();
    });

    it("only a Hebrew opening is played (it once answered in English)", () => {
      expect(isHebrewOpening(OPENING)).toBe(true);
      expect(isHebrewOpening("OK, I'm ready.")).toBe(false);
      expect(isHebrewOpening("בסדר")).toBe(false);
    });
  });

  it("a warm-up that calls a tool: refused, never played - the opening cue as before", async () => {
    const live = new FakeLive();
    const calls: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (n: string) => (calls.push(n), { ok: true }) }, openAfterSilenceMs: 2500 });
    const warmed = agent.warmUp();
    expect(live.sent).toEqual([CUES.warmUp]);
    // its reply: audio, words and even a tool call - all dropped
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "אוקיי");
    live.emit("toolCall", [{ id: "w1", name: "get_day_info", args: { day_id: "x" } }]);
    await wait(10);
    expect(agent.queued).toBe(0);
    expect(calls).toEqual([]); // the tools server never hears of it
    expect(JSON.parse((live.toolResponses[0] as { response: { output: string } }).response.output)).toMatchObject({ ok: false, error: "not_started" });
    live.emit("turnComplete");
    expect(await warmed).toMatchObject({ said: "אוקיי" }); // logged, to check its language
    expect(CUES.warmUp).toContain("בעברית");
    expect(agent.turnText).toBe("");
    expect(agent.answeredSinceLead).toBe(false);
    // the call is up: the next answer plays as usual
    agent.start(new FakeRtp());
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queued).toBeGreaterThan(0);
    agent.end();
  });

  it("warm-up: the callee answering and speaking ends it (interrupted)", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 2500 });
    const warmed = agent.warmUp();
    agent.start(new FakeRtp());
    live.emit("interrupted");
    expect(await warmed).toMatchObject({ said: "" });
    live.emit("audio", Buffer.alloc(4800, 1)); // the answer to "הלו"
    expect(agent.queued).toBeGreaterThan(0);
    expect(await agent.warmUp()).toBeNull(); // the call is up: no second warm-up
    agent.end();
  });

  it("the bot opens after 1.3 s of silence by default (about 2 s with the bot starting to speak)", async () => {
    // @ts-expect-error plain JS module
    const { phoneEnv } = await import("../src/line.js");
    expect(phoneEnv({}, ROOT).openAfterSilenceMs).toBe(1300);
    expect(phoneEnv({ OPEN_AFTER_SILENCE_S: "3" }, ROOT).openAfterSilenceMs).toBe(3000);
  });

  describe("a \"הלו\" right at pick-up", () => {
    const hello = (rtp: FakeRtp) => {
      const voice = new Int16Array(160).fill(3000);
      for (let i = 0; i < 20; i++) rtp.emit("audio", voice); // 0.4 s of "הלו"
    };

    it("Gemini missed it (no transcript, no answer): the opening cue 0.8 s after the caller stopped", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 2500 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      hello(rtp);
      await wait(500);
      expect(live.sent).toEqual([]);
      await wait(600);
      expect(live.sent).toEqual([CUES.open]);
      await wait(300);
      expect(live.sent).toEqual([CUES.open]); // once
      agent.end();
    });

    it("Gemini heard it: no cue, it answers by itself", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 2500 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      hello(rtp);
      live.emit("inputTranscript", "הלו");
      await wait(2000); // even a slow answer
      expect(live.sent).toEqual([]);
      agent.end();
    });

    it("mid-call the opening is never cued, even when the bot doesn't answer", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 2500 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("audio", Buffer.alloc(4800, 1)); // the bot already spoke (the opening)
      live.emit("turnComplete");
      while (rtp.nextFrame());
      await wait(100);
      hello(rtp); // the caller answers, Gemini misses it
      await wait(2000);
      expect(live.sent).not.toContain(CUES.open);
      agent.end();
    });
  });

  describe("the caller cuts in by talking", () => {
    const voice = new Int16Array(160).fill(3000);
    const quiet = new Int16Array(160);
    // 20 ms frames at line pace: the cut-in is measured in real time
    const frames = async (rtp: FakeRtp, f: Int16Array, ms: number) => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        rtp.emit("audio", f);
        await wait(20);
      }
    };
    const talk = (rtp: FakeRtp, ms: number) => frames(rtp, voice, ms);
    const pause = (rtp: FakeRtp, ms: number) => frames(rtp, quiet, ms);
    const longAnswer = () => Buffer.alloc(24000 * 3 * 2, 1); // 3 s of the bot, at 24 kHz

    it("Gemini already sent the whole answer: the bot stops at once (no 'interrupted' comes)", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      expect(agent.queued).toBeGreaterThan(0);
      await talk(rtp, 700);
      expect(agent.queued).toBe(0);
      agent.end();
    });

    it("Gemini still sending: the rest of that answer is dropped, the next one plays", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      live.emit("audio", longAnswer());
      rtp.nextFrame();
      await talk(rtp, 700);
      expect(agent.queued).toBe(0);
      live.emit("audio", longAnswer()); // more of the cut answer
      expect(agent.queued).toBe(0);
      live.emit("turnComplete"); // its end
      live.emit("audio", Buffer.alloc(4800, 1)); // the answer to what the caller said
      expect(agent.queued).toBeGreaterThan(0);
      agent.end();
    });

    it("cut in after the fixed 'sending' sentence: the answer's line doesn't repeat it (9.12 00:30)", async () => {
      const live = new FakeLive();
      const clip = new Int16Array(8000 * 2).fill(2000); // 2 s
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "sent" }) }, openAfterSilenceMs: 0, linkSending: () => clip });
      agent.askedLinkOrRep = true; // "קישור או נציג?" was asked
      agent.benefitSaid = true;
      agent.askedPrivateOrCompany = true;
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      const said: string[] = [];
      agent.on("line", (l: { who: string; text: string }) => l.who === "agent" && said.push(l.text));
      live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "d", registration: "private" } }]);
      await new Promise((r) => setTimeout(r, 10));
      live.emit("outputTranscript", "הקישור נשלח בוואטסאפ. יום נעים, להתראות.");
      live.emit("audio", Buffer.alloc(24000 * 4 * 2, 1)); // 4 s, Gemini still sending it
      for (let i = 0; i < 230; i++) rtp.nextFrame(); // the sentence and the start of the answer played
      await talk(rtp, 700);
      expect(said[0]).toBe("אני שולחת עכשיו את הקישור בוואטסאפ, רק רגע.");
      expect(said[1]).toMatch(/^הקישור נשלח.*— נקטע$/); // only the answer, as far as it was heard
      agent.end();
    });

    it("a cut-in sends Gemini nothing (it read the note out loud, 26.11); the log shows what the caller heard", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      const lines: { who: string; text: string }[] = [];
      agent.on("line", (l: { who: string; text: string }) => lines.push(l));
      const text = "היום עיון במלון הוא ב-21 בנובמבר, מתשע בבוקר עד ארבע. המחיר 790 שקלים. לשלוח לך קישור להרשמה?";
      live.emit("outputTranscript", text);
      live.emit("audio", Buffer.alloc(24000 * 6 * 2, 1)); // 6 s
      live.emit("turnComplete");
      for (let i = 0; i < 100; i++) rtp.nextFrame(); // 2 s of it played
      await talk(rtp, 700);
      expect(agent.queued).toBe(0);
      expect(live.sent.filter((t) => t.includes("קטע"))).toEqual([]); // no cut-in note: the bot just answers the caller
      expect(lines.some((l) => l.who === "note" && l.text.startsWith("the caller heard only: «היום עיון במלון"))).toBe(true); // the log too
      agent.end();
    });

    it("cut with nothing known or nothing heard (the opening made while ringing): no note - the bot answers the caller", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      live.sent.length = 0;
      live.emit("audio", longAnswer()); // no transcript for it (as the opening): what was heard is unknown
      live.emit("turnComplete");
      rtp.nextFrame();
      await talk(rtp, 700);
      expect(agent.queued).toBe(0); // cut
      expect(live.sent).toEqual([]); // no "he heard nothing" - that restarted the opening again and again
      agent.end();
    });

    it("only a voice about as loud as the caller's own cuts in (Bluetooth echo, people around: 26.11)", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      const lines: string[] = [];
      agent.on("line", (l: { text: string }) => lines.push(l.text));
      const at = (rms: number) => new Int16Array(160).fill(Math.round(rms * 32768));
      await frames(rtp, at(0.1), 800); // the caller answers, the bot silent: their level is 0.1
      expect(agent.callerLevel()).toBeCloseTo(0.1, 2);
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      await frames(rtp, at(0.035), 900); // a quieter voice (echo / someone near): over 0.02, under half of 0.1
      expect(agent.queued).toBeGreaterThan(0); // the bot goes on
      await frames(rtp, at(0.09), 700); // the caller themself
      expect(agent.queued).toBe(0);
      expect(lines.some((t) => /bot stopped/.test(t) && /caller 0\.10/.test(t))).toBe(true); // the levels are in the log
      agent.end();
    });

    it("before the caller's level is known (the opening): a voice must be twice the plain talking level", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 60_000 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      const at = (rms: number) => new Int16Array(160).fill(Math.round(rms * 32768));
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      await frames(rtp, at(0.03), 900);
      expect(agent.queued).toBeGreaterThan(0);
      await frames(rtp, at(0.06), 700);
      expect(agent.queued).toBe(0);
      agent.end();
    });

    describe("echo of the bot in the room (speakerphone, 30.11)", () => {
      /** Live that keeps how many voiced samples Gemini got (silence is sent as zeros). */
      class EarLive extends FakeLive {
        voiced = 0;
        sendAudio = (b: Buffer) => {
          for (let i = 0; i + 1 < b.length; i += 2) if (b.readInt16LE(i) !== 0) this.voiced++;
        };
      }
      const at = (rms: number) => new Int16Array(160).fill(Math.round(rms * 32768));
      /**
       * The line for `ms`: the caller's frame in, the bot's frame out, one of each per 20 ms of the clock - as many as
       * the time that passed, like a real line. On Windows a 20 ms timer fires every ~31 ms: one frame per timer made
       * the bot's frames lag the clock (two tests below failed there since v1.41).
       */
      const line = async (rtp: FakeRtp, f: Int16Array, ms: number) => {
        const start = performance.now();
        const frames = Math.round(ms / 20);
        for (let sent = 0; sent < frames; ) {
          const due = Math.min(frames, Math.floor((performance.now() - start) / 20) + 1);
          for (; sent < due; sent++) {
            rtp.nextFrame();
            rtp.emit("audio", f);
          }
          await wait(5);
        }
      };
      const second = () => Buffer.alloc(24000 * 1 * 2, 1); // 1 s of the bot

      it("a voice that started with the bot's sentence (its echo) is not sent when it finishes", async () => {
        const live = new EarLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("audio", second());
        live.emit("turnComplete");
        // the echo of its first words, as loud as a voice but too short to cut in (30.11: it came back at 0.07)
        await line(rtp, at(0), 300);
        await line(rtp, at(0.05), 550);
        await line(rtp, at(0), 1000);
        expect(agent.queued).toBe(0);
        expect(live.voiced).toBe(0); // Gemini never heard the bot's own voice as the caller's
        agent.end();
      });

      it("no echo on the line: talking over the bot's end is sent, wherever it started (Yair, 1.12)", async () => {
        const live = new EarLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        const lines: string[] = [];
        agent.on("line", (l: { text: string }) => lines.push(l.text));
        live.emit("audio", Buffer.alloc(24000 * 3 * 2, 1)); // 3 s of the bot over a quiet line: no echo
        live.emit("turnComplete");
        await line(rtp, at(0), 3600);
        expect(agent.echoLevel()).toBe(0);
        live.emit("audio", second());
        live.emit("turnComplete");
        await line(rtp, at(0), 300);
        await line(rtp, at(0.05), 550); // "רגע, אני" from mid-sentence to near its end, too short to cut in
        await line(rtp, at(0), 1000);
        expect(live.voiced / 8).toBeGreaterThan(400); // Gemini heard him
        expect(lines.some((t) => /talked over the bot's end/.test(t))).toBe(true);
        agent.end();
      });

      it("a loud echo doesn't cut the bot once its level is known; the caller, louder than it, still does", async () => {
        const live = new EarLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        const lines: string[] = [];
        agent.on("line", (l: { text: string }) => lines.push(l.text));
        await line(rtp, at(0.1), 800); // the caller answers, the bot silent: their level is 0.1 (cut-in: 0.05)
        live.emit("audio", Buffer.alloc(24000 * 6 * 2, 1)); // 6 s of the bot
        live.emit("turnComplete");
        await line(rtp, at(0.03), 2500); // its echo all along: the echo's level becomes 0.03 (cut-in: 0.06)
        expect(agent.echoLevel()).toBeCloseTo(0.03, 2);
        await line(rtp, at(0.055), 900); // the echo louder for a moment: over the caller's 0.05, under 0.06
        expect(agent.queued).toBeGreaterThan(0); // the bot goes on
        await line(rtp, at(0.1), 700); // the caller themself
        expect(agent.queued).toBe(0);
        expect(lines.some((t) => /bot stopped/.test(t) && /echo 0\.03/.test(t))).toBe(true);
        agent.end();
      });

      it("the caller answering over the bot's last words is sent, from just before they started", async () => {
        const live = new EarLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("audio", second());
        live.emit("turnComplete");
        await line(rtp, at(0), 800); // the bot talks, the line is quiet
        await line(rtp, at(0.05), 500); // "כן, בטח" over its last 0.2 s, on after it
        await line(rtp, at(0), 500);
        const ms = live.voiced / 8;
        expect(ms).toBeGreaterThan(350); // the answer reached Gemini
        expect(ms).toBeLessThan(800);
        agent.end();
      });

      it("a soft 'כן' as the bot ends (under the cut-in bar, louder than the echo) is sent too (30.11)", async () => {
        const live = new EarLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("audio", second());
        live.emit("turnComplete");
        await line(rtp, at(0), 900); // the bot talks, the line is quiet
        await line(rtp, at(0.03), 300); // "כן", soft: under the 0.04 needed to cut in
        await line(rtp, at(0), 600);
        expect(live.voiced / 8).toBeGreaterThan(250); // it reached Gemini
        agent.end();
      });
    });

    describe("a short answer Gemini doesn't answer (30.11, 23:52: 'כן', silence, 'אני אומר שכן')", () => {
      const at = (rms: number) => new Int16Array(160).fill(Math.round(rms * 32768));
      const line = async (rtp: FakeRtp, f: Int16Array, ms: number) => {
        const start = performance.now();
        const frames = Math.round(ms / 20);
        for (let sent = 0; sent < frames; ) {
          const due = Math.min(frames, Math.floor((performance.now() - start) / 20) + 1);
          for (; sent < due; sent++) {
            rtp.nextFrame();
            rtp.emit("audio", f);
          }
          await wait(5);
        }
      };
      /** The bot asks (0.5 s), then the line is quiet a moment. */
      const asked = async () => {
        const live = new FakeLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("audio", Buffer.alloc(24000 * 0.5 * 2, 1));
        live.emit("turnComplete");
        await line(rtp, at(0), 1200); // played, and the echo hold is over
        live.sent.length = 0;
        return { live, agent, rtp };
      };

      it("a 'כן' with no reply: after 1.8 s of quiet the bot is told the caller is waiting - once", async () => {
        const { live, agent, rtp } = await asked();
        await line(rtp, at(0.06), 160); // "כן"
        await line(rtp, at(0), 1500);
        expect(live.sent).toEqual([]); // Gemini may still answer by itself
        await line(rtp, at(0), 500);
        expect(live.sent).toEqual([CUES.noReply]);
        await line(rtp, at(0), 2000);
        expect(live.sent).toEqual([CUES.noReply]); // not again
        agent.end();
      });

      it("a sentence while the customer looks at the list, no answer: the bot is reminded after 1 s - once (11.12, 15.12)", async () => {
        const { live, agent, rtp } = await asked();
        agent.lookingUntil = performance.now() + 90_000; // send_catalog's wait_s
        await line(rtp, at(0.06), 1400); // "יש לכם בנובמבר?"
        await line(rtp, at(0), 600);
        expect(live.sent).toEqual([]); // Gemini may still answer by itself
        await line(rtp, at(0), 800);
        expect(live.sent).toEqual([CUES.lookReply]);
        await line(rtp, at(0), 3000);
        expect(live.sent).toEqual([CUES.lookReply]); // not again
        agent.end();
      });

      it("while looking, a short word or a quiet line gets no reminder", async () => {
        const { live, agent, rtp } = await asked();
        agent.lookingUntil = performance.now() + 90_000;
        await line(rtp, at(0.06), 300); // "רגע"
        await line(rtp, at(0), 4000);
        expect(live.sent).toEqual([]);
        agent.end();
      });

      it("the goodbye after an action isn't cut when the caller's words meanwhile came through too long (11.12, 16:30)", async () => {
        const live = new FakeLive();
        let release = () => {};
        const agent = new CallAgent({
          live,
          tools: { callTool: () => new Promise((r) => (release = () => r({ ok: true, status: "sent", closing: true, say_he: "הקישור נשלח" }))) },
          openAfterSilenceMs: 0,
        });
        agent.benefitSaid = true;
        agent.askedPrivateOrCompany = true;
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("toolCall", [{ id: "1", name: "send_purchase_link", args: { day_id: "d", registration: "private" } }]);
        await wait(10);
        await line(rtp, at(0.06), 300); // the caller says something short while it sends
        live.emit("inputTranscript", "אני מנהל חברה. אני לא יודע מה זה בכלל, תסבירי לי.");
        live.emit("turnComplete");
        await line(rtp, at(0), 800);
        release();
        await wait(10);
        live.emit("outputTranscript", "הקישור נשלח בוואטסאפ. יום נעים, להתראות.");
        live.emit("audio", Buffer.alloc(4800, 1));
        expect(agent.queued).toBeGreaterThan(0); // played
        agent.end();
      });

      it("Gemini answers by itself: no cue", async () => {
        const { live, agent, rtp } = await asked();
        await line(rtp, at(0.06), 160);
        await line(rtp, at(0), 1000);
        live.emit("audio", Buffer.alloc(24000 * 1 * 2, 1)); // its answer
        await line(rtp, at(0), 1500);
        expect(live.sent).toEqual([]);
        agent.end();
      });

      it("no cue for a long answer or a quiet line", async () => {
        const { live, agent, rtp } = await asked();
        await line(rtp, at(0.06), 1400); // a whole sentence: Gemini may take a moment more (a tool)
        await line(rtp, at(0), 2500);
        expect(live.sent).toEqual([]);
        agent.end();
        const quiet = await asked();
        await line(quiet.rtp, at(0), 2500);
        expect(quiet.live.sent).toEqual([]);
        quiet.agent.end();
      });
    });

    describe("the line marks the caller's turns for Gemini (manualVad; 1.12: it missed a short 'כן' / 'לא')", () => {
      /** Gemini that keeps what it got, in order: "start", "end", and "audio N" (N voiced samples). */
      class TurnLive extends FakeLive {
        log: string[] = [];
        sendAudio = (b: Buffer) => {
          let n = 0;
          for (let i = 0; i + 1 < b.length; i += 2) if (b.readInt16LE(i) !== 0) n++;
          this.log.push(`audio ${n}`);
        };
        activityStart = () => this.log.push("start");
        activityEnd = () => this.log.push("end");
        /** the log with the audio messages of a run summed up: ["start", "audio 2400", "end"] */
        turns() {
          const out: string[] = [];
          for (const e of this.log) {
            const last = out[out.length - 1];
            if (e.startsWith("audio") && last?.startsWith("audio")) out[out.length - 1] = `audio ${+last.slice(6) + +e.slice(6)}`;
            else out.push(e);
          }
          return out;
        }
      }
      const at = (rms: number) => new Int16Array(160).fill(Math.round(rms * 32768));
      const line = async (rtp: FakeRtp, f: Int16Array, ms: number) => {
        const start = performance.now();
        const frames = Math.round(ms / 20);
        for (let sent = 0; sent < frames; ) {
          const due = Math.min(frames, Math.floor((performance.now() - start) / 20) + 1);
          for (; sent < due; sent++) {
            rtp.nextFrame();
            rtp.emit("audio", f);
          }
          await wait(5);
        }
      };
      const asked = async (overlap: unknown = null) => {
        const live = new TurnLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, manualVad: true, overlap });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("audio", Buffer.alloc(24000 * 0.5 * 2, 1)); // "זה זמן טוב לדבר?"
        live.emit("turnComplete");
        await line(rtp, at(0), 1200); // played, and the echo hold is over
        live.log.length = 0;
        live.sent.length = 0;
        return { live, agent, rtp };
      };

      it("a 0.16 s 'כן': its own turn - start, the word, end 0.5 s after it; nothing between turns", async () => {
        const { live, agent, rtp } = await asked();
        expect(live.log).toEqual([]); // the bot talking and the quiet after it: Gemini got nothing
        await line(rtp, at(0.06), 160); // "כן"
        await line(rtp, at(0), 700);
        const t = live.turns();
        expect(t[0]).toBe("start");
        expect(t[1]).toMatch(/^audio /);
        expect(+t[1]!.slice(6)).toBeGreaterThanOrEqual(160 * 7); // the whole word reached Gemini
        expect(t[2]).toBe("end");
        expect(t).toHaveLength(3);
        await line(rtp, at(0), 1000);
        expect(live.turns()).toHaveLength(3); // nothing after the turn
        agent.end();
      });

      describe("a short sound while Gemini works on the answer (16.12 17:43: 'אוי' cancelled the tool call, 4-7 s more)", () => {
        const heard = (text: string | null) => ({ stream: { ready: true, open() {}, close() {}, begin() {}, audio() {}, finish: async () => text }, judge: async () => "continue" });
        const answered = async (text: string | null) => {
          const { live, agent, rtp } = await asked(heard(text));
          const lines: string[] = [];
          agent.on("line", (l: { text: string }) => lines.push(l.text));
          await line(rtp, at(0.06), 300); // "לא, באופן פרטי"
          await line(rtp, at(0), 700); // the turn ended: Gemini works on it
          expect(live.turns()).toHaveLength(3);
          return { live, agent, rtp, lines };
        };

        it("no words in it ('אוי', a breath): no turn - Gemini goes on with its answer", async () => {
          const { live, agent, rtp, lines } = await answered("");
          await line(rtp, at(0.06), 300);
          await line(rtp, at(0), 1200);
          expect(live.turns()).toHaveLength(3);
          expect(lines.some((t) => /a short sound while the bot worked on the answer.*no words/.test(t))).toBe(true);
          agent.end();
        });

        it("words in it ('רגע'): the caller's turn, all of it", async () => {
          const { live, agent, rtp } = await answered("רגע");
          await line(rtp, at(0.06), 300);
          await line(rtp, at(0), 1200);
          const t = live.turns();
          expect(t.slice(3, 5)).toEqual(["start", expect.stringMatching(/^audio /)]);
          expect(+t[4]!.slice(6)).toBeGreaterThanOrEqual(160 * 15); // the whole sound reached Gemini
          agent.end();
        });

        it("a second of talk: the turn opens at once, without waiting for the words", async () => {
          const { live, agent, rtp } = await answered("");
          await line(rtp, at(0.06), 1100);
          expect(live.turns()[3]).toBe("start");
          agent.end();
        });

        it("Gemini answered: a sound is the caller's as before", async () => {
          const { live, agent, rtp } = await answered("");
          live.emit("audio", Buffer.alloc(24000 * 0.3 * 2, 1));
          live.emit("turnComplete");
          await line(rtp, at(0), 1500);
          const before = live.turns().length;
          await line(rtp, at(0.06), 200);
          expect(live.turns()[before]).toBe("start");
          agent.end();
        });
      });

      it("the 0.3 s before the voice go with it (the 'כ' of 'כן', quieter than the rest)", async () => {
        const { live, agent, rtp } = await asked();
        await line(rtp, at(0.005), 200); // the start of the word, too quiet to count as a voice
        await line(rtp, at(0.06), 160);
        await line(rtp, at(0), 700);
        expect(+live.turns()[1]!.slice(6)).toBeGreaterThanOrEqual(160 * 17); // 0.2 s before + the word
        agent.end();
      });

      it("Gemini answering 2.5 s after a 'כן' isn't pre-empted by the cue (it replaced the answer, 08:15); 4 s is", async () => {
        const { live, agent, rtp } = await asked();
        await line(rtp, at(0.06), 160);
        await line(rtp, at(0), 2500);
        expect(live.sent).toEqual([]);
        await line(rtp, at(0), 1700);
        expect(live.sent).toEqual([CUES.noReply]); // Gemini never answered: the safety net
        agent.end();
      });

      it("pauses under 0.5 s are the same turn; a longer one ends it", async () => {
        const { live, agent, rtp } = await asked();
        await line(rtp, at(0.06), 300); // "לא,"
        await line(rtp, at(0), 300);
        await line(rtp, at(0.06), 400); // "אני לא זמין"
        await line(rtp, at(0), 700);
        expect(live.turns().filter((e) => e === "start" || e === "end")).toEqual(["start", "end"]);
        agent.end();
      });

      it("talking over the bot: no turn until it cuts in, then the turn starts with what was held", async () => {
        const live = new TurnLive();
        const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, manualVad: true });
        const rtp = new FakeRtp();
        agent.start(rtp);
        agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
        live.emit("audio", Buffer.alloc(24000 * 3 * 2, 1));
        live.emit("turnComplete");
        await line(rtp, at(0), 500);
        live.log.length = 0;
        await line(rtp, at(0.1), 400);
        expect(live.log).toEqual([]); // not (yet) a cut-in
        await line(rtp, at(0.1), 400);
        expect(agent.queued).toBe(0); // cut
        expect(live.turns()[0]).toBe("start");
        expect(+live.turns()[1]!.slice(6)).toBeGreaterThanOrEqual(160 * 30); // the held start of it too
        agent.end();
      });
    });

    it("heardPart: the share of the text that was played, cut at a word", () => {
      expect(heardPart("אחת שתיים שלוש ארבע", 60, 100)).toBe("אחת שתיים…"); // a half-said word is left out
      expect(heardPart("אחת שתיים", 99, 100)).toBe("אחת שתיים");
      expect(heardPart("אחת שתיים", 0, 100)).toBe("");
    });

    it("a short word (\"כן\") doesn't cut the bot; words with short pauses between them do", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      agent.inOpening = false; // a later answer: the opening needs OPENING_BARGE_MS
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      await talk(rtp, 300); // "כן"
      expect(agent.queued).toBeGreaterThan(0);
      await pause(rtp, 1000);
      await talk(rtp, 300); // "רגע"
      await pause(rtp, 300);
      await talk(rtp, 300); // "רגע"
      expect(agent.queued).toBe(0);
      agent.end();
    });
  });

  describe("words over the bot judged by meaning (transcription + judge, 13.12)", () => {
    const voice = new Int16Array(160).fill(3000);
    const quiet = new Int16Array(160);
    const frames = async (rtp: FakeRtp, f: Int16Array, ms: number) => {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        rtp.emit("audio", f);
        await wait(20);
      }
    };
    /** Live that counts the voiced samples Gemini got. */
    class EarLive extends FakeLive {
      voiced = 0;
      sendAudio = (b: Buffer) => {
        for (let i = 0; i + 1 < b.length; i += 2) if (b.readInt16LE(i) !== 0) this.voiced++;
      };
    }
    /** A transcription that hears `text` (null: none in time), and a judge with a fixed decision. */
    const overlapOf = (text: string | null, decision = "continue") => {
      const judged: { botSaid: string; callerSaid: string }[] = [];
      const stream = { ready: true, sent: 0, open() {}, close() {}, begin() {}, audio() { this.sent++; }, finish: async () => text };
      return { judged, overlap: { stream, judge: async (a: { botSaid: string; callerSaid: string }) => (judged.push(a), decision) } };
    };
    /** The opening played to its end, then a long sentence of the bot that stays on the line. */
    const setup = async (overlap: unknown) => {
      const live = new EarLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, overlap });
      const rtp = new FakeRtp();
      agent.start(rtp);
      const lines: string[] = [];
      agent.on("line", (l: { text: string }) => lines.push(l.text));
      live.emit("audio", Buffer.alloc(24000 * 1 * 2, 1));
      live.emit("turnComplete");
      while (rtp.nextFrame());
      rtp.nextFrame();
      await frames(rtp, quiet, 300);
      live.emit("audio", Buffer.alloc(24000 * 6 * 2, 1));
      live.emit("turnComplete");
      rtp.nextFrame();
      return { live, agent, rtp, lines };
    };

    it("a question, short as it is, stops the bot and all of it reaches Gemini", async () => {
      const { judged, overlap } = overlapOf("איזה מלון?", "stop");
      const { live, agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 300);
      await frames(rtp, quiet, 700);
      expect(judged[0]!.callerSaid).toBe("איזה מלון?");
      expect(agent.queued).toBe(0);
      expect(live.voiced / 8).toBeGreaterThan(250); // the question itself, not only what came after
      expect(lines.some((t) => /«איזה מלון\?».*bot stopped/.test(t))).toBe(true);
      agent.end();
    });

    it("the words are judged while the caller still talks: a question stops the bot before they finish", async () => {
      const { judged, overlap } = overlapOf("איזה מלון בדיוק?", "stop");
      const { live, agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 300);
      (overlap.stream as unknown as { onPartial: (t: string) => void }).onPartial("איזה מלון");
      await wait(5);
      expect(agent.queued).toBe(0); // stopped mid-question, not after their pause
      expect(judged[0]!.callerSaid).toBe("איזה מלון");
      expect(lines.some((t) => /«איזה מלון».*judged while they spoke.*bot stopped/.test(t))).toBe(true);
      await frames(rtp, voice, 300); // the rest of the question goes straight to Gemini
      expect(live.voiced / 8).toBeGreaterThan(500);
      agent.end();
    });

    it("a late final transcript isn't waited for: the words so far are judged 250 ms after their pause", async () => {
      let calls = 0;
      const stream = {
        ready: true, open() {}, close() {}, begin() {}, audio() {}, onPartial: (_t: string) => {},
        finish: (ms?: number) => new Promise<string | null>((r) => setTimeout(() => r(null), ms ?? 2000)),
      };
      const judge = async () => {
        if (++calls === 1) throw new Error("Gemini answered HTTP 429");
        return "stop";
      };
      const { agent, rtp, lines } = await setup({ stream, judge });
      await frames(rtp, voice, 300);
      stream.onPartial("איזה מלון");
      await frames(rtp, voice, 100);
      const paused = performance.now();
      while (agent.queued > 0 && performance.now() - paused < 1500) await frames(rtp, quiet, 20);
      expect(agent.queued).toBe(0);
      expect(performance.now() - paused).toBeLessThan(800); // 200 ms of pause + 250 ms + the judge, not 2 s
      const note = lines.find((t) => /bot stopped/.test(t))!;
      expect(note).toMatch(/«איזה מלון».*\(so far\).*while they spoke: «איזה מלון» failed: Gemini answered HTTP 429/);
      agent.end();
    });

    it("'כן' judged while they spoke isn't asked again at their pause", async () => {
      const { judged, overlap } = overlapOf("כן, כן.", "continue");
      const { agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 200);
      (overlap.stream as unknown as { onPartial: (t: string) => void }).onPartial("כן כן");
      await frames(rtp, voice, 200);
      await frames(rtp, quiet, 700);
      expect(judged.map((j) => j.callerSaid)).toEqual(["כן כן"]);
      expect(agent.queued).toBeGreaterThan(0);
      expect(lines.some((t) => /«כן, כן\.».*while they spoke: «כן כן» continue \d+ms\): listening, bot went on/.test(t))).toBe(true);
      agent.end();
    });

    it("'כן כן, הבנתי' over the bot - longer than the old 600 ms - lets it go on", async () => {
      const { overlap } = overlapOf("כן כן, הבנתי", "continue");
      const { live, agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 900);
      await frames(rtp, quiet, 700);
      expect(agent.queued).toBeGreaterThan(0);
      expect(live.voiced).toBe(0);
      expect(lines.some((t) => /«כן כן, הבנתי».*bot went on/.test(t))).toBe(true);
      agent.end();
    });

    it("unclear words: the bot goes on, and Gemini gets the caller's voice once it finishes", async () => {
      const { overlap } = overlapOf("היי, פה אימ", "later");
      const { live, agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 400);
      await frames(rtp, quiet, 600);
      expect(agent.queued).toBeGreaterThan(0); // not stopped
      expect(live.voiced).toBe(0); // nothing to Gemini while the bot talks
      expect(lines.some((t) => /«היי, פה אימ».*not clear - bot went on/.test(t))).toBe(true);
      while (rtp.nextFrame()); // the bot's sentence ends
      rtp.nextFrame();
      await frames(rtp, quiet, 600); // the echo's tail passes
      expect(live.voiced / 8).toBeGreaterThan(350); // their own voice, for Gemini to hear (and ask if it didn't understand)
      expect(lines.some((t) => /unclear words over the bot \(«היי, פה אימ»\): sent to Gemini now that the bot finished/.test(t))).toBe(true);
      agent.end();
    });

    it("no words (a cough): the bot goes on, nothing is asked", async () => {
      const { judged, overlap } = overlapOf("");
      const { agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 300);
      await frames(rtp, quiet, 700);
      expect(judged).toEqual([]);
      expect(agent.queued).toBeGreaterThan(0);
      expect(lines.some((t) => /without words/.test(t))).toBe(true);
      agent.end();
    });

    it("no transcription in time: by length, as before (700 ms stops it)", async () => {
      const { overlap } = overlapOf(null);
      const { agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 700);
      await frames(rtp, quiet, 700);
      expect(agent.queued).toBe(0);
      expect(lines.some((t) => /no transcription in time.*\(by length\)/.test(t))).toBe(true);
      agent.end();
    });

    it("talking on over the bot takes the turn without waiting for the meaning", async () => {
      const { judged, overlap } = overlapOf("כן", "continue");
      const { agent, rtp } = await setup(overlap);
      await frames(rtp, voice, 2700);
      expect(agent.queued).toBe(0);
      expect(judged).toEqual([]);
      agent.end();
    });

    it("the bot ends while the words are judged: they reach Gemini, not dropped", async () => {
      let answer: (t: string) => void = () => {};
      const stream = { ready: true, open() {}, close() {}, begin() {}, audio() {}, finish: () => new Promise<string>((r) => (answer = r)) };
      const { live, agent, rtp, lines } = await setup({ stream, judge: async () => "stop" });
      await frames(rtp, voice, 300);
      await frames(rtp, quiet, 500); // judging now: no answer yet
      while (rtp.nextFrame()); // the bot's sentence ends
      rtp.nextFrame();
      await frames(rtp, quiet, 1300); // the echo's tail, then no transcript in time (TAIL_WORDS_MS): sent, as before
      expect(live.voiced / 8).toBeGreaterThan(250);
      expect(lines.some((t) => /ended while the caller's words over it were being checked.*no transcript in time - sent/.test(t))).toBe(true);
      answer("איזה מלון?"); // late: ignored
      await wait(50);
      expect(lines.filter((t) => /bot stopped/.test(t))).toEqual([]);
      agent.end();
    });

    it("a sound over the bot's end without words (16.12 08:30: 'עדיין איתי?'): not sent to Gemini", async () => {
      let answer: (t: string) => void = () => {};
      const stream = { ready: true, open() {}, close() {}, begin() {}, audio() {}, finish: () => new Promise<string>((r) => (answer = r)) };
      const { live, agent, rtp, lines } = await setup({ stream, judge: async () => "continue" });
      await frames(rtp, voice, 200);
      while (rtp.nextFrame()); // the bot's sentence ends while it is checked
      rtp.nextFrame();
      await frames(rtp, quiet, 550); // the echo's tail: the bot is done
      expect(live.voiced).toBe(0); // waits for its words
      answer(""); // no words
      await frames(rtp, quiet, 600);
      expect(live.voiced).toBe(0);
      expect(lines.some((t) => /being checked \(\d+ms\): no words \(a sound\) - not sent/.test(t))).toBe(true);
      agent.end();
    });

    it("words over the bot's end: sent as soon as their transcript says so", async () => {
      let answer: (t: string) => void = () => {};
      const stream = { ready: true, open() {}, close() {}, begin() {}, audio() {}, finish: () => new Promise<string>((r) => (answer = r)) };
      const { live, agent, rtp, lines } = await setup({ stream, judge: async () => "continue" });
      await frames(rtp, voice, 200);
      while (rtp.nextFrame());
      rtp.nextFrame();
      await frames(rtp, quiet, 550);
      expect(live.voiced).toBe(0); // waits for its words
      answer("כן");
      await frames(rtp, quiet, 100);
      expect(live.voiced / 8).toBeGreaterThan(150);
      expect(lines.some((t) => /being checked \(\d+ms\): «כן» - sent/.test(t))).toBe(true);
      agent.end();
    });

    it("a sound at the bot's end with no words (07:59 'Ja.' -> 'לא שמעתי'): not sent, even after the judge let it go", async () => {
      const { overlap } = overlapOf("");
      const { live, agent, rtp, lines } = await setup(overlap);
      await frames(rtp, voice, 200);
      while (rtp.nextFrame());
      rtp.nextFrame();
      await frames(rtp, quiet, 700);
      expect(live.voiced).toBe(0);
      expect(lines.some((t) => /over the bot's end \(\d+ms.*\): no words \(a sound\) - not sent/.test(t))).toBe(true);
      agent.end();
    });

    it("the opening is still cut by length: a 'הלו' over it doesn't stop it, the judge isn't asked", async () => {
      const { judged, overlap } = overlapOf("הלו", "stop");
      const live = new EarLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, overlap });
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("audio", Buffer.alloc(24000 * 3 * 2, 1));
      live.emit("turnComplete");
      rtp.nextFrame();
      await frames(rtp, voice, 300);
      await frames(rtp, quiet, 700);
      expect(agent.queued).toBeGreaterThan(0);
      expect(judged).toEqual([]);
      agent.end();
    });
  });

  describe("street noise (the noise filter, RNNoise)", () => {
    // a person talking (synthetic speech, 8 kHz) and car-like rumble (brown noise), as 20 ms frames
    const pcm = readFileSync(join(__dirname, "fixtures", "speech-8k.pcm"));
    const speech = new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.length - (pcm.length % 2)));
    const rumble = (ms: number, amp = 1200) => {
      let b = 0;
      return Int16Array.from({ length: (8000 * ms) / 1000 }, () => (b = (b + (Math.random() * 2 - 1) * amp) * 0.995));
    };
    const play = async (rtp: FakeRtp, audio: Int16Array, ms: number) => {
      for (let i = 0; i * 160 < (8000 * ms) / 1000 && (i + 1) * 160 <= audio.length; i++) {
        rtp.emit("audio", audio.subarray(i * 160, (i + 1) * 160));
        await wait(20);
      }
    };
    const rms = (a: Int16Array) => Math.sqrt(a.reduce((e, x) => e + (x / 32768) ** 2, 0) / a.length);
    const longAnswer = () => Buffer.alloc(24000 * 4 * 2, 1); // 4 s of the bot, at 24 kHz

    it("tells a person from noise, and takes the noise out", async () => {
      const d = await createDenoiser();
      const frames = (a: Int16Array) => Array.from({ length: Math.floor(a.length / 160) }, (_, i) => d.process(a.subarray(i * 160, (i + 1) * 160)));
      const noise = rumble(3000);
      expect(rms(noise)).toBeGreaterThan(0.02); // loud: by volume alone this is "talking"
      const n = frames(noise).slice(50); // after it learned the noise (1 s)
      expect(Math.max(...n.map((f) => f.vad))).toBeLessThan(0.5);
      expect(rms(Int16Array.from(n.flatMap((f) => [...f.samples])))).toBeLessThan(rms(noise) / 4);
      const s = frames(speech);
      expect(s.filter((f) => f.vad >= 0.5).length / s.length).toBeGreaterThan(0.4); // speech with its pauses
      d.destroy();
    });

    it("loud street noise over the bot doesn't stop it; a person talking does", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({
        live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, denoiser: await createDenoiser(),
      });
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      await play(rtp, rumble(1500), 1500);
      expect(agent.queued).toBeGreaterThan(0); // the bot goes on
      await play(rtp, speech, 1500);
      expect(agent.queued).toBe(0); // the caller cut in
      agent.end();
    });

    it("the bot's own voice coming back faint on the line (echo) doesn't stop it, with the filter too", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({
        live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0, denoiser: await createDenoiser(),
      });
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      const k = 0.012 / rms(speech); // a voice, but at echo level (below the caller-talking level)
      await play(rtp, Int16Array.from(speech, (x) => x * k), 1500);
      expect(agent.queued).toBeGreaterThan(0);
      agent.end();
    });

    it("without the filter (PHONE_DENOISE=0) the same noise stopped the bot", async () => {
      const live = new FakeLive();
      const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true }) }, openAfterSilenceMs: 0 });
      const rtp = new FakeRtp();
      agent.start(rtp);
      live.emit("audio", longAnswer());
      live.emit("turnComplete");
      rtp.nextFrame();
      await play(rtp, rumble(1500), 1500);
      expect(agent.queued).toBe(0);
      agent.end();
    });
  });

  it("voicemail: hangs up at once and plays nothing", async () => {
    const live = new FakeLive();
    const agent = new CallAgent({ live, tools: { callTool: async () => ({ ok: true, status: "ending" }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    agent.start(new FakeRtp());
    live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "voicemail" } }]);
    await wait(10);
    live.emit("audio", Buffer.alloc(4800, 1));
    expect(agent.queued).toBe(0);
    await wait(700);
    expect(reasons).toEqual(["voicemail"]);
    agent.end();
  });
  it("voicemail after the caller answered the bot twice: refused, the call goes on (14.12 23:22)", async () => {
    const live = new FakeLive();
    const tools: string[] = [];
    const agent = new CallAgent({ live, tools: { callTool: async (n: string) => (tools.push(n), { ok: true, status: "ending" }) }, openAfterSilenceMs: 0 });
    const reasons: string[] = [];
    agent.on("hangup", (r: string) => reasons.push(r));
    agent.start(new FakeRtp());
    for (const [bot, caller] of [["שלום, מדברת שירה ממישלב.", "כן, הלו"], ["רצית לשמוע על ימי העיון?", "כן, ספרי לי"]]) {
      live.emit("audio", Buffer.alloc(4800, 1)); // the bot's answer starts: what the caller said goes to the transcript
      live.emit("outputTranscript", bot);
      live.emit("turnComplete");
      live.emit("inputTranscript", caller);
    }
    live.emit("audio", Buffer.alloc(4800, 1));
    live.emit("outputTranscript", "יש לנו יום עיון ביוני.");
    live.emit("toolCall", [{ id: "1", name: "end_call", args: { reason: "voicemail", customer_said: "(silence)" } }]);
    await wait(50);
    const sent = (live.toolResponses as { response: { output: string } }[]).map((r) => JSON.parse(r.response.output));
    expect(sent).toEqual([expect.objectContaining({ ok: false, error: "not_voicemail" })]);
    expect(tools).toEqual([]);
    await wait(700);
    expect(reasons).toEqual([]);
    agent.end();
  });
});

describe("phone line: ring timeout", () => {
  it("an unanswered call is cancelled after ringTimeoutMs and ends like a no-answer", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    // @ts-expect-error plain JS module
    const { PhoneLine } = await import("../src/line.js");
    const line = new PhoneLine({ root: ROOT, env: { logDir: mkdtempSync(join(tmpdir(), "phone-")), number: "" } });
    // a SIP call that rings until it is cancelled (hangup on a ringing outgoing call = CANCEL -> 487)
    const sip = Object.assign(new EventEmitter(), { hangups: 0, answered: null as unknown as Promise<unknown>, hangup: async () => {} });
    let reject!: (e: Error) => void;
    sip.answered = new Promise((_, r) => (reject = r));
    sip.answered.catch(() => {});
    sip.hangup = async () => {
      sip.hangups++;
      reject(new Error("487 Request Terminated"));
    };
    line.registered = true;
    line.ua = { publicIp: "127.0.0.1", invite: () => sip };
    line._prepare = async (callId: string) => ({ callId, agent: { connect: async () => {}, end: () => {} }, scenario: null });

    const ended = new Promise<{ call_id: string; reason: string }>((r) => line.once("ended", r));
    const started = Date.now();
    const { call_id } = await line.dial("050-1234567", { ringTimeoutMs: 60 });
    expect(line.numberFor(call_id)).toBe("+972501234567");
    expect(line.numberFor("another-call")).toBeNull();
    const e = await ended;
    expect(e).toEqual({ call_id, reason: "no answer (0s)" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(sip.hangups).toBe(1);
    expect(line.call).toBeNull();
    expect(line.numberFor(call_id)).toBeNull();
    expect(line.recent.map((l: { text: string }) => l.text)).toContain("no answer after 0s: cancelling");
  });
});
