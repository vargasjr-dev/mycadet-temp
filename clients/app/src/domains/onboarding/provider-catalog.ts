// Trimmed model-provider catalog for the onboarding "Connect a Model Provider"
// step. Limited to the providers the web daemon client supports (see
// ConnectionProvider in domains/settings) and to the fields the onboarding
// UI needs. Ordered to match the `cadet hatch` CLI's ranked prompt
// (cli/src/lib/provider-secrets.ts HATCH_PROVIDER_CHOICES) — cadet filtered
// out until Cadet Cloud stabilizes, so the default selection is Fireworks;
// the app-only providers (Ollama, OpenAI-compatible) trail.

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

export const ONBOARDING_PROVIDERS: readonly OnboardingProvider[] = [
  {
    id: "fireworks",
    displayName: "Fireworks",
    apiKeyPlaceholder: "fw_...",
    docsUrl: "https://fireworks.ai/account/api-keys",
    requiresKey: true,
    defaultModel: "accounts/fireworks/models/minimax-m3",
  },

  {
    id: "openrouter",
    displayName: "OpenRouter",
    apiKeyPlaceholder: "sk-or-v1-...",
    docsUrl: "https://openrouter.ai/keys",
    requiresKey: true,
    defaultModel: "anthropic/claude-sonnet-4.6",
  },

  {
    id: "vercel-ai-gateway",
    displayName: "Vercel AI Gateway",
    apiKeyPlaceholder: "vck_...",
    docsUrl:
      "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
    requiresKey: true,
    defaultModel: "anthropic/claude-sonnet-4.6",
  },

  {
    id: "openai",
    displayName: "OpenAI",
    apiKeyPlaceholder: "sk-proj-...",
    docsUrl: "https://platform.openai.com/api-keys",
    requiresKey: true,
    defaultModel: "gpt-5.4-mini",
  },

  {
    id: "anthropic",
    displayName: "Anthropic",
    apiKeyPlaceholder: "sk-ant-api03-...",
    docsUrl: "https://console.anthropic.com/settings/keys",
    requiresKey: true,
    defaultModel: "claude-sonnet-4-6",
  },

  {
    id: "gemini",
    displayName: "Google Gemini",
    apiKeyPlaceholder: "AIza...",
    docsUrl: "https://aistudio.google.com/apikey",
    requiresKey: true,
    defaultModel: "gemini-3-flash-preview",
  },

  {
    id: "ollama",
    displayName: "Ollama",
    apiKeyPlaceholder: null,
    docsUrl: "https://ollama.com/download",
    requiresKey: false,
    defaultModel: "qwen3:4b",
    // Best-in-class ollama models under ~4GB of RAM (Q4), per
    // ollama.com/library — refresh when the sub-4GB tier moves.
    models: [
      {
        id: "qwen3:4b",
        displayName: "Qwen3 4B",
        contextWindowTokens: 262_144,
      },
      {
        id: "gemma4:e2b",
        displayName: "Gemma 4 E2B",
        contextWindowTokens: 131_072,
      },
      {
        id: "phi4-mini",
        displayName: "Phi-4 Mini",
        contextWindowTokens: 131_072,
      },
    ],
  },

  {
    id: "openai-compatible",
    displayName: "OpenAI-compatible",
    apiKeyPlaceholder: "Your provider's API key (optional)",
    docsUrl: null,
    requiresKey: true,
  },
];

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
