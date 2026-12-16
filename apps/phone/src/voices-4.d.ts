export const LIVE4_MODEL: string;
export const LIVE4_VOICE_HE: Record<string, string>;
export const LIVE4_VOICES: readonly string[];
export function voicesFor(model: string | null | undefined): readonly string[];
