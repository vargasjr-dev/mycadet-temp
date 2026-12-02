// Onboarding "Connect a Model Provider" catalog, derived at import time from
// the assistant's canonical catalog via @mycadet/assistant-api — one source,
// no drift. What the app adds locally is only what the daemon shouldn't own:
// the picker's display order (Fireworks leads, matching the `cadet hatch`
// CLI's ranked prompt — cadet filtered out until Cadet Cloud stabilizes, so
// the default selection is Fireworks; the app-only OpenAI-compatible escape
// hatch trails) and the API-key input placeholders.

import { PROVIDER_CATALOG } from "@mycadet/assistant-api";

export type OnboardingProviderId =
  | "anthropic"
  | "openai"
  | "gemini"
  | "ollama"
  | "fireworks"
  | "openrouter"
  | "vercel-ai-gateway"
  | "openai-compatible";

export interface OnboardingProvider {
  readonly id: OnboardingProviderId;
  readonly displayName: string;
  /** Placeholder for the API-key input; null for keyless providers. */
  readonly apiKeyPlaceholder: string | null;
  /** "Get an API key here" docs URL; null when the provider has none. */
  readonly docsUrl: string | null;
  /** Whether an API key is required before the user can continue. */
  readonly requiresKey: boolean;
  /**
   * Fallback model for the client-authored profile onboarding creates for
   * providers the daemon's code-defined default profiles cannot serve (e.g.
   * Ollama). Informational for the other providers — their models resolve
   * through the daemon's intent × provider matrix.
   */
  readonly defaultModel?: string;
  readonly models?: readonly OnboardingModel[];
}

export interface OnboardingModel {
  readonly id: string;
  readonly displayName: string;
  readonly contextWindowTokens?: number;
  readonly maxOutputTokens?: number;
}

/** The onboarding picker's display order (a UI choice). */
const ONBOARDING_ORDER: readonly string[] = [
  "fireworks",
  "openrouter",
  "vercel-ai-gateway",
  "openai",
  "anthropic",
  "gemini",
  "ollama",
  "openai-compatible",
];

const API_KEY_PLACEHOLDERS: Record<string, string> = {
  fireworks: "fw_...",
  openrouter: "sk-or-v1-...",
  "vercel-ai-gateway": "vck_...",
  openai: "sk-proj-...",
  anthropic: "sk-ant-api03-...",
  gemini: "AIza...",
  "openai-compatible": "Your provider's API key (optional)",
};

const providerById = new Map(PROVIDER_CATALOG.map((p) => [p.id, p]));

export const ONBOARDING_PROVIDERS: readonly OnboardingProvider[] =
  ONBOARDING_ORDER.map((id) => {
    const entry = providerById.get(id);
    if (!entry) {
      throw new Error(
        `onboarding provider "${id}" is missing from the assistant catalog`,
      );
    }
    const requiresKey = entry.setupMode === "api-key";
    return {
      id: id as OnboardingProviderId,
      displayName: entry.displayName,
      apiKeyPlaceholder: requiresKey
        ? (API_KEY_PLACEHOLDERS[id] ?? null)
        : null,
      docsUrl: entry.credentialsGuide?.url ?? null,
      requiresKey,
      defaultModel: entry.defaultModel || undefined,
      // Keyless local providers (Ollama) surface the daemon's full model
      // list; API-key providers resolve models through the daemon's
      // intent × provider matrix instead.
      models:
        entry.setupMode === "keyless"
          ? entry.models.map((model) => ({
              id: model.id,
              displayName: model.displayName,
              contextWindowTokens: model.contextWindowTokens,
              maxOutputTokens: model.maxOutputTokens,
            }))
          : undefined,
    };
  });

export const DEFAULT_ONBOARDING_PROVIDER = ONBOARDING_PROVIDERS[0];

export function onboardingProvider(id: string): OnboardingProvider | undefined {
  return ONBOARDING_PROVIDERS.find((p) => p.id === id);
}

export function defaultModelForOnboardingProvider(
  id: OnboardingProviderId,
): string | undefined {
  const provider = onboardingProvider(id);
  return provider?.defaultModel ?? provider?.models?.[0]?.id;
}
