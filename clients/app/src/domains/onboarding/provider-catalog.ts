// Onboarding "Connect a Model Provider" catalog, derived at import time from
// the canonical catalog in @mycadet/shared — one source, no drift. What the
// app adds locally is only what the shared catalog shouldn't own: which
// providers onboarding supports and the API-key input placeholders. The
// display order comes from the shared PROVIDER_PICK_ORDER (the same ranking
// the `cadet hatch` CLI prompt uses — cadet filtered out until Cadet Cloud
// stabilizes, so the default selection is Fireworks; the keyless local
// providers trail).

import {
  PROVIDER_CATALOG,
  PROVIDER_PICK_ORDER,
} from "@mycadet/shared/providers/llm-catalog";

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

/** Providers the shared catalog ranks that onboarding also supports. */
const CORE_ONBOARDING_PROVIDER_IDS: readonly OnboardingProviderId[] = [
  "fireworks",
  "openrouter",
  "vercel-ai-gateway",
  "openai",
  "anthropic",
  "gemini",
];

const coreIds = new Set<string>(CORE_ONBOARDING_PROVIDER_IDS);

/** Keyless local providers the hatch ranking doesn't cover, in trail order. */
const LOCAL_ONBOARDING_PROVIDER_IDS: readonly OnboardingProviderId[] = [
  "ollama",
  "openai-compatible",
];

const ONBOARDING_ORDER: readonly OnboardingProviderId[] = [
  ...PROVIDER_PICK_ORDER.filter((id): id is OnboardingProviderId =>
    coreIds.has(id),
  ),
  ...LOCAL_ONBOARDING_PROVIDER_IDS,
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
        `onboarding provider "${id}" is missing from the shared catalog`,
      );
    }
    const requiresKey = entry.setupMode === "api-key";
    return {
      id,
      displayName: entry.displayName,
      apiKeyPlaceholder: requiresKey
        ? (API_KEY_PLACEHOLDERS[id] ?? null)
        : null,
      docsUrl: entry.credentialsGuide?.url ?? null,
      requiresKey,
      defaultModel: entry.defaultModel || undefined,
      // Keyless local providers (Ollama) surface the shared catalog's full
      // model list; API-key providers resolve models through the daemon's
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
