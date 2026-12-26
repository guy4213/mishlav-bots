/**
 * The AI that words a sentence written in the dashboard by the bot's rules (sentences.ts): the same rules the bot
 * gets - the prompt's language and style, and how to speak to each gender (config/address) - read from the files, so
 * there is one source. A sentence by gender comes back in three versions (a man, a woman, unknown); a closing in
 * one, gender-neutral. Then the code checks it again (checkSentence), without AI.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { originalText, SENTENCE_GENDERS, type SentenceDef, type SentenceGender, type SentenceText } from "./sentences";

export type SentenceWriter = (def: SentenceDef, wish: string) => Promise<SentenceText>;

const URL = (model: string) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const GENDER_HE: Record<SentenceGender, string> = { male: "לגבר", female: "לאישה", unknown: "כשלא ידוע אם גבר או אישה" };

/** The prompt's sections on how the bot speaks (language, style). */
function speakingRules(root: string): string {
  const prompt = readFileSync(join(root, "config", "prompt.md"), "utf8");
  const section = (title: string) => new RegExp(`^# ${title}[^\\n]*\\n([\\s\\S]*?)(?=^# )`, "m").exec(prompt)?.[0] ?? "";
  return [section("שפה"), section("סגנון")].join("\n").replace(/\{\{bot_name\}\}/g, "הבוט");
}
/** How to speak to a gender, without its list of fixed sentences (those are what is being written). */
function genderRules(root: string, g: SentenceGender): string {
  const file = readFileSync(join(root, "config", "address", `${g}.md`), "utf8");
  return file.split(/^\s*- המשפטים הקבועים/m)[0]!.trim();
}

export function geminiSentenceWriter(opts: { apiKey: string; root: string; model?: string; fetchImpl?: typeof fetch; timeoutMs?: number }): SentenceWriter {
  const model = opts.model ?? "gemini-flash-latest";
  const doFetch = opts.fetchImpl ?? fetch;
  return async (def, wish) => {
    const original = originalText(def, join(opts.root, "config", "address"));
    const genders: (SentenceGender | "all")[] = "all" in original ? ["all"] : [...SENTENCE_GENDERS];
    const rulesOf = (g: SentenceGender | "all") => genderRules(opts.root, g === "all" ? "unknown" : g);
    const task = [
      "את כותבת משפט קבוע שבוט טלפוני של מכללת מישלב אומר ללקוח מילה במילה. הבוט מדבר על עצמו בלשון נקבה.",
      `המשפט: "${def.name}" – ${def.when}.`,
      "",
      "מה שהמכללה רוצה שהבוט יגיד (בשפה שלהם – לנסח מחדש):",
      wish,
      "",
      "המשפט היום (לדוגמה, וכדי לשמור על מה שהוא עושה בשיחה):",
      ...genders.map((g) => `- ${g === "all" ? "לכולם" : GENDER_HE[g]}: "${(original as Record<string, string>)[g]}"`),
      "",
      "הכללים – חובה:",
      "- לשמור על הכוונה של המכללה, אבל לנסח לפי כללי הבוט למטה. מה שסותר אותם (הבטחות, הגזמות, \"הכי טובים\", מחיר או הנחה שלא נאמרו) – להשמיט.",
      "- משפט אחד או שניים, קצרים, לטלפון. בלי מירכאות ובלי ירידת שורה.",
      "- חלק בסוגריים משולשים במשפט היום (למשל <היום שבחר>) – הבוט ממלא אותו בשיחה (את מה שהלקוח בחר). הוא חייב להופיע במשפט החדש בדיוק כמו שהוא, אותו מספר פעמים – גם אם המכללה לא כתבה אותו. לא להוסיף חלקים כאלה שאין במשפט היום.",
      "- אם המשפט היום נגמר בשאלה – גם החדש נגמר בשאלה, על אותו עניין (למשל \"פרטי או דרך החברה?\"), כי הלקוח עונה עליה.",
      ...(genders[0] === "all"
        ? ["- זה משפט סיום: אחריו נוסף לבד \"יום נעים, להתראות.\" – לא לכתוב פרידה או \"להתראות\".", "- משפט אחד לכולם: לא לפנות בזכר או בנקבה."]
        : ["- שלוש גרסאות: לגבר, לאישה, וכשלא ידוע – כל אחת לפי הכללים שלה."]),
      "",
      speakingRules(opts.root),
      ...genders.map((g) => `\n## איך פונים ${g === "all" ? "(לא ידוע אם גבר או אישה)" : GENDER_HE[g]}\n${rulesOf(g)}`),
    ].join("\n");
    const props = Object.fromEntries(genders.map((g) => [g, { type: "STRING" }]));
    const res = await doFetch(URL(model), {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: task }] }],
        generationConfig: {
          temperature: 0.3,
          responseMimeType: "application/json",
          responseSchema: { type: "OBJECT", properties: props, required: genders },
        },
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30000),
    });
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const body = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    const out = JSON.parse(text) as Record<string, string>;
    const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    return genders[0] === "all"
      ? { all: clean(out.all) }
      : { male: clean(out.male), female: clean(out.female), unknown: clean(out.unknown) };
  };
}
