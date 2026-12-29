import { readFileSync } from "node:fs";
import { activeSentences, applyToAddressRules } from "./sentences";
import { join } from "node:path";

/**
 * The customer's grammatical gender, decided once before the call (Guy, Nov 2026): the bot used to decide it
 * sentence by sentence from the name and switched between masculine and feminine mid-call ("רועי" heard "לָךְ").
 * A small text model reads the first name; any failure or doubt is "unknown" -> the bot speaks gender-neutral.
 */
export const GENDERS = ["male", "female", "unknown"] as const;
export type Gender = (typeof GENDERS)[number];

/**
 * The gender of a first name; `spoken(name)` after it: the name with its vowels (ניקוד) as said in Israel, from the
 * same answer - the bot said names wrong ("אפי" as Affi, Guy 30.11). undefined: not known (no answer, or the vowelled
 * name's letters were not the name's).
 */
export type GenderClassifier = ((name: string) => Promise<Gender>) & {
  spoken?: (name: string) => string | undefined;
  /** the first name inside the name as written in Gold ("אביטבול אלישע" -> "אלישע"); undefined: not known */
  first?: (name: string) => string | undefined;
  /** true: what Gold has in the name field is no person's name ("אין שם", "לקוח") - the bot greets without one */
  notName?: (name: string) => boolean;
};

/**
 * The first name Gemini found, only if it is one of the name's words (or a run of them: "בת שבע"); else undefined
 * and the caller keeps the first word. Gold has the family name first at times: the bot said "היי אביטבול" (27.12).
 */
export function checkedFirst(name: string, first: unknown): string | undefined {
  if (typeof first !== "string") return undefined;
  const f = first.trim().split(/\s+/).join(" ");
  const words = name.trim().split(/\s+/);
  if (!f || words.length < 2) return undefined;
  for (let i = 0; i < words.length; i++)
    for (let j = i + 1; j <= words.length; j++) if (words.slice(i, j).join(" ") === f) return f;
  return undefined;
}

/** Hebrew vowel points and cantillation marks: a name's letters without them. */
const NIKUD = /[֑-ׇ]/g;
export const withoutNikud = (s: string) => s.replace(NIKUD, "");

/** The vowelled name, only if it is the same name: the same letters once the vowels are taken out. */
export function checkedSpoken(name: string, spoken: unknown): string | undefined {
  if (typeof spoken !== "string") return undefined;
  const s = spoken.trim();
  return s && s !== name && withoutNikud(s) === name ? s : undefined;
}

// gemini-2.5-flash-lite: 404 "no longer available to new users" (Nov 2026). The 3.1 lite models with minimal thinking
// answer in ~1 s, but under Google's load some requests hang or get 503: two models are asked at once and the first
// answer wins; if both fail, once more. (3.5 lite, Google's suggestion, took 13-28 s at times.)
// 8.12: both lite models timed out on every call while Gemini itself worked - the regular flash model races too.
const MODELS = ["gemini-3.1-flash-lite", "gemini-flash-lite-latest", "gemini-flash-latest"];
const URL = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

/** Gemini text call with a closed answer (JSON enum). Cached per name; "unknown" on any error or timeout. */
export function geminiGenderClassifier(opts: {
  apiKey: string;
  models?: string[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** why a name came back "unknown" because of a failure (default: console.warn, i.e. the dashboard's log) */
  onError?: (text: string) => void;
}): GenderClassifier {
  const onError = opts.onError ?? ((text: string) => console.warn(text));
  const cache = new Map<string, Gender>();
  const spokenCache = new Map<string, string>();
  const firstCache = new Map<string, string>();
  const notNames = new Set<string>();
  const doFetch = opts.fetchImpl ?? fetch;
  const models = opts.models ?? MODELS;
  const classify: GenderClassifier = async (firstName) => {
    const name = firstName.trim();
    if (!name) return "unknown";
    const hit = cache.get(name);
    if (hit) return hit;
    // the first answer with the vowelled name (one model writes it without its vowel letters - רֹעִי for רועי - and
    // that is refused); none has it: the first answer at all, for the gender
    const askAll = () => {
      const answers = models.map((m) => ask(m, name));
      const vowelled = answers.map((p) => p.then((r) => (r.spoken ? r : Promise.reject(new Error("no vowelled name")))));
      return Promise.any(vowelled).catch(() => Promise.any(answers));
    };
    let gender: Gender = "unknown";
    try {
      const r = await askAll().catch(askAll);
      gender = r.gender;
      if (r.spoken) spokenCache.set(name, r.spoken);
      if (r.first) firstCache.set(name, r.first);
      if (r.notName) notNames.add(name);
    } catch (err) {
      // every model failed twice (network / timeout / HTTP error / bad JSON): speak gender-neutral. Each model's own
      // reason in the log (8.12: only "timeout" was there, and nobody could tell a quota from a slow model)
      const errors = err instanceof AggregateError ? (err.errors as Error[]) : [err as Error];
      const why = errors.map((e, i) => `${models[i % models.length] ?? "?"}: ${e?.message ?? e}`).join(" · ");
      onError(`gender of "${name}" unknown: ${why}`);
    }
    if (gender !== "unknown") cache.set(name, gender); // an error is not cached: the next call asks again
    return gender;
  };
  classify.spoken = (n) => spokenCache.get(n.trim());
  classify.first = (n) => firstCache.get(n.trim());
  classify.notName = (n) => notNames.has(n.trim());
  return classify;

  async function ask(model: string, name: string): Promise<{ gender: Gender; spoken?: string; first?: string; notName?: boolean }> {
    const several = /\s/.test(name);
    const res = await doFetch(URL(model), {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        contents: [
          {
            role: "user",
            parts: [
              {
                text:
                  (several
                    ? `The name of an Israeli customer as written in a sign-up form: "${name}". It may be the first name ` +
                      `then the family name, or the family name first (e.g. "אביטבול אלישע": the first name is אלישע). ` +
                      `Write the first name exactly as it appears there (first_name). About that first name: `
                    : `First name of an Israeli customer: "${name}". `) +
                  `Is it a person's name at all (is_name)? Gold's name field sometimes holds a placeholder instead ` +
                  `(e.g. "אין שם", "ללא שם", "לקוח", "---"): then is_name is false and the gender is "unknown". ` +
                  `Is this a man's or a woman's name? ` +
                  `Answer "unknown" if it is commonly used for both (e.g. שי, טל, נוי) or you are not sure. ` +
                  `Also write the same name with full Hebrew vowel points (ניקוד) as it is usually pronounced in Israel ` +
                  `(e.g. אפי -> אֶפִי, רועי -> רוֹעִי) - the same letters, only the points added.`,
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
          // "minimal" only on the lite models: the regular flash refuses it (HTTP 400, 8.12)
          thinkingConfig: { thinkingLevel: model.includes("lite") ? "minimal" : "low" },
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              is_name: { type: "BOOLEAN" },
              gender: { type: "STRING", enum: [...GENDERS] },
              nikud: { type: "STRING" },
              ...(several && { first_name: { type: "STRING" } }),
            },
            required: ["gender"],
          },
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 4000), // before dialing: the customer doesn't wait on it
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 120)}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[] };
    const parts = body.candidates?.[0]?.content?.parts ?? [];
    const text = parts.find((p) => p.text && !p.thought)?.text ?? "";
    const answer = JSON.parse(text) as { is_name?: unknown; gender?: string; nikud?: unknown; first_name?: unknown };
    // a placeholder, not a name (29.12: the bot said "היי אין שם"): no name, no vowels, no gender
    if (answer.is_name === false) return { gender: "unknown", notName: true };
    const g = answer.gender;
    // the vowelled name is the first name's: checked against it (one word: the name itself)
    const first = several ? checkedFirst(name, answer.first_name) : undefined;
    return { gender: GENDERS.includes(g as Gender) ? (g as Gender) : "unknown", spoken: checkedSpoken(first ?? name, answer.nikud), ...(first && { first }) };
  }
}

/** The fact for customer_context when Gold has no name: the bot greets without one ("היי, כאן ..."). */
export function noNameFactHe(gender: Gender): string {
  const g = gender === "male" ? " הלקוח גבר." : gender === "female" ? " הלקוחה אישה." : " לא ידוע אם הלקוח גבר או אישה.";
  return `אין לנו את שם הלקוח – לפנות בלי שם ("היי, כאן …"), לא להמציא שם ולא לשאול לשמו.${g}`;
}

/** The fact for customer_context (the prompt says what to do with it). */
export function genderFactHe(firstName: string, gender: Gender, spoken?: string): string {
  // how the name is said, with its vowels (Guy, 30.11: names said wrong)
  const name = spoken ? `${firstName} (נהגה: ${spoken})` : firstName;
  // only the fact: how to speak to this gender is in the prompt (addressRulesHe). The lists of words to avoid that were
  // here named the feminine forms in a man's call, and the voice still said "לָךְ" to Ofer (Guy, Dec 2026)
  if (gender === "male") return `הלקוח ${name} – גבר.`;
  if (gender === "female") return `הלקוחה ${name} – אישה.`;
  return `לא ידוע אם ${name} גבר או אישה.`;
}

/**
 * The prompt's address rules for this customer only (config/address/<gender>.md -> {{address_rules}}): a man's call
 * holds no feminine form and no list of words to avoid, only how to speak to him (Guy, Dec 2026). Read per call, so an
 * edit applies without a restart; a missing file -> "" (the prompt still says the gender is in "הקשר השיחה").
 */
export function addressRulesHe(addressDir: string | undefined, gender: Gender): string {
  if (!addressDir) return "";
  try {
    // the fixed sentences: the version activated in the dashboard (sentences.ts), else the file's own
    return applyToAddressRules(readFileSync(join(addressDir, `${gender}.md`), "utf8").trimEnd(), gender, activeSentences.overrides);
  } catch {
    return "";
  }
}
