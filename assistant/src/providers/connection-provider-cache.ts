import type { Provider } from "./types.js";

/**
 * A cached per-connection provider and the wall-clock time it goes stale.
 *
 * The credential store is the source of truth for a connection's API key; a
 * resolved provider bakes that key into its auth headers and is only a cache of
 * it. `expiresAt` bounds how long a cached provider is trusted before the key
 * is re-read from the store, so a credential rotated out-of-band (e.g. the
 * platform reprovisioning the assistant API key) is picked up on its own — in
 * every process that holds this cache, with no cross-process invalidation.
 */
interface CachedConnectionProvider {
  provider: Provider;
  expiresAt: number;
}

/**
 * How long a resolved per-connection provider is served from cache before it is
 * re-resolved from the credential store. Bounds credential staleness in any
 * process holding the cache (the daemon and each sidecar worker) to this
 * window. Kept short enough that a rotated key self-heals quickly, long enough
 * that repeated resolutions within a burst still reuse one adapter.
 */
export const CONNECTION_PROVIDER_CACHE_TTL_MS = 60_000;

/** Per-connection provider cache, keyed by connection name, effective provider, and model. */
export const connectionProviders = new Map<string, CachedConnectionProvider>();

export function getConnectionProviderCacheKey(
  connection: { name: string },
  model: string,
  effectiveProvider: string,
): string {
  // `effectiveProvider` differs from `connection.provider` only for the
  // provider-agnostic Cadet Cloud connection, where one connection name
  // serves multiple upstreams — include it so those entries don't collide.
  return `${connection.name}\u0000${effectiveProvider}\u0000${model}`;
}

/** Clear per-connection provider cache (on connection mutations and boot). */
export function clearConnectionProviderCache(): void {
  connectionProviders.clear();
}
