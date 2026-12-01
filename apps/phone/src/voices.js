// Gemini's female voices, for the bot "נועה" (Google's own one-word descriptions, in Hebrew for the dashboard).
// Callirrhoe ("easy-going") is the default since 1.12: Kore said "לך" to a man as to a woman ("lach") whatever the
// prompt said, Callirrhoe says "lecha" (Guy's test calls). The team picks the voice in the dashboard (סקירה → קול
// הבוט; kept in Supabase dialer_control.voice); PHONE_VOICE is the voice when none was picked. A test call can try
// another one.
// On the phone line (8 kHz) the voices sound closer to each other than on Google's samples (Guy, 25.11): the last
// five were added for more choice. Gacrux ("mature") is left out on purpose - the voice was found too old.
// Left out after the team's test calls with a man and a woman (1.12) - don't add them back: Kore said "לך" to a man as
// "lach"; Zephyr was not good for a man; Aoede and Autonoe got stuck and said a man's forms oddly; Despina, Erinome and
// Vindemiatrix said "רוצה" to a man as to a woman; Sulafat said "לך" to a man as to a woman. What is left was good for
// both (Guy, Yair): Callirrhoe, Pulcherrima, Leda, Laomedeia, Achernar. Check them again over a few long calls.
export const DEFAULT_VOICE = 'Callirrhoe';
export const VOICE_HE = {
  Leda: 'צעיר',
  Laomedeia: 'שמח',
  Callirrhoe: 'רגוע',
  Achernar: 'רך',
  Pulcherrima: 'נלהב',
};
export const PHONE_VOICES = Object.keys(VOICE_HE);
