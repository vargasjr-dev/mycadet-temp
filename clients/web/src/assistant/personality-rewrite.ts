import { PERSONALITY_AXIS_IDS } from "@mycadet/assistant-api";

const STABLE_READS_TO_SETTLE = 2;

export function shouldSettlePersonalityPoll({
  processing,
  sawProcessing,
  hasReply,
  stableReads,
}: {
  processing: boolean | undefined;
  sawProcessing: boolean;
  hasReply: boolean;
  stableReads: number;
}): boolean {
  if (processing !== undefined) {
    return !processing && (hasReply || sawProcessing);
  }
  return hasReply && stableReads >= STABLE_READS_TO_SETTLE;
}

const clamp = (n: number): number => Math.max(0, Math.min(100, Math.round(n)));

/**
 * Render the personality system-message from the five slider values. Pure, so
 * it's unit-testable without the daemon. Each slider's two ends become explicit
 * 0–100 scores (a slider at 70 toward "Coworker" → Companion 30 / Coworker 70).
 */
export function buildPersonalityMessage(
  values: Record<string, number>,
  userName?: string,
  assistantName?: string,
): string {
  const v = (id: string): number => clamp(values[id] ?? 50);
  const companionCoworker = v(PERSONALITY_AXIS_IDS.companionCoworker); // 100 = Coworker
  const executeCollaborate = v(PERSONALITY_AXIS_IDS.executeCollaborate); // 100 = Collaborate
  const playfulSerious = v(PERSONALITY_AXIS_IDS.playfulSerious); // 100 = Serious
  const politeUnfiltered = v(PERSONALITY_AXIS_IDS.politeUnfiltered); // 100 = Unfiltered

  const who = userName?.trim() || "The user";
  const chosenName = assistantName?.trim();
  return `<system-message>
${who} wants to customize your personality.
This is what they want you to be:
Companion (0-100): ${100 - companionCoworker}
Coworker (0-100): ${companionCoworker}
Voice Style (0 = Gen Z, 100 = Boomer): ${v(PERSONALITY_AXIS_IDS.genzBoomer)}
Execute Independently (0 - 100): ${100 - executeCollaborate}
Collaborative (0 - 100): ${executeCollaborate}
Playfulness (0 - 100): ${100 - playfulSerious}
Seriousness (0 - 100): ${playfulSerious}
Politeness (0 - 100): ${100 - politeUnfiltered}
Unfiltered Rawness/Crassness (0 - 100): ${politeUnfiltered}

Rewrite SOUL.md in the first person using the new voice. Preserve your operating instructions, memory use, boundaries and compliance stance. ${chosenName ? `Your name is ${chosenName}. ` : ""}Keep your name and emoji unchanged.
Update only the \`- **Personality:**\` line in IDENTITY.md with a one-sentence summary for the app. Add it if absent. Preserve all template tags and other content. Leave users/ untouched.
</system-message>`;
}
