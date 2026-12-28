import { PROVIDER_CATALOG } from "@mycadet/shared/providers/llm-catalog";
import { SEARCH_PROVIDER_CATALOG } from "@mycadet/shared/providers/search-provider-catalog";

function providerEnvVars(providers: readonly { id: string; envVar?: string }[]) {
  const names: Record<string, string> = {};
  for (const provider of providers) {
    if (provider.envVar) names[provider.id] = provider.envVar;
  }
  return names;
}

export const LLM_PROVIDER_ENV_VAR_NAMES = providerEnvVars(PROVIDER_CATALOG);
export const SEARCH_PROVIDER_ENV_VAR_NAMES = providerEnvVars(
  SEARCH_PROVIDER_CATALOG,
);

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
