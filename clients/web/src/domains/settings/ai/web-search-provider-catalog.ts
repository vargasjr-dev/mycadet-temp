/**
 * UI views over the web-search provider catalog. The catalog itself is
 * defined on the assistant side and imported through
 * `@mycadet/assistant-api`; this module derives the shapes the settings UI
 * needs from it, so the two can never drift.
 */
import {
  type SearchProviderCatalogEntry,
  SEARCH_PROVIDER_CATALOG,
} from "@mycadet/assistant-api";

/** Ordered list of provider ids — drives the picker option order. */
export const WEB_SEARCH_PROVIDER_IDS: readonly string[] =
  SEARCH_PROVIDER_CATALOG.map((entry) => entry.id);

/** Short display name used in picker UI. */
export const WEB_SEARCH_PROVIDER_DISPLAY_NAMES: Readonly<
  Record<string, string>
> = Object.fromEntries(
  SEARCH_PROVIDER_CATALOG.map((entry) => [entry.id, entry.displayName]),
);

/** Placeholder shown in the API-key input. BYOK providers only. */
export const WEB_SEARCH_PROVIDER_KEY_PLACEHOLDERS: Readonly<
  Record<string, string>
> = Object.fromEntries(
  SEARCH_PROVIDER_CATALOG.filter(
    (entry): entry is SearchProviderCatalogEntry & { apiKeyPrefix: string } =>
      entry.apiKeyPrefix !== undefined,
  ).map((entry) => [entry.id, entry.apiKeyPrefix]),
);

/**
 * Where the web app stores each BYOK provider's user-supplied key.
 * Keyless entries take no key; the managed entry keys off the account.
 */
const byokIds = SEARCH_PROVIDER_CATALOG.filter(
  (entry) => entry.secretKey !== undefined,
).map((entry) => entry.id);

export const WEB_SEARCH_PROVIDER_KEY_STORAGE: Readonly<Record<string, string>> =
  Object.fromEntries(byokIds.map((id) => [id, `cadet:ai:${id}Key`]));

/** Provider ids that require a user-supplied API key. */
export const WEB_SEARCH_BYOK_PROVIDER_IDS: ReadonlySet<string> = new Set(
  byokIds,
);

/** BYOK providers that also work without a stored key (key is optional). */
export const WEB_SEARCH_KEYLESS_BYOK_PROVIDER_IDS: ReadonlySet<string> =
  new Set(
    SEARCH_PROVIDER_CATALOG.filter((entry) => entry.keyless).map(
      (entry) => entry.id,
    ),
  );

/** Provider ids that show an optional API Base field in settings. */
export const WEB_SEARCH_API_BASE_PROVIDER_IDS: ReadonlySet<string> = new Set(
  SEARCH_PROVIDER_CATALOG.filter((entry) => entry.supportsApiBase).map(
    (entry) => entry.id,
  ),
);

/** Cloud default API origin when API Base is left empty. */
export const WEB_SEARCH_PROVIDER_DEFAULT_API_BASE: Readonly<
  Record<string, string>
> = Object.fromEntries(
  SEARCH_PROVIDER_CATALOG.filter(
    (entry): entry is SearchProviderCatalogEntry & { defaultApiBase: string } =>
      entry.supportsApiBase === true && entry.defaultApiBase !== undefined,
  ).map((entry) => [entry.id, entry.defaultApiBase]),
);
