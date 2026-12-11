// A summary of the call so far, for the bot itself (Guy, 11.12): when the context nears the trim, the oldest turns go
// (gemini-live.js) - the summary goes in first, so the bot goes on without a break. Made by a small Gemini text model
// from the transcript the line keeps (call-agent.js), while the call goes on: nobody waits for it.

const MODELS = ['gemini-3.1-flash-lite', 'gemini-flash-lite-latest']; // as the server's summaries: the first answer wins
const URL = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const INSTRUCTIONS =
  'זה תמלול של שיחת טלפון שעדיין נמשכת, בין נציגה (בוט) של מכללת מישלב ללקוח, על ימי עיון לחשבי שכר. ' +
  'לסכם בעברית, לנציגה עצמה, מה כבר קרה בשיחה – כדי שתוכל להמשיך מאותה נקודה בלי לחזור על דברים: ' +
  'מה הלקוח רוצה או מעדיף (זום או מלון, חודש, נושא), אילו ימים הוצעו ואילו הוא אישר, מה שאל ומה נענה, ' +
  'מה כבר נאמר לו (ההטבה, שאלת פרטי או חברה) ומה ענה, מה נשלח לו, ומה עוד פתוח – על מה מחכים לתשובה שלו. ' +
  'כל פריט – משפט קצר אחד. לא להמציא שום דבר שלא נאמר. בין 3 ל-8 פריטים.';

/** (lines: { who: 'lead' | 'agent', text }[]) => Promise<string[]>: the summary's items, or throws. */
export function geminiTalkSummarizer({ apiKey, models = MODELS, timeoutMs = 15000, fetchImpl = fetch }) {
  const ask = async (model, text) => {
    const res = await fetchImpl(URL(model), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text }] }],
        generationConfig: {
          temperature: 0,
          thinkingConfig: { thinkingLevel: 'minimal' },
          responseMimeType: 'application/json',
          responseSchema: { type: 'OBJECT', properties: { items: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['items'] },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Gemini answered HTTP ${res.status}`);
    const body = await res.json();
    const part = (body.candidates?.[0]?.content?.parts ?? []).find((p) => p.text && !p.thought)?.text ?? '';
    const items = JSON.parse(part).items;
    if (!Array.isArray(items) || !items.length) throw new Error('no items in the answer');
    return items.map(String);
  };
  return async (lines) => {
    const talk = lines.map((l) => `${l.who === 'lead' ? 'לקוח' : 'נציגה'}: ${l.text}`).join('\n');
    return Promise.any(models.map((m) => ask(m, `${INSTRUCTIONS}\n\nהתמלול:\n${talk}`)));
  };
}
