import { eq } from "drizzle-orm";
import { z } from "zod";

import type { DrizzleDb } from "../../persistence/db-connection.js";
import { providerConnections } from "../../persistence/schema/inference.js";
import { normalizeCredentialRef } from "../../security/credential-key.js";
import {
  CADET_CLOUD_CONNECTION_NAME,
  CADET_CLOUD_PROVIDER,
  isCadetCloudConnection,
} from "../cadet-model-routing.js";
import { clearConnectionProviderCache } from "../connection-provider-cache.js";
import {
  type Auth,
  AuthSchema,
  type ConnectionModel,
  ConnectionModelSchema,
  type ConnectionProvider,
  ConnectionProviderSchema,
  type ProviderConnection,
  PROVIDERS_REQUIRING_BASE_URL_AND_MODELS,
  VALID_CONNECTION_PROVIDERS,
} from "./auth.js";

// Older installations may have a user-owned connection named cadet.
function isCloudRow(row: { name: string; provider: string }): boolean {
  return (
    row.name === CADET_CLOUD_CONNECTION_NAME && isCadetCloudConnection(row)
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Parse an auth value (stored JSON or caller input), normalizing any
 * credential reference to the vault-key form. Normalizing on read as well as
 * write heals rows that were stored with the secrets-API wire name (e.g.
 * `openrouter:api_key`) without a migration.
 */
function parseAuth(raw: unknown): Auth | null {
  const parsed = AuthSchema.safeParse(raw);
  if (!parsed.success) {
    return null;
  }
  const auth = parsed.data;
  return "credential" in auth
    ? { ...auth, credential: normalizeCredentialRef(auth.credential) }
    : auth;
}

function parseModelsColumn(raw: string | null): ConnectionModel[] | null {
  if (raw === null || raw === "") {
    return null;
  }
  try {
    const parsed = z.array(ConnectionModelSchema).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export function listConnections(
  db: DrizzleDb,
  filter?: { provider?: string },
): ProviderConnection[] {
  const rows = filter?.provider
    ? db
        .select()
        .from(providerConnections)
        .where(eq(providerConnections.provider, filter.provider))
        .all()
    : db.select().from(providerConnections).all();

  const connections: ProviderConnection[] = rows.flatMap((row) => {
    if (isCloudRow(row)) {
      return [];
    }
    const auth = parseAuth(JSON.parse(row.auth));
    if (!auth) {
      return [];
    }
    const provider = ConnectionProviderSchema.safeParse(row.provider);
    if (!provider.success) {
      return [];
    }
    return [
      {
        ...row,
        auth,
        provider: provider.data,
        label: row.label ?? null,
        baseUrl: row.baseUrl ?? null,
        models: parseModelsColumn(row.models),
        isManaged: false,
      },
    ];
  });
  if (
    (!filter?.provider || filter.provider === CADET_CLOUD_PROVIDER) &&
    !connections.some((c) => c.name === CADET_CLOUD_CONNECTION_NAME)
  ) {
    connections.push(canonicalCadetConnection());
  }
  return connections;
}

export function getConnection(
  db: DrizzleDb,
  name: string,
): ProviderConnection | null {
  const row = db
    .select()
    .from(providerConnections)
    .where(eq(providerConnections.name, name))
    .get();

  if (name === CADET_CLOUD_CONNECTION_NAME && (!row || isCloudRow(row))) {
    return canonicalCadetConnection();
  }
  if (!row) {
    return null;
  }
  const auth = parseAuth(JSON.parse(row.auth));
  if (!auth) {
    return null;
  }
  const provider = ConnectionProviderSchema.safeParse(row.provider);
  if (!provider.success) {
    return null;
  }
  return {
    ...row,
    auth,
    provider: provider.data,
    label: row.label ?? null,
    baseUrl: row.baseUrl ?? null,
    models: parseModelsColumn(row.models),
    isManaged: false,
  };
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

export type CreateConnectionInput = {
  name: string;
  provider: string;
  auth: Auth;
  label?: string | null;
  baseUrl?: string | null;
  models?: ConnectionModel[] | null;
};

export type UpdateConnectionInput = {
  auth: Auth;
  /**
   * Optional provider correction. The HTTP PATCH route never passes this
   * (provider is immutable there); it exists for owners of well-known rows
   * to keep the provider truthful when they rewrite the auth, e.g. the
   * ChatGPT sign-in flow stamping "openai" on the subscription row so a
   * claiming row with a different provider cannot strand the fresh token.
   */
  provider?: string;
  label?: string | null;
  baseUrl?: string | null;
  models?: ConnectionModel[] | null;
};

export type ConnectionCreateError =
  | { code: "already_exists" }
  | { code: "invalid_provider"; provider: string }
  | { code: "invalid_auth" }
  | { code: "base_url_required" }
  | { code: "models_required" };

export type ConnectionUpdateError =
  | { code: "not_found" }
  | { code: "invalid_auth" }
  | { code: "invalid_provider"; provider: string }
  | { code: "base_url_required" }
  | { code: "models_required" };

export type ConnectionDeleteError =
  | { code: "not_found" }
  | { code: "has_references"; count: number };

export function createConnection(
  db: DrizzleDb,
  input: CreateConnectionInput,
):
  | { ok: true; connection: ProviderConnection }
  | { ok: false; error: ConnectionCreateError } {
  if (input.name === CADET_CLOUD_CONNECTION_NAME) {
    return { ok: false, error: { code: "already_exists" } };
  }
  if (!VALID_CONNECTION_PROVIDERS.includes(input.provider)) {
    return {
      ok: false,
      error: { code: "invalid_provider", provider: input.provider },
    };
  }
  // Safe cast: VALID_CONNECTION_PROVIDERS.includes() guards above.
  const provider: ConnectionProvider = input.provider;

  const auth = parseAuth(input.auth);
  if (!auth) {
    return { ok: false, error: { code: "invalid_auth" } };
  }

  const existing = db
    .select({ name: providerConnections.name })
    .from(providerConnections)
    .where(eq(providerConnections.name, input.name))
    .get();
  if (existing) {
    return { ok: false, error: { code: "already_exists" } };
  }

  const label = input.label ?? null;
  const baseUrl = input.baseUrl ?? null;
  const models = input.models ?? null;

  if (PROVIDERS_REQUIRING_BASE_URL_AND_MODELS.has(provider)) {
    if (!baseUrl) {
      return { ok: false, error: { code: "base_url_required" } };
    }
    if (!models || models.length === 0) {
      return { ok: false, error: { code: "models_required" } };
    }
  }

  const now = Date.now();
  db.insert(providerConnections)
    .values({
      name: input.name,
      provider,
      auth: JSON.stringify(auth),
      label,
      baseUrl,
      models: models === null ? null : JSON.stringify(models),
      createdAt: now,
      updatedAt: now,
    })
    .run();

  // Invalidate per-connection adapter cache so subsequent dispatch
  // resolves the freshly-inserted row's auth.
  clearConnectionProviderCache();

  return {
    ok: true,
    connection: {
      name: input.name,
      provider,
      auth,
      label,
      baseUrl,
      models,
      createdAt: now,
      updatedAt: now,
      isManaged: false,
    },
  };
}

export function updateConnection(
  db: DrizzleDb,
  name: string,
  input: UpdateConnectionInput,
):
  | { ok: true; connection: ProviderConnection }
  | { ok: false; error: ConnectionUpdateError } {
  const existing = getConnection(db, name);
  if (!existing || existing.isManaged) {
    return { ok: false, error: { code: "not_found" } };
  }

  const auth = parseAuth(input.auth);
  if (!auth) {
    return { ok: false, error: { code: "invalid_auth" } };
  }

  if (
    input.provider !== undefined &&
    !VALID_CONNECTION_PROVIDERS.includes(input.provider)
  ) {
    return {
      ok: false,
      error: { code: "invalid_provider", provider: input.provider },
    };
  }
  const nextProvider = input.provider ?? existing.provider;

  const nextBaseUrl =
    input.baseUrl !== undefined ? input.baseUrl : existing.baseUrl;
  const nextModels =
    input.models !== undefined ? input.models : existing.models;

  if (PROVIDERS_REQUIRING_BASE_URL_AND_MODELS.has(nextProvider)) {
    if (!nextBaseUrl) {
      return { ok: false, error: { code: "base_url_required" } };
    }
    if (!nextModels || nextModels.length === 0) {
      return { ok: false, error: { code: "models_required" } };
    }
  }

  const now = Date.now();
  const setClause: {
    auth: string;
    updatedAt: number;
    provider?: string;
    label?: string | null;
    baseUrl?: string | null;
    models?: string | null;
  } = { auth: JSON.stringify(auth), updatedAt: now };
  if (input.provider !== undefined) {
    setClause.provider = input.provider;
  }
  if (input.label !== undefined) {
    setClause.label = input.label;
  }
  if (input.baseUrl !== undefined) {
    setClause.baseUrl = input.baseUrl;
  }
  if (input.models !== undefined) {
    setClause.models =
      input.models === null ? null : JSON.stringify(input.models);
  }

  db.update(providerConnections)
    .set(setClause)
    .where(eq(providerConnections.name, name))
    .run();

  // Drop cached adapter built against the previous auth config.
  clearConnectionProviderCache();

  return {
    ok: true,
    connection: {
      ...existing,
      auth,
      provider: nextProvider,
      label: input.label !== undefined ? input.label : existing.label,
      baseUrl: nextBaseUrl,
      models: nextModels,
      updatedAt: now,
      isManaged: false,
    },
  };
}

/**
 * Delete a connection.
 *
 * `force`: when true, delete even if profiles reference it.
 * When false, rejects if any profile in the provided profile names list
 * references this connection.
 */
export function deleteConnection(
  db: DrizzleDb,
  name: string,
  opts: { force?: boolean; referencingProfiles?: string[] } = {},
): { ok: true } | { ok: false; error: ConnectionDeleteError } {
  const existing = db
    .select({
      name: providerConnections.name,
      provider: providerConnections.provider,
    })
    .from(providerConnections)
    .where(eq(providerConnections.name, name))
    .get();

  if (!existing || isCloudRow(existing)) {
    return { ok: false, error: { code: "not_found" } };
  }

  if (
    !opts.force &&
    opts.referencingProfiles &&
    opts.referencingProfiles.length > 0
  ) {
    return {
      ok: false,
      error: { code: "has_references", count: opts.referencingProfiles.length },
    };
  }

  db.delete(providerConnections)
    .where(eq(providerConnections.name, name))
    .run();

  // Evict cached adapter for the deleted connection name.
  clearConnectionProviderCache();

  return { ok: true };
}

/**
 * The former per-provider `*-managed` connection names, now collapsed into the
 * single `cadet` connection. They are no longer seeded, but existing installs
 * (and fresh installs seeded by migration 243) may still carry these rows until
 * a follow-up migration deletes them. They are filtered out of the connection
 * list so the UI never shows the pre-consolidation duplicates.
 */
export const LEGACY_MANAGED_CONNECTION_NAMES: ReadonlySet<string> = new Set([
  "anthropic-managed",
  "openai-managed",
  "gemini-managed",
  "fireworks-managed",
  "together-managed",
]);

export const MANAGED_CONNECTION_NAMES: ReadonlySet<string> = new Set([
  CADET_CLOUD_CONNECTION_NAME,
]);

export function canonicalCadetConnection(): ProviderConnection {
  return {
    name: CADET_CLOUD_CONNECTION_NAME,
    provider: CADET_CLOUD_PROVIDER,
    auth: { type: "platform" },
    label: "Cadet",
    baseUrl: null,
    models: null,
    // The built-in connection has no database timestamps.
    createdAt: 0,
    updatedAt: 0,
    isManaged: true,
  };
}
