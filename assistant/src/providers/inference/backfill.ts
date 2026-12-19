import { getIsCloud } from "../../config/env-registry.js";
import { loadRawConfig, saveRawConfig } from "../../config/loader.js";
import { type DrizzleDb, getDb } from "../../persistence/db-connection.js";
import { credentialKey } from "../../security/credential-key.js";
import { getLogger } from "../../util/logger.js";
import { isObjectRecord } from "../../util/object.js";
import {
  CADET_CLOUD_CONNECTION_NAME,
  CLOUD_ROUTABLE_PROVIDERS,
} from "../cadet-model-routing.js";
import { isConnectionCompatibleWithModel } from "../connection-model-compat.js";
import {
  PROVIDERS_REQUIRING_BASE_URL_AND_MODELS,
  ROUTING_IDENTITY_PROVIDERS,
} from "./auth.js";
import {
  createConnection,
  getConnection,
  listConnections,
  seedCanonicalConnections,
} from "./connections.js";

const log = getLogger("provider-connections-backfill");

export function initializeProviderConnections(): void {
  try {
    const db = getDb();
    seedCanonicalConnections(db);
    backfillConfigProfiles(db);
  } catch (err) {
    log.error(
      { err },
      "Provider connection initialization failed. Will retry on next boot.",
    );
  }
}

function backfillConfigProfiles(db: DrizzleDb): void {
  const raw = loadRawConfig();
  const llm = raw.llm;
  if (!isObjectRecord(llm)) {
    return;
  }

  const isCloud = getIsCloud();
  let changed = false;

  function visit(entry: unknown, label: string): void {
    if (
      isObjectRecord(entry) &&
      ensureProviderConnection(entry, label, db, isCloud)
    ) {
      changed = true;
    }
  }

  visit(llm.default, "<llm.default>");
  if (isObjectRecord(llm.profiles)) {
    for (const [name, profile] of Object.entries(llm.profiles)) {
      visit(profile, name);
    }
  }
  if (isObjectRecord(llm.callSites)) {
    for (const [name, override] of Object.entries(llm.callSites)) {
      visit(override, `<llm.callSites.${name}>`);
    }
  }

  if (changed) {
    saveRawConfig(raw);
    log.info("Saved config.json after provider_connection backfill");
  }
}

function ensureProviderConnection(
  entry: Record<string, unknown>,
  entryLabel: string,
  db: DrizzleDb,
  isCloud: boolean,
): boolean {
  const existing = entry.provider_connection;
  if (typeof existing === "string" && existing.trim() !== "") {
    return false;
  }

  const provider = entry.provider;
  if (
    typeof provider !== "string" ||
    !provider ||
    ROUTING_IDENTITY_PROVIDERS.has(provider)
  ) {
    return false;
  }

  if (PROVIDERS_REQUIRING_BASE_URL_AND_MODELS.has(provider)) {
    log.warn(
      { entry: entryLabel, provider },
      "Skipping backfill for provider that requires per-connection base_url/models",
    );
    return false;
  }

  // Prefer a compatible user connection before assigning managed billing.
  let connectionName: string;
  const entryModel = typeof entry.model === "string" ? entry.model : undefined;
  const existingForProvider = listConnections(db, { provider }).find((c) =>
    isConnectionCompatibleWithModel(c, entryModel),
  );
  if (existingForProvider) {
    connectionName = existingForProvider.name;
  } else if (isCloud && CLOUD_ROUTABLE_PROVIDERS.has(provider)) {
    // All managed-routable providers share the single provider-agnostic
    // `cadet` connection; the upstream is recovered per-request from the
    // profile's `provider` field.
    connectionName = CADET_CLOUD_CONNECTION_NAME;
  } else {
    // "your-own" path (or provider not managed-supported): ensure a
    // personal connection exists. Ollama is keyless, so it gets
    // `auth: { type: "none" }`; everything else gets an api_key
    // pointing at the conventional credential slot.
    connectionName = `${provider}-personal`;
    if (!getConnection(db, connectionName)) {
      const isKeyless = provider === "ollama";
      const credName = credentialKey(provider, "api_key");
      const result = createConnection(db, {
        name: connectionName,
        provider,
        auth: isKeyless
          ? { type: "none" }
          : { type: "api_key", credential: credName },
      });
      if (!result.ok) {
        log.warn(
          { entry: entryLabel, provider, error: result.error },
          "Failed to create personal connection during backfill; skipping entry",
        );
        return false;
      }
      log.info(
        {
          connectionName,
          provider,
          credential: isKeyless ? null : credName,
        },
        "Created personal connection during backfill",
      );
    }
  }

  entry.provider_connection = connectionName;
  log.info(
    { entry: entryLabel, connectionName },
    "Backfilled provider_connection",
  );
  return true;
}
