import { getEffectiveProfilesForProvider } from "./default-profile-catalog.js";
import { resolveProfileOrder } from "./profile-order.js";
import type { LLMConfig } from "./schemas/llm.js";

export function resolveAdvisorProfile(llm: LLMConfig): string | undefined {
  const profiles = getEffectiveProfilesForProvider(llm);
  const name = llm.advisorProfile;
  if (name && profiles[name]) {
    const entry = llm.profiles?.[name];
    // A disabled user-owned profile still represents an explicit choice.
    if (
      profiles[name].status !== "disabled" ||
      (entry && entry.provider !== "cadet")
    ) {
      return name;
    }
  }
  return ["quality-optimized", "balanced", "cost-optimized"].find(
    (key) => profiles[key] && profiles[key].status !== "disabled",
  );
}

export function withProfileDefaults(llm: LLMConfig): LLMConfig {
  return {
    ...llm,
    activeProfile: llm.activeProfile ?? "balanced",
    advisorProfile: resolveAdvisorProfile(llm),
    profileOrder: resolveProfileOrder(llm.profileOrder),
  };
}
