/**
 * Canonical catalog of built-in web-search providers.
 *
 * This is the single source of truth that drives:
 *
 *   1. The config-schema enum (`VALID_WEB_SEARCH_PROVIDERS` in
 *      `assistant/src/config/schemas/services.ts`).
 *   2. The search-provider env-var map (`SEARCH_PROVIDER_ENV_VAR_NAMES`
 *      in `provider-env-vars.ts`).
 *   3. The API-key provider set (`SEARCH_API_KEY_PROVIDERS` in
 *      `provider-secret-catalog.ts`).
 *   4. (Indirect) the vendored catalog copy in `mycadet-platform`
 *      (`mycadet-platform/web/src/lib/generated/web-search-provider-catalog.json`,
 *      maintained by hand today; the scheduled sync workflow is a planned
 *      follow-up). In-repo clients import this catalog from
 *      `@mycadet/shared/providers/search-provider-catalog`.
 *
 * Mirrors the pattern from `model-catalog.ts` (Provider Expansion Phase 3
 * for LLM providers). When introducing a new built-in web-search provider,
 * the daemon-side changes collapse to:
 *
 *   1. Add a new executor in `tools/network/web-search.ts`.
 *   2. Register an adapter in the `WEB_SEARCH_ADAPTERS` table.
 *   3. Add an entry to this catalog.
 *
 * The split between adapter (which carries the executor) and catalog (which
 * carries metadata) keeps the catalog purely declarative — adding an entry
 * never forces a code rebuild downstream and the JSON projection stays
 * trivial. BYOK-ness is expressed by the presence of key fields (secretKey /
 * envVar / apiKeyPrefix).
 */

export interface SearchProviderCatalogEntry {
  /** Stable provider identifier. Matches config + secret-catalog values. */
  readonly id: string;
  /** Short display name used by picker UIs. */
  readonly displayName: string;
  /**
   * Optional long display name for prose contexts (marketing docs,
   * privacy notices). Defaults to {@link displayName} when omitted.
   */
  readonly displayNameLong?: string;
  /**
   * BYOK provider that also works without a user-supplied key (keyless by
   * default; a key is optional and only lifts rate limits). The daemon adapter
   * runs it even when no key is stored, and the missing-key fallback/error path
   * does not treat it as fatal. The one managed-shaped entry
   * (`inference-provider-native`) routes to the inference provider's own
   * hosted web-search tool when the model supports one, and never carries
   * key fields.
   */
  readonly keyless?: boolean;
  /** Placeholder shown in the API-key input. BYOK providers only. */
  readonly apiKeyPrefix?: string;
  /** Environment variable name carrying the API key. BYOK providers only. */
  readonly envVar?: string;
  /** Secret-catalog key (the bare provider name accepted by
   *  `getProviderKeyAsync`). BYOK providers only. */
  readonly secretKey?: string;
  /** Position in the daemon fallback chain (lower = earlier). BYOK only. */
  readonly fallbackOrder?: number;
  /** Privacy-policy URL surfaced in marketing data-sharing docs.
   *  BYOK providers only. */
  readonly privacyPolicyUrl?: string;
  /**
   * When true, settings UIs show an optional API Base field. Empty /
   * omitted base uses {@link defaultApiBase}.
   */
  readonly supportsApiBase?: boolean;
  /** Cloud default origin when `supportsApiBase` is true and the user
   *  leaves API Base empty. */
  readonly defaultApiBase?: string;
}

export const SEARCH_PROVIDER_CATALOG: readonly SearchProviderCatalogEntry[] = [
  {
    id: "inference-provider-native",
    displayName: "Provider Native",
  },
  {
    id: "perplexity",
    displayName: "Perplexity",
    apiKeyPrefix: "pplx-...",
    envVar: "PERPLEXITY_API_KEY",
    secretKey: "perplexity",
    fallbackOrder: 1,
    privacyPolicyUrl: "https://www.perplexity.ai/hub/legal/privacy-policy",
  },
  {
    id: "brave",
    displayName: "Brave",
    displayNameLong: "Brave Search",
    apiKeyPrefix: "BSA...",
    envVar: "BRAVE_API_KEY",
    secretKey: "brave",
    fallbackOrder: 2,
    privacyPolicyUrl: "https://search.brave.com/help/privacy-policy",
  },
  {
    id: "tavily",
    displayName: "Tavily",
    apiKeyPrefix: "tvly-...",
    envVar: "TAVILY_API_KEY",
    secretKey: "tavily",
    fallbackOrder: 3,
    privacyPolicyUrl: "https://tavily.com/privacy",
  },
  {
    id: "firecrawl",
    displayName: "Firecrawl",
    apiKeyPrefix: "fc-...",
    envVar: "FIRECRAWL_API_KEY",
    secretKey: "firecrawl",
    fallbackOrder: 4,
    privacyPolicyUrl: "https://www.firecrawl.dev/privacy-policy",
  },
  {
    id: "keenable",
    displayName: "Keenable",
    keyless: true,
    apiKeyPrefix: "keen_... (optional)",
    envVar: "KEENABLE_API_KEY",
    secretKey: "keenable",
    fallbackOrder: 5,
    privacyPolicyUrl: "https://keenable.ai/privacy",
  },
  {
    id: "fastcrw",
    displayName: "fastCRW",
    apiKeyPrefix: "crw_live_...",
    envVar: "FASTCRW_API_KEY",
    secretKey: "fastcrw",
    fallbackOrder: 6,
    privacyPolicyUrl: "https://fastcrw.com/privacy",
    supportsApiBase: true,
    defaultApiBase: "https://api.fastcrw.com",
  },
  {
    id: "searxng",
    displayName: "SearXNG",
    keyless: true,
    apiKeyPrefix: "token (optional)",
    envVar: "SEARXNG_API_KEY",
    secretKey: "searxng",
    fallbackOrder: 7,
    privacyPolicyUrl: "https://docs.searxng.org/own-instance.html",
    supportsApiBase: true,
  },
  {
    id: "tinyfish",
    displayName: "TinyFish",
    apiKeyPrefix: "TinyFish API key...",
    envVar: "TINYFISH_API_KEY",
    secretKey: "tinyfish",
    fallbackOrder: 8,
    privacyPolicyUrl: "https://www.tinyfish.ai/privacy-policy",
    supportsApiBase: true,
    defaultApiBase: "https://api.search.tinyfish.ai",
  },
  {
    id: "exa",
    displayName: "Exa",
    apiKeyPrefix: "Exa API key...",
    envVar: "EXA_API_KEY",
    secretKey: "exa",
    fallbackOrder: 9,
    privacyPolicyUrl: "https://exa.ai/privacy-policy",
  },
  {
    id: "serply",
    displayName: "Serply",
    apiKeyPrefix: "Serply API key...",
    envVar: "SERPLY_API_KEY",
    secretKey: "serply",
    fallbackOrder: 10,
    privacyPolicyUrl: "https://serply.io/privacy",
  },
];

/** Provider ids accepted by the web-search config schema. */
export const SEARCH_PROVIDER_IDS: readonly string[] =
  SEARCH_PROVIDER_CATALOG.map((p) => p.id);

/** Catalog entries that store an API key under their bare provider name. */
export const BYOK_SEARCH_PROVIDERS: readonly SearchProviderCatalogEntry[] =
  SEARCH_PROVIDER_CATALOG.filter((p) => p.secretKey !== undefined);

/** BYOK provider ids, ordered by `fallbackOrder` (ascending). */
export const SEARCH_PROVIDER_FALLBACK_ORDER: readonly string[] =
  BYOK_SEARCH_PROVIDERS.slice()
    .sort((a, b) => (a.fallbackOrder ?? 0) - (b.fallbackOrder ?? 0))
    .map((p) => p.id);

/** Look up a single catalog entry by id. Returns `undefined` if unknown. */
export function getSearchProvider(
  id: string,
): SearchProviderCatalogEntry | undefined {
  return SEARCH_PROVIDER_CATALOG.find((p) => p.id === id);
}
