// Keyed loosely (by string) so labels also resolve for sources that arrive
// from the cloud voices endpoint before this file learns about them;
// callers fall back to the raw source string on a miss.
export const MANAGED_VOICE_SOURCE_LABELS: Record<string, string> = {
  deepgram: "Deepgram",
  elevenlabs: "ElevenLabs",
};

/**
 * Subtitle for managed-voice pickers: managed TTS bills Cadet credits while
 * being served by upstream providers. Shared so the Voice-page card and the
 * live-voice first-run picker can't drift.
 */
export const MANAGED_VOICE_CREDITS_NOTE =
  "Uses Cadet credits, through providers like ElevenLabs and Deepgram.";

/**
 * Split a voice `description` ("American · calm, smooth, professional") into its
 * character traits and its accent. The traits are the distinguishing part, so
 * UIs lead with them and de-emphasize the accent; `traits` is also the natural
 * sort key. Falls back to the whole string as `traits` (empty accent) if the
 * expected " · " separator is absent.
 */
export function splitVoiceDescription(description: string): {
  traits: string;
  accent: string;
} {
  const separator = " · ";
  const index = description.indexOf(separator);
  if (index === -1) {
    return { traits: description, accent: "" };
  }
  return {
    accent: description.slice(0, index),
    traits: description.slice(index + separator.length),
  };
}

export function voiceTraitsLabel(description: string): string {
  const { traits } = splitVoiceDescription(description);
  return traits.charAt(0).toUpperCase() + traits.slice(1);
}

export function groupVoicesByAccent<T extends { description: string }>(
  voices: readonly T[],
): Array<{ accent: string; voices: T[] }> {
  const byAccent = new Map<string, T[]>();
  for (const voice of voices) {
    const { accent } = splitVoiceDescription(voice.description);
    const key = accent || "Other";
    const list = byAccent.get(key);
    if (list) {
      list.push(voice);
    } else {
      byAccent.set(key, [voice]);
    }
  }
  return [...byAccent.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([accent, list]) => ({
      accent,
      voices: [...list].sort((a, b) =>
        splitVoiceDescription(a.description).traits.localeCompare(
          splitVoiceDescription(b.description).traits,
        ),
      ),
    }));
}
