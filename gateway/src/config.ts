import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { getLogger } from "./logger.js";
import { getWorkspaceDir } from "./paths.js";

const log = getLogger("config");

export type GatewayConfig = {
  assistantRuntimeBaseUrl: string;
  tunnelBaseUrl?: string;
  port: number;
  routingEntries: RoutingEntry[];
  runtimeProxyRequireAuth: boolean;
};

type RoutingEntry = {
  type: "conversation_id" | "actor_id";
  key: string;
  assistantId: string;
};

/**
 * Read the workspace config file at startup to populate gateway operational
 * settings. In Docker, the daemon writes these values. In local mode, the
 * CLI passes them via env vars (which take precedence in loadConfig()).
 */
function readWorkspaceConfig(): Record<string, unknown> {
  try {
    const configPath = join(getWorkspaceDir(), "config.json");
    if (!existsSync(configPath)) return {};
    const raw = readFileSync(configPath, "utf-8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object" || Array.isArray(data)) return {};
    return data as Record<string, unknown>;
  } catch {
    return {};
  }
}

function parseRoutingEntries(raw: unknown): RoutingEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: RoutingEntry[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      (item.type === "conversation_id" || item.type === "actor_id") &&
      typeof item.key === "string" &&
      typeof item.assistantId === "string"
    ) {
      entries.push({
        type: item.type,
        key: item.key,
        assistantId: item.assistantId,
      });
    }
  }
  return entries;
}

function parsePositiveInteger(
  value: unknown,
  name: string,
): number | undefined {
  if (value === undefined || value === null) return undefined;

  let parsed: number;
  if (typeof value === "number") {
    parsed = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return undefined;
    if (!/^\d+$/.test(trimmed)) {
      throw new Error(`${name} must be a positive integer`);
    }
    parsed = Number(trimmed);
  } else {
    throw new Error(`${name} must be a positive integer`);
  }

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

export function loadConfig(): GatewayConfig {
  const portRaw = process.env.GATEWAY_PORT || "7830";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("GATEWAY_PORT must be a valid port number");
  }

  // Port-based routing: each gateway instance reads RUNTIME_HTTP_PORT to
  // discover its co-located daemon's HTTP port. In multi-instance setups,
  // the CLI passes a per-instance daemon port so each gateway proxies to
  // the correct daemon process (see cli/src/lib/local.ts startGateway).
  //
  // 127.0.0.1, never `localhost`: the daemon binds IPv4 loopback only
  // (RUNTIME_HTTP_HOST defaults to 127.0.0.1), and Bun's fetch resolves
  // `localhost` to ::1 first without falling back — the ConnectionRefused
  // every topology with a shared netns would otherwise trip over.
  const runtimePort = process.env.RUNTIME_HTTP_PORT || "7821";
  const assistantRuntimeBaseUrl = `http://127.0.0.1:${runtimePort}`;

  const tunnelBaseUrl = process.env.TUNNEL_BASE_URL?.trim() || undefined;

  // Read operational settings from workspace config (Docker) or env vars (CLI).
  const wsConfig = readWorkspaceConfig();
  const gw = (wsConfig.gateway ?? {}) as Record<string, unknown>;

  // Client-facing auth on the runtime proxy is on unless this process was
  // launched with RUNTIME_PROXY_REQUIRE_AUTH=false. Workspace config is not
  // consulted, so the setting cannot persist across restarts.
  const runtimeProxyRequireAuth =
    process.env.RUNTIME_PROXY_REQUIRE_AUTH !== "false";

  let routingEntries: RoutingEntry[] = [];
  if (process.env.ROUTING_ENTRIES) {
    try {
      routingEntries = parseRoutingEntries(
        JSON.parse(process.env.ROUTING_ENTRIES),
      );
    } catch {
      log.warn("Invalid JSON in ROUTING_ENTRIES env var — ignoring");
    }
  } else {
    routingEntries = parseRoutingEntries(gw.routingEntries);
  }

  log.info(
    {
      assistantRuntimeBaseUrl,
      routingEntryCount: routingEntries.length,
      hasTunnelBaseUrl: !!tunnelBaseUrl,
      port,
      runtimeProxyRequireAuth,
    },
    "Configuration loaded",
  );

  return {
    assistantRuntimeBaseUrl,
    tunnelBaseUrl,
    port,
    routingEntries,
    runtimeProxyRequireAuth,
  };
}

/**
 * The per-request ceiling for calls into the assistant runtime. Env-only by
 * design: the workspace config file is writable by the assistant container,
 * and the assistant must not be able to edit gateway settings.
 */
export function getRuntimeTimeoutMs(): number {
  return (
    parsePositiveInteger(
      process.env.RUNTIME_TIMEOUT_MS,
      "RUNTIME_TIMEOUT_MS",
    ) ?? 30000
  );
}

/**
 * This gateway's own loopback URL. Derived per call so tests can point it
 * elsewhere via GATEWAY_PORT.
 */
export function getGatewayInternalBaseUrl(): string {
  return `http://127.0.0.1:${process.env.GATEWAY_PORT || "7830"}`;
}

/**
 * The process-wide gateway config, loaded once on first call. Route modules
 * and other late consumers read config at request time through this instead
 * of receiving it piped in through init functions.
 */
let cachedConfig: GatewayConfig | undefined;
export function getConfig(): GatewayConfig {
  return (cachedConfig ??= loadConfig());
}
