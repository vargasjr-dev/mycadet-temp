import { getDb } from "../../persistence/db-connection.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import { AnthropicProvider } from "../../providers/anthropic/client.js";
import { connectionProviders } from "../../providers/connection-provider-cache.js";
export function clearProviderConnections() {
  getDb().delete(providerConnections).run();
}
export function seedConnection(opts: {
  name: string;
  provider: string;
  auth: object;
}): void {
  const now = Date.now();
  getDb()
    .insert(providerConnections)
    .values({
      name: opts.name,
      provider: opts.provider,
      auth: JSON.stringify(opts.auth),
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: providerConnections.name,
      set: {
        provider: opts.provider,
        auth: JSON.stringify(opts.auth),
        updatedAt: now,
      },
    })
    .run();
}

/** Populate a live cache entry so config writes can be checked for invalidation. */
export function cacheProvider() {
  connectionProviders.set("cached", {
    provider: new AnthropicProvider("test", "claude-sonnet-4-6"),
    expiresAt: Date.now() + 60_000,
  });
}
