import { resolveProfileOrder } from "./profile-order.js";
import type { LLMConfig } from "./schemas/llm.js";

export function withProfileDefaults(llm: LLMConfig): LLMConfig {
  return {
    ...llm,
    activeProfile: llm.activeProfile ?? "balanced",
    profileOrder: resolveProfileOrder(llm.profileOrder),
  };
}
