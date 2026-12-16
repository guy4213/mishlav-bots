// More voices for Gemini 4 Live only (Guy, 16.12). Calls on any other model keep voices.js's five, untouched.
// Google's 4 Live has ~2,150 voices, but beyond the 30 classic ones each is a character tied to one language and accent
// ("Speaks German", "Speaks Egyptian Arabic", a Bristol accent) - none Hebrew, so they are left out. These are classic
// female voices the team ruled out on 3.1 (voices.js: wrong masculine/feminine forms, 1.12); 4 Live speaks with
// another model, so they are tried again there. The words: Google's own description of each voice (voice list, Dec
// 2026) and whether it is recommended for the bot. They exist on 3.1 too, so the line's fixed sentences (fixed-lines.js,
// made with the server's model) work in them.
import { LIVE4_MODEL } from './gemini-live-4.js';
import { PHONE_VOICES } from './voices.js';

export { LIVE4_MODEL };

export const LIVE4_VOICE_HE = {
  Sulafat: 'חם ומזמין, לשירות לקוחות – מומלץ (4 Live)',
  Erinome: 'ברור ומדויק – מומלץ (4 Live)',
  Despina: 'חלק ומקצועי – מומלץ (4 Live)',
  Autonoe: 'נלהב, למכירות – אפשרי (4 Live)',
  Kore: 'תקיף וסמכותי – לבדיקה חוזרת (4 Live)',
};
export const LIVE4_VOICES = Object.keys(LIVE4_VOICE_HE);

/** The voices a call on this model may use: 4 Live's extra ones on 4 Live only. */
export function voicesFor(model) {
  return model === LIVE4_MODEL ? [...PHONE_VOICES, ...LIVE4_VOICES] : PHONE_VOICES;
}
