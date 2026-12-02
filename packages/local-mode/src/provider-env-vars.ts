import { PROVIDER_CATALOG } from "@mycadet/shared/providers/llm-catalog";

/**
 * LLM provider env var names, keyed by provider ID, derived at import time
 * from the assistant's canonical catalog (via @mycadet/assistant-api) — one
 * source, no mirror.
 */
export const LLM_PROVIDER_ENV_VAR_NAMES: Record<string, string> =
  Object.fromEntries(
    PROVIDER_CATALOG.filter(
      (p): p is typeof p & { envVar: string } => p.envVar !== undefined,
    ).map((p) => [p.id, p.envVar]),
  );

/**
 * Search-provider env var names. Mirrors `SEARCH_PROVIDER_CATALOG` BYOK
 * entries — locally-maintained mirror of the canonical catalog in
 * `assistant/src/providers/` (the web-search catalog still ships via the
 * meta package shim).
 */
export const SEARCH_PROVIDER_ENV_VAR_NAMES: Record<string, string> = {
  perplexity: "PERPLEXITY_API_KEY",
  brave: "BRAVE_API_KEY",
  tavily: "TAVILY_API_KEY",
  firecrawl: "FIRECRAWL_API_KEY",
  keenable: "KEENABLE_API_KEY",
  fastcrw: "FASTCRW_API_KEY",
  searxng: "SEARXNG_API_KEY",
  tinyfish: "TINYFISH_API_KEY",
  exa: "EXA_API_KEY",
  serply: "SERPLY_API_KEY",
};

/**
 * Combined provider env var names — the union of LLM and search providers.
 * Used by the container/VM provisioning flows to forward every supported
 * provider API key from the caller's environment; the call sites don't need
 * to know which kind is which — they just forward every value whose env var
 * is set.
 */
export const PROVIDER_ENV_VAR_NAMES: Record<string, string> = {
  ...LLM_PROVIDER_ENV_VAR_NAMES,
  ...SEARCH_PROVIDER_ENV_VAR_NAMES,
};
