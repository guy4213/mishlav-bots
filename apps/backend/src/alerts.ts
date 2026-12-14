/**
 * The system's alerts (Guy, 13.12): what would stop the bot before anyone notices - ElevenLabs' credits running out
 * (Zadarma's balance: no alert, Guy 14.12), a service down (the judge of the caller's words over the bot fell back to length), a WhatsApp that didn't
 * go out. Each is a red bar at the top of the admins' dashboard while it holds, and a WhatsApp to the phone in the
 * admins' settings (template settings.whatsapp.alert_template; none yet: the dashboard only). The same alert is sent
 * again only after REPEAT_MS; an event (not a balance) is dropped from the bar after EVENT_TTL_MS.
 */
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

/**
 * ElevenLabs' credits this month: alert below ELEVENLABS_LOW left. Every check leaves a line in the balances card -
 * the balance, or why there is none (14.12: "not checked yet" hid a missing key / an error). Returns that line.
 */
export async function checkElevenLabs(key: string, alerts: Alerts, fetchImpl: typeof fetch = fetch): Promise<string> {
  const note = (text: string, low = false) => (alerts.balance("elevenlabs", text, low), text);
  let res: Response;
  try {
    res = await fetchImpl("https://api.elevenlabs.io/v1/user/subscription", { headers: { "xi-api-key": key }, signal: AbortSignal.timeout(15000) });
  } catch (err) {
    return note(`לא נבדק: אין תשובה מ-ElevenLabs (${(err as Error).message}) – ננסה שוב בעוד שעה`); // the next check
  }
  const body = (await res.json().catch(() => ({}))) as { detail?: { status?: string }; character_count?: number; character_limit?: number };
  if (res.status === 401) {
    // a key made for the transcription only may not read the account (13.12): it still transcribes - no alert
    if (body.detail?.status === "missing_permissions") {
      alerts.clear("elevenlabs");
      return note("למפתח אין הרשאה לראות את היתרה (ב-ElevenLabs: הרשאת User → Read למפתח). התמלול עובד");
    }
    alerts.raise("elevenlabs", "ElevenLabs דחו את המפתח בבדיקת היתרה – כדאי לבדוק שהמפתח בתוקף", "state");
    return note("ElevenLabs דחו את המפתח (HTTP 401)", true);
  }
  if (!res.ok) return note(`לא נבדק: ElevenLabs ענו HTTP ${res.status} – ננסה שוב בעוד שעה`); // a passing hiccup
  if (!body.character_limit) return note("בחשבון אין מגבלת קרדיטים");
  const left = Math.max(0, body.character_limit - (body.character_count ?? 0));
  const low = left / body.character_limit < ELEVENLABS_LOW;
  const text = `נשארו ${Math.round((left / body.character_limit) * 100)}% מהקרדיטים של החודש (${left.toLocaleString("en")} מתוך ${body.character_limit.toLocaleString("en")})`;
  if (low) alerts.raise("elevenlabs", `ב-ElevenLabs ${text}`, "state");
  else alerts.clear("elevenlabs");
  return note(text, low);
}

/** The hourly checks (and one a minute after start); each one's result in the server's log. Returns a stop function. */
export function startChecks(env: NodeJS.ProcessEnv, alerts: Alerts, log: Log = () => {}): () => void {
  const key = env.ELEVENLABS_API_KEY;
  if (!key) alerts.balance("elevenlabs", "לא נבדק: אין מפתח ElevenLabs בשרת הזה (ELEVENLABS_API_KEY ב-.env)", false);
  const run = async () => {
    if (key) log(`balances: ElevenLabs – ${await checkElevenLabs(key, alerts)}`);
  };
  const first = setTimeout(() => void run(), 60_000);
  const every = setInterval(() => void run(), CHECK_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
