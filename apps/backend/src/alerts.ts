/**
 * The system's alerts (Guy, 13.12): what would stop the bot before anyone notices - credits running out (ElevenLabs,
 * Zadarma), a service down (the judge of the caller's words over the bot fell back to length), a WhatsApp that didn't
 * go out. Each is a red bar at the top of the admins' dashboard while it holds, and a WhatsApp to the phone in the
 * admins' settings (template settings.whatsapp.alert_template; none yet: the dashboard only). The same alert is sent
 * again only after REPEAT_MS; an event (not a balance) is dropped from the bar after EVENT_TTL_MS.
 */
import { createHash, createHmac } from "node:crypto";

export interface Alert {
  key: string;
  text: string;
  since: string;
  /** a balance holds until a check says otherwise; an event fades after EVENT_TTL_MS */
  kind: "state" | "event";
}

export const REPEAT_MS = 6 * 3600_000;
export const EVENT_TTL_MS = 6 * 3600_000;
export const CHECK_EVERY_MS = 3600_000;
/** ElevenLabs: alert below this share of the month's credits left */
export const ELEVENLABS_LOW = 0.1;
/** Zadarma: alert below this balance (the account's currency) */
export const ZADARMA_LOW = 5;

type Log = (text: string) => void;

/** The last balance seen at a provider (the settings screen's "יתרות" card). */
export interface Balance {
  key: string;
  text: string;
  /** under the alert's threshold */
  low: boolean;
  checked: string;
}

export class Alerts {
  #active = new Map<string, Alert & { at: number }>();
  #balances = new Map<string, Balance>();
  #sentAt = new Map<string, number>();

  constructor(
    private o: {
      now?: () => Date;
      log?: Log;
      /** sends one alert's text to the admins (WhatsApp); false: not sent (no template / phone yet) */
      send?: (text: string) => Promise<boolean>;
    } = {},
  ) {}

  #now() {
    return (this.o.now?.() ?? new Date()).getTime();
  }

  raise(key: string, text: string, kind: Alert["kind"] = "event") {
    const now = this.#now();
    const had = this.#active.get(key);
    this.#active.set(key, { key, text, kind, since: had?.since ?? new Date(now).toISOString(), at: now });
    if (!had) this.o.log?.(`🚨 alert: ${text}`);
    const last = this.#sentAt.get(key);
    if (last !== undefined && now - last < REPEAT_MS) return;
    this.#sentAt.set(key, now);
    void (this.o.send?.(text) ?? Promise.resolve(false))
      .then((sent) => sent && this.o.log?.(`🚨 alert sent on WhatsApp: ${key}`))
      .catch((err: Error) => this.o.log?.(`🚨 alert not sent on WhatsApp (${key}): ${err.message}`));
  }

  clear(key: string) {
    if (this.#active.delete(key)) this.o.log?.(`✓ alert over: ${key}`);
    this.#sentAt.delete(key);
  }

  balance(key: string, text: string, low: boolean) {
    this.#balances.set(key, { key, text, low, checked: new Date(this.#now()).toISOString() });
  }

  balances(): Balance[] {
    return [...this.#balances.values()];
  }

  list(): Alert[] {
    const now = this.#now();
    for (const [k, a] of this.#active) if (a.kind === "event" && now - a.at > EVENT_TTL_MS) this.#active.delete(k);
    return [...this.#active.values()].map(({ at: _at, ...a }) => a);
  }
}

/** ElevenLabs' credits this month: alert below ELEVENLABS_LOW left. */
export async function checkElevenLabs(key: string, alerts: Alerts, fetchImpl: typeof fetch = fetch) {
  try {
    const res = await fetchImpl("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(15000) });
    if (res.status === 401) {
      // a key made for the transcription only may not read the account (13.12): it still transcribes - no alert
      const body = (await res.json().catch(() => ({}))) as { detail?: { status?: string } };
      if (body.detail?.status === "missing_permissions") {
        alerts.clear("elevenlabs");
        return alerts.balance("elevenlabs", "למפתח אין הרשאה לראות את היתרה (ב-ElevenLabs: הרשאת User → Read למפתח). התמלול עובד", false);
      }
      return alerts.raise("elevenlabs", "ElevenLabs דחו את המפתח בבדיקת היתרה – כדאי לבדוק שהמפתח בתוקף", "state");
    }
    if (!res.ok) return; // a passing hiccup: the next check
    const b = (await res.json()) as { character_count?: number; character_limit?: number };
    if (!b.character_limit) return;
    const left = Math.max(0, b.character_limit - (b.character_count ?? 0));
    const low = left / b.character_limit < ELEVENLABS_LOW;
    alerts.balance("elevenlabs", `נשארו ${Math.round((left / b.character_limit) * 100)}% מהקרדיטים של החודש (${left.toLocaleString("en")} מתוך ${b.character_limit.toLocaleString("en")})`, low);
    if (low) {
      alerts.raise("elevenlabs", `ב-ElevenLabs נשארו ${Math.round((left / b.character_limit) * 100)}% מהקרדיטים של החודש (${left.toLocaleString("en")} מתוך ${b.character_limit.toLocaleString("en")})`, "state");
    } else alerts.clear("elevenlabs");
  } catch {
    // no answer: the next check
  }
}

/**
 * Zadarma's balance (the calls stop when it runs out). Its API signs each request:
 * Authorization: key:base64(hex(hmac_sha1(secret, method + params + md5(params)))).
 */
export async function checkZadarma(key: string, secret: string, alerts: Alerts, fetchImpl: typeof fetch = fetch) {
  const method = "/v1/info/balance/";
  const params = "";
  const hex = createHmac("sha1", secret).update(method + params + createHash("md5").update(params).digest("hex")).digest("hex");
  const sign = Buffer.from(hex).toString("base64");
  try {
    const res = await fetchImpl(`https://api.zadarma.com${method}`, { headers: { Authorization: `${key}:${sign}` }, signal: AbortSignal.timeout(15000) });
    const b = (await res.json().catch(() => ({}))) as { status?: string; balance?: number | string; currency?: string; message?: string };
    if (res.status === 401 || res.status === 403) return alerts.raise("zadarma", "המפתח של זדרמה (API) לא עובד – אי אפשר לבדוק את היתרה", "state");
    if (!res.ok || b.status !== "success") return;
    const balance = Number(b.balance);
    if (!Number.isFinite(balance)) return;
    alerts.balance("zadarma", `${balance.toFixed(2)} ${b.currency ?? ""}`.trim(), balance < ZADARMA_LOW);
    if (balance < ZADARMA_LOW) alerts.raise("zadarma", `היתרה בזדרמה נמוכה: ${balance.toFixed(2)} ${b.currency ?? ""} – כשהיא נגמרת השיחות נעצרות`.trim(), "state");
    else alerts.clear("zadarma");
  } catch {
    // no answer: the next check
  }
}

/** The hourly checks (and one a minute after start). Returns a stop function. */
export function startChecks(
  env: NodeJS.ProcessEnv,
  alerts: Alerts,
  log: Log,
): () => void {
  const run = async () => {
    if (env.ELEVENLABS_API_KEY) await checkElevenLabs(env.ELEVENLABS_API_KEY, alerts);
    if (env.ZADARMA_API_KEY && env.ZADARMA_API_SECRET) await checkZadarma(env.ZADARMA_API_KEY, env.ZADARMA_API_SECRET, alerts);
  };
  if (!env.ZADARMA_API_KEY || !env.ZADARMA_API_SECRET) log("alerts: Zadarma's balance isn't checked (no ZADARMA_API_KEY / ZADARMA_API_SECRET)");
  const first = setTimeout(() => void run(), 60_000);
  const every = setInterval(() => void run(), CHECK_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
