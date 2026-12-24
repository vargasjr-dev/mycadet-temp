import { getDb } from "../../persistence/db-connection.js";
import { providerConnections } from "../../persistence/schema/inference.js";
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
