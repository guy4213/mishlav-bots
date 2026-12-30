// The Gemini Live models the phone line can run, with a Hebrew word each for the dashboard (Guy, 1.12: compare them
// on test calls, then pick one for every call). The default stays 3.1 until a test shows a better one.
// - 3.1: what the line has run on since November.
// - 3.8: newer; it doesn't wait for a tool's answer by default, so the line asks it to (gemini-live.js).
// - 3.8 Extended: thinks before answering (thinking level low, for the delay); it refuses to wait for tools, so it may
//   talk while the link is being sent or say a goodbye twice. Experimental.
// - 4 Live: Google's newest (Dec 2026), tried on test calls (Guy, 16.12). Runs on its own files, apart from the rest
//   (gemini-live-4.js, call-agent-4.js): picking it changes nothing for calls on the other models.
// - Live 1: Google's stable model from 16.12, the upgrade from 4 Live; runs on 4 Live's files (Guy, 30.12).
export const DEFAULT_PHONE_MODEL = 'gemini-3.1-flash-live-preview';
export const MODEL_HE = {
  'gemini-3.1-flash-live-preview': '3.1 – הנוכחי',
  'gemini-3.8-live': '3.8 – חדש יותר',
  'gemini-3.8-live-extended-thinking': '3.8 Extended – חושב לפני שעונה, איטי יותר (ניסיוני)',
  'gemini-4-live': '4 Live (ניסיוני)',
  'gemini-live-1': 'Live 1 – החדש ביותר, מדצמבר (ניסיוני)',
};
export const PHONE_MODELS = Object.keys(MODEL_HE);
