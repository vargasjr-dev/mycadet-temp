// The LLM provider/model catalog, derived at import time from the
// assistant's canonical catalog (assistant/src/providers/model-catalog.ts)
// via the @mycadet/assistant-api package — the same public API surface the
// web client already imports CODEX_SUBSCRIPTION_MODEL_IDS from. There is no
// mirror to keep in sync: model ids, context windows, output caps, thinking
// and text flags all come from the daemon's own catalog.
//
// What the web layer adds on top is presentation metadata only — the
// vendor/family overlays below — plus the web-only pickers (the chatgpt
// subscription identity and the Cadet union) that live beside it.

import {
  CODEX_SUBSCRIPTION_MODEL_IDS,
  PROVIDER_CATALOG,
  type CatalogModel,
} from "@mycadet/assistant-api";

export interface LlmCatalogModel {
  id: string;
  displayName: string;
  contextWindowTokens: number;
  defaultContextWindowTokens: number;
  maxOutputTokens: number;
  /**
   * The model line this entry belongs to, when the catalog carries more than
   * one version of it ("claude-opus", "gemini-flash"). Members of a line are
   * authored newest first, so a picker can offer the newest and fold the rest
   * away. The slug is the same under every provider that hosts the model,
   * which is what lets a cross-provider list fold them together; a model with
   * no older siblings carries none.
   */
  family?: string;
  /**
   * The organisation that made the model, never the one serving it. Set only
   * where the two differ, which is every model listed first by a provider
   * that hosts other people's work: Kimi is Moonshot's whoever runs it. A
   * model listed first by the organisation that made it carries none, and
   * falls back to that provider's own name.
   */
  vendor?: string;
  supportsThinking?: boolean;
  adaptiveThinkingOnly?: boolean;
  thinkingFloor?: "minimal" | "low";
  /**
   * Whether the model produces free-form chat text. Omit (or true) for
   * ordinary chat models. False for structured-decision models that stay
   * out of conversation pickers. They can still back a saved profile and a
   * call-site pin.
   */
  supportsText?: boolean;
  longContextPricingThresholdTokens?: number;
  /** When set, the model is hidden unless that assistant flag is on. */
}

/**
 * Presentation overlays the daemon catalog doesn't carry: which model line
 * an id belongs to and which organisation made it. Keyed by model id; ids
 * carry the same vendor and family under every provider that hosts them.
 */
const FAMILY_BY_MODEL_ID: Record<string, string> = {
  "claude-fable-5-1": "claude-fable",
  "claude-fable-5": "claude-fable",
  "claude-opus-5-5": "claude-opus",
  "claude-opus-5": "claude-opus",
  "claude-opus-4-8": "claude-opus",
  "claude-opus-4-7": "claude-opus",
  "claude-opus-4-6": "claude-opus",
  "claude-sonnet-5-5": "claude-sonnet",
  "claude-sonnet-5": "claude-sonnet",
  "claude-sonnet-4-6": "claude-sonnet",
  "claude-sonnet-4-5-20250929": "claude-sonnet",
  "claude-opus-4-5-20251101": "claude-opus",
  "gpt-5.5": "gpt-5",
  "gpt-5.4": "gpt-5",
  "gpt-5.2": "gpt-5",
  "gemini-3.7-flash": "gemini-flash",
  "gemini-3.6-flash": "gemini-flash",
  "gemini-3.5-flash": "gemini-flash",
  "gemini-3.5-flash-lite": "gemini-flash-lite",
  "gemini-3.1-pro-preview": "gemini-pro",
  "gemini-3.1-pro-preview-customtools": "gemini-pro",
  "gemini-3-flash-preview": "gemini-flash",
  "gemini-3.1-flash-lite-preview": "gemini-flash-lite",
  "gemini-3.1-flash-lite": "gemini-flash-lite",
  "gemini-2.5-flash": "gemini-flash",
  "gemini-2.5-flash-lite": "gemini-flash-lite",
  "gemini-2.5-pro": "gemini-pro",
  "accounts/fireworks/models/kimi-k3": "kimi-k",
  "accounts/fireworks/models/glm-5p3": "glm",
  "accounts/fireworks/models/minimax-m3": "minimax-m",
  "MiniMaxAI/MiniMax-M3": "minimax-m",
  "anthropic/claude-fable-5.1": "claude-fable",
  "anthropic/claude-fable-5": "claude-fable",
  "anthropic/claude-opus-5.5": "claude-opus",
  "anthropic/claude-opus-5": "claude-opus",
  "anthropic/claude-opus-4.8": "claude-opus",
  "anthropic/claude-opus-4.7": "claude-opus",
  "anthropic/claude-opus-4.6": "claude-opus",
  "anthropic/claude-sonnet-5.5": "claude-sonnet",
  "anthropic/claude-sonnet-5": "claude-sonnet",
  "anthropic/claude-sonnet-4.6": "claude-sonnet",
  "anthropic/claude-sonnet-4.5": "claude-sonnet",
  "anthropic/claude-opus-4.5": "claude-opus",
  "x-ai/grok-4.6": "grok",
  "x-ai/grok-4.5": "grok",
  "x-ai/grok-4.3": "grok",
  "x-ai/grok-4.20": "grok",
  "moonshotai/kimi-k3": "kimi-k",
  "moonshotai/kimi-k2.6": "kimi-k",
  "moonshotai/kimi-k2.5": "kimi-k",
  "minimax/minimax-m3": "minimax-m",
  "minimax/minimax-m2.7": "minimax-m",
  "minimax/minimax-m2.5": "minimax-m",
  "minimax/minimax-m2.1": "minimax-m",
  "minimax/minimax-m2": "minimax-m",
  "minimax/minimax-m1": "minimax-m",
  "minimax/minimax-01": "minimax-m",
  "z-ai/glm-5.3": "glm",
  "z-ai/glm-5.2": "glm",
  "openai/gpt-5.5": "gpt-5",
  "xai/grok-4.3": "grok",
  "MiniMax-M3": "minimax-m",
  "MiniMax-M2.7": "minimax-m",
};

const VENDOR_BY_MODEL_ID: Record<string, string> = {
  "qwen3:4b": "alibaba",
  "gemma4:e2b": "google",
  "phi4-mini": "microsoft",
  "accounts/fireworks/models/kimi-k3": "moonshot",
  "accounts/fireworks/models/glm-5p3": "zhipu",
  "accounts/fireworks/models/glm-5p3-flash": "zhipu",
  "accounts/fireworks/models/minimax-m3": "minimax",
  "accounts/fireworks/models/deepseek-v4p1-flash": "deepseek",
  "MiniMaxAI/MiniMax-M3": "minimax",
  "openai/gpt-6-astra-pro": "openai",
  "openai/gpt-6-sol-pro": "openai",
  "openai/gpt-6-luna-pro": "openai",
  "openai/gpt-5.6-sol-pro": "openai",
  "openai/gpt-5.6-terra-pro": "openai",
  "openai/gpt-5.6-luna-pro": "openai",
  "x-ai/grok-4.6": "xai",
  "x-ai/grok-4.5": "xai",
  "x-ai/grok-4.3": "xai",
  "x-ai/grok-4.20": "xai",
  "deepseek/deepseek-v4-pro": "deepseek",
  "deepseek/deepseek-v4-flash": "deepseek",
  "deepseek/deepseek-r1-0528": "deepseek",
  "deepseek/deepseek-chat-v3-0324": "deepseek",
  "qwen/qwen3.5-plus-02-15": "alibaba",
  "qwen/qwen3.5-397b-a17b": "alibaba",
  "qwen/qwen3.5-flash-02-23": "alibaba",
  "qwen/qwen3-coder-next": "alibaba",
  "moonshotai/kimi-k3": "moonshot",
  "moonshotai/kimi-k2.6": "moonshot",
  "moonshotai/kimi-k2.5": "moonshot",
  "minimax/minimax-m3": "minimax",
  "minimax/minimax-m2.7": "minimax",
  "minimax/minimax-m2.5": "minimax",
  "minimax/minimax-m2.1": "minimax",
  "minimax/minimax-m2": "minimax",
  "minimax/minimax-m2-her": "minimax",
  "minimax/minimax-m1": "minimax",
  "minimax/minimax-01": "minimax",
  "z-ai/glm-5.3": "zhipu",
  "z-ai/glm-5.3-flash": "zhipu",
  "z-ai/glm-5.2": "zhipu",
  "mistralai/mistral-medium-3": "mistral",
  "mistralai/mistral-small-2603": "mistral",
  "meta-llama/llama-4-maverick": "meta",
  "meta-llama/llama-4-scout": "meta",
  "amazon/nova-pro-v1": "amazon",
  "xai/grok-4.3": "xai",
  "MiniMax-M3": "minimax",
  "MiniMax-M2.7": "minimax",
  "deepseek-ai/deepseek-v4-pro": "deepseek",
  "muse-spark-1.3-contributor-free": "opencode",
  "thinkingmachines/inkling": "thinking-machines",
  "meta-llama/Llama-3.3-70B-Instruct": "meta",
  "openai/gpt-oss-20b": "openai",
};

function toCatalogModel(model: CatalogModel): LlmCatalogModel {
  if (
    model.contextWindowTokens === undefined ||
    model.defaultContextWindowTokens === undefined ||
    model.maxOutputTokens === undefined
  ) {
    throw new Error(
      `catalog model ${model.id} is missing its context/output caps`,
    );
  }
  return {
    id: model.id,
    displayName: model.displayName,
    contextWindowTokens: model.contextWindowTokens,
    defaultContextWindowTokens: model.defaultContextWindowTokens,
    maxOutputTokens: model.maxOutputTokens,
    supportsThinking: model.supportsThinking === true,
    adaptiveThinkingOnly: model.adaptiveThinkingOnly === true,
    thinkingFloor: model.thinkingFloor,
    supportsText: model.supportsText,
    longContextPricingThresholdTokens: model.longContextPricingThresholdTokens,
    family: FAMILY_BY_MODEL_ID[model.id],
    vendor: VENDOR_BY_MODEL_ID[model.id],
  };
}

export const MODELS_BY_PROVIDER: Record<string, readonly LlmCatalogModel[]> =
  Object.fromEntries(
    PROVIDER_CATALOG.map((provider) => [
      provider.id,
      provider.models.map(toCatalogModel),
    ]),
  );

export type LlmProviderId = keyof typeof MODELS_BY_PROVIDER;

export const DEFAULT_MODEL_BY_PROVIDER: Record<string, string> =
  Object.fromEntries(
    PROVIDER_CATALOG.map((provider) => [
      provider.id,
      provider.defaultModel ?? "",
    ]),
  );

export const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  // Routing identities that cards and pickers render as providers.
  // `cadet` is also the catalog owner of Cadet-hosted GPU models.
  cadet: "Cadet",
  chatgpt: "ChatGPT Subscription",
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  ollama: "Ollama",
  fireworks: "Fireworks",
  together: "Together AI",
  openrouter: "OpenRouter",
  "vercel-ai-gateway": "Vercel AI Gateway",
  "openai-compatible": "OpenAI-compatible",
  minimax: "MiniMax",
  atlascloud: "Atlas Cloud",
  litellm: "LiteLLM",
  opencode: "OpenCode",
  baseten: "Baseten",
  ionet: "IO Intelligence",
  poolside: "Poolside",
  typesafe: "TypeSafe",
};

/**
 * Vendor slug to human-readable label, for the organisations that make models
 * without hosting them. A slug shared with a provider id (`minimax`, `openai`)
 * names the same organisation in both places, so a picker that groups by
 * vendor folds the two together rather than drawing the name twice.
 */
export const VENDOR_DISPLAY_NAMES: Record<string, string> = {
  alibaba: "Alibaba",
  amazon: "Amazon",
  deepseek: "DeepSeek",
  google: "Google",
  meta: "Meta",
  microsoft: "Microsoft",
  minimax: "MiniMax",
  mistral: "Mistral AI",
  moonshot: "Moonshot AI",
  openai: "OpenAI",
  "thinking-machines": "Thinking Machines",
  xai: "xAI",
  zhipu: "Z.ai",
};

/**
 * The label for a vendor slug, falling back to the provider of the same name
 * for a first-party organisation the catalog already names.
 */
export function vendorDisplayName(vendor: string): string {
  return (
    VENDOR_DISPLAY_NAMES[vendor] ?? PROVIDER_DISPLAY_NAMES[vendor] ?? vendor
  );
}

/**
 * Whether each provider supports Cadet Cloud (`platform`) auth.
 * Covers every provider in the daemon catalog so the connection
 * editor can filter the auth-type dropdown for providers like
 * Fireworks and OpenRouter that have no cloud proxy route.
 * Missing entries are treated as `false`.
 */
export const PROVIDER_SUPPORTS_PLATFORM_AUTH: Record<string, boolean> = {
  anthropic: true,
  openai: true,
  gemini: true,
  ollama: false,
  fireworks: true,
  together: true,
  openrouter: false,
  "vercel-ai-gateway": false,
  "openai-compatible": false,
  minimax: false,
  atlascloud: false,
  litellm: false,
  opencode: false,
  baseten: false,
  ionet: false,
  poolside: false,
  typesafe: true,
  cadet: true,
};
/**
 * Providers the Cadet Cloud entry can route to. Single source of truth for
 * the web (the settings-domain CLOUD_ROUTABLE_PROVIDERS set derives from
 * it); mirrors the daemon's managed-routable set in
 * assistant/src/providers/cloud-proxy/constants.ts.
 */
export const CADET_SERVED_PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "fireworks",
  "together",
  "typesafe",
  // The cadet entry's own GPU models ride the union too; they dedupe by id
  // against the upstream catalogs (first provider in order wins).
  "cadet",
] as const;

/**
 * The Cadet entry's model list: the union of the cloud-routable providers'
 * catalogs, deduplicated by id in CADET_SERVED_PROVIDERS order. Users pick
 * "Cadet" + a model; which upstream serves it is an implementation detail.
 */
const CADET_MODELS: readonly LlmCatalogModel[] = (() => {
  const seenIds = new Set<string>();
  const seenLabels = new Set<string>();
  const union: LlmCatalogModel[] = [];
  for (const provider of CADET_SERVED_PROVIDERS) {
    for (const model of MODELS_BY_PROVIDER[provider]) {
      // Dedupe by display label as well as id: two upstreams can host the
      // same model under different ids (e.g. MiniMax M3 on Fireworks and
      // Together), and the provider-agnostic picker renders labels only —
      // duplicate labels would be indistinguishable options. First provider
      // in CADET_SERVED_PROVIDERS order wins.
      if (seenIds.has(model.id) || seenLabels.has(model.displayName)) {
        continue;
      }
      seenIds.add(model.id);
      seenLabels.add(model.displayName);
      union.push(model);
    }
  }
  return union;
})();

/**
 * The cloud upstream that serves a model picked under the Cadet entry —
 * the first CADET_SERVED_PROVIDERS member whose catalog lists the id. Used
 * at profile-save time to derive the wire-shape provider for
 * provider_connection: "cadet" profiles.
 */
/**
 * Decode a `<provider>/<model>` Cadet routing string (mirrors the daemon's
 * parseCadetModel): the prefix names the upstream, the remainder is the
 * upstream's native model id. Null for anything else.
 */
export function parseCadetRoutedModel(modelId: string): {
  provider: (typeof CADET_SERVED_PROVIDERS)[number];
  model: string;
} | null {
  const slash = modelId.indexOf("/");
  if (slash <= 0) {
    return null;
  }
  const prefix = modelId.slice(0, slash);
  const provider = CADET_SERVED_PROVIDERS.find((p) => p === prefix);
  const model = modelId.slice(slash + 1);
  return provider && model ? { provider, model } : null;
}

export function getCloudUpstreamForModel(
  modelId: string,
): (typeof CADET_SERVED_PROVIDERS)[number] | undefined {
  const routed = parseCadetRoutedModel(modelId);
  if (routed) {
    return routed.provider;
  }
  return CADET_SERVED_PROVIDERS.find((provider) =>
    MODELS_BY_PROVIDER[provider].some((m) => m.id === modelId),
  );
}

// The Codex allowlist is the daemon's own set, imported from
// @mycadet/assistant-api (top of file) — one source, no drift. It lives in
// the catalog so the "chatgpt" identity's model list resolves here like
// every provider's; the settings domain imports it from the api package too.

/**
 * Whether a catalog model produces free-form chat text. Unlisted providers
 * and model ids default to true so custom endpoints and unknown snapshots
 * stay usable as conversation models.
 */
export function catalogModelSupportsText(
  provider: string | null | undefined,
  modelId: string | null | undefined,
): boolean {
  if (!provider || !modelId) {
    return true;
  }
  const model = getModelsForProvider(provider).find((m) => m.id === modelId);
  return model?.supportsText !== false;
}

/** Visible catalog models that can back a conversation pin. */
export function getTextGenerationModelsForProvider(
  provider: string,
): readonly LlmCatalogModel[] {
  return getModelsForProvider(provider).filter(
    (model) => model.supportsText !== false,
  );
}

/**
 * Whether a provider has at least one chat-text model. Empty catalogs
 * (custom endpoints) default to true because their models are user-defined.
 */
export function providerOffersTextGeneration(provider: string): boolean {
  const models = getModelsForProvider(provider);
  if (models.length === 0) {
    return true;
  }
  return models.some((model) => model.supportsText !== false);
}

export function getModelsForProvider(
  provider: string,
): readonly LlmCatalogModel[] {
  if (provider === "cadet") {
    return CADET_MODELS;
  }
  // The "chatgpt" routing identity has no catalog of its own: it serves the
  // OpenAI catalog restricted to what the Codex subscription endpoint
  // accepts.
  if (provider === "chatgpt") {
    return MODELS_BY_PROVIDER.openai.filter((m) =>
      CODEX_SUBSCRIPTION_MODEL_IDS.has(m.id),
    );
  }
  return MODELS_BY_PROVIDER[provider as LlmProviderId] ?? [];
}

export function getDefaultModelForProvider(
  provider: string,
): string | undefined {
  // Matches the Balanced default profile's model on the chatgpt column so
  // users see one consistent "default" for the subscription.
  if (provider === "chatgpt") {
    return "gpt-5.6-luna";
  }
  // The Cadet picker serves the union of managed catalogs. The GPU
  // catalog's defaultModel is not the Cadet connection default.
  if (provider === "cadet") {
    return undefined;
  }
  return DEFAULT_MODEL_BY_PROVIDER[provider as LlmProviderId];
}
