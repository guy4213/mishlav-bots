import { describe, expect, it } from "vitest";
import { Alerts, checkElevenLabs, checkZadarma, EVENT_TTL_MS, REPEAT_MS } from "../src/alerts";

const clock = () => {
  const t = { now: new Date("2026-12-13T10:00:00Z").getTime() };
  return { t, now: () => new Date(t.now) };
};
const json = (status: number, body: unknown) => (async () => ({ ok: status < 400, status, json: async () => body })) as unknown as typeof fetch;

describe("the system's alerts (13.12)", () => {
  it("on the dashboard while it holds; sent once, again only after a while", async () => {
    const { t, now } = clock();
    const sent: string[] = [];
    const a = new Alerts({ now, send: async (x) => (sent.push(x), true) });
    a.raise("zadarma", "low");
    a.raise("zadarma", "low");
    await Promise.resolve();
    expect(sent).toEqual(["low"]);
    expect(a.list().map((x) => x.key)).toEqual(["zadarma"]);
    t.now += REPEAT_MS;
    a.raise("zadarma", "still low");
    expect(sent).toEqual(["low", "still low"]);
    a.clear("zadarma");
    expect(a.list()).toEqual([]);
  });

  it("an event fades from the bar after a while; a balance stays until a check clears it", () => {
    const { t, now } = clock();
    const a = new Alerts({ now });
    a.raise("whatsapp", "not sent");
    a.raise("zadarma", "low", "state");
    t.now += EVENT_TTL_MS + 1;
    expect(a.list().map((x) => x.key)).toEqual(["zadarma"]);
  });

  it("ElevenLabs: under 10% of the month's credits left -> alert; enough -> cleared", async () => {
    const a = new Alerts();
    await checkElevenLabs("k", a, json(200, { character_count: 95_000, character_limit: 100_000 }));
    expect(a.list()[0]?.text).toContain("5%");
    expect(a.balances()[0]).toMatchObject({ key: "elevenlabs", low: true });
    await checkElevenLabs("k", a, json(200, { character_count: 10_000, character_limit: 100_000 }));
    expect(a.list()).toEqual([]);
  });

  it("ElevenLabs: a key for the transcription only (no permission to read the account) is no alert", async () => {
    const a = new Alerts();
    await checkElevenLabs("k", a, json(401, { detail: { status: "missing_permissions", message: "missing user_read" } }));
    expect(a.list()).toEqual([]);
    expect(a.balances()[0]?.text).toContain("אין הרשאה");
    await checkElevenLabs("k", a, json(401, { detail: { status: "invalid_api_key" } }));
    expect(a.list()[0]?.key).toBe("elevenlabs");
  });

  it("Zadarma: a low balance -> alert, signed as its API wants", async () => {
    const a = new Alerts();
    let auth = "";
    const f = (async (_u: string, init: { headers: Record<string, string> }) => {
      auth = init.headers.Authorization ?? "";
      return { ok: true, status: 200, json: async () => ({ status: "success", balance: "3.20", currency: "USD" }) };
    }) as unknown as typeof fetch;
    await checkZadarma("key", "secret", a, f);
    expect(auth).toMatch(/^key:[A-Za-z0-9+/=]+$/);
    expect(a.list()[0]?.text).toContain("3.20 USD");
    expect(a.balances()[0]).toMatchObject({ key: "zadarma", text: "3.20 USD", low: true });
    await checkZadarma("key", "secret", a, json(200, { status: "success", balance: 40, currency: "USD" }));
    expect(a.list()).toEqual([]);
  });
});
