import { getLogger } from "./logger.js";

const log = getLogger("config");

export type GatewayConfig = {
  assistantRuntimeBaseUrl: string;
  tunnelBaseUrl?: string;
  port: number;
};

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

  log.info(
    {
      assistantRuntimeBaseUrl,
      hasTunnelBaseUrl: !!tunnelBaseUrl,
      port,
    },
    "Configuration loaded",
  );

  return {
    assistantRuntimeBaseUrl,
    tunnelBaseUrl,
    port,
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
