import { describe, expect, it } from "vitest";
import { SupabaseContacts } from "../src/contacts";
import { buildServer } from "../src/server";
import { FIXED_NOW, testConfig } from "./helpers";

const KEY = "vc-key";
const BOT_CALLED = "+972501234567";

async function setup(opts: { layers?: boolean; ips?: string[]; lookup?: (n: string) => Promise<boolean>; keyInDb?: boolean } = {}) {
  const config = testConfig();
  config.settings.voicenter_layer = {
    ivr_layer: opts.layers === false ? null : 12,
    rep_layer: opts.layers === false ? null : 2,
    allowed_ips: opts.ips ?? [],
    timeout_ms: 1000,
  };
  const asked: string[] = [];
  const contacts = {
    botCalled: async (n: string) => {
      asked.push(n);
      return opts.lookup ? opts.lookup(n) : n === BOT_CALLED;
    },
    serverSecret: async (name: string) => (name === "voicenter_layer_key" ? KEY : null),
  };
  const app = await buildServer(config, { now: () => FIXED_NOW, logger: false, env: opts.keyInDb ? {} : { VOICENTER_LAYER_KEY: KEY }, contacts: contacts as never });
  const call = (caller: unknown, key: string | null = KEY) =>
    app.inject({
      method: "POST",
      url: `/api/voicenter/layer${key === null ? "" : `?key=${key}`}`,
      payload: { METHOD: "IVR_LAYER_INPUT", DATA: { DID: "035262135", CALLER_ID: caller, IVR_UNIQUE_ID: "u1", DTMF: "0", LAYER_ID: "1", PREVIOUS_LAYER_ID: "1" } },
    });
  return { call, asked };
}

describe("Voicenter's External Layer: the office line asks where to send a call (Guy, 28.12)", () => {
  it("a number the bot called -> the 'press 1' layer; anyone else -> the rep's layer (no dashboard login needed)", async () => {
    const { call, asked } = await setup();
    expect((await call("0501234567")).json()).toEqual({ STATUS: 0, ACTION: "GO_TO_LAYER", LAYER: 12 });
    expect((await call("0529999999")).json()).toEqual({ STATUS: 0, ACTION: "GO_TO_LAYER", LAYER: 2 });
    expect(asked).toEqual([BOT_CALLED, "+972529999999"]);
  });

  it("a hidden or foreign number, or a broken request -> the rep's layer, without a lookup", async () => {
    const { call, asked } = await setup();
    for (const caller of ["", "anonymous", undefined]) expect((await call(caller)).json()).toMatchObject({ LAYER: 2 });
    expect(asked).toEqual([]);
  });

  it("the database fails or is slow -> the rep's layer: the office line never gets stuck", async () => {
    const { call } = await setup({ lookup: async () => Promise.reject(new Error("timeout")) });
    expect((await call("0501234567")).json()).toEqual({ STATUS: 0, ACTION: "GO_TO_LAYER", LAYER: 2 });
  });

  it("no key, a wrong key, an address not allowed: refused; layers not set: not configured", async () => {
    const { call } = await setup();
    expect((await call("0501234567", null)).statusCode).toBe(401);
    expect((await call("0501234567", "wrong")).statusCode).toBe(401);
    expect((await (await setup({ ips: ["1.2.3.4"] })).call("0501234567")).statusCode).toBe(403);
    expect((await (await setup({ layers: false })).call("0501234567")).json()).toMatchObject({ STATUS: 1, error: "not_configured" });
  });

  it("the key kept in the database (server_secrets) when the server's .env has none (Guy, 29.12)", async () => {
    const { call } = await setup({ keyInDb: true });
    expect((await call("0501234567")).json()).toMatchObject({ STATUS: 0, ACTION: "GO_TO_LAYER", LAYER: 12 });
    expect((await call("0501234567", "wrong")).statusCode).toBe(401);
  });

  it("the lookup asks Supabase for a dialer call to the number, with its own timeout", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return new Response(urls.length === 1 ? '[{"call_id":"c1"}]' : "[]");
    }) as unknown as typeof fetch;
    const s = new SupabaseContacts("https://x.supabase.co", "k", fetchImpl);
    expect(await s.botCalled(BOT_CALLED, 1000)).toBe(true);
    expect(await s.botCalled("+972529999999", 1000)).toBe(false);
    expect(urls[0]).toBe("https://x.supabase.co/rest/v1/calls?select=call_id&origin=eq.dialer&number=eq.%2B972501234567&limit=1");
  });
});
