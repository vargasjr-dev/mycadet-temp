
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

/**
 * The port this gateway's HTTP server binds. Validated per read so the
 * process refuses to serve on a malformed GATEWAY_PORT.
 */
export function getGatewayPort(): number {
  const portRaw = process.env.GATEWAY_PORT || "7830";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("GATEWAY_PORT must be a valid port number");
  }
  return port;
}

/**
 * The co-located assistant daemon's HTTP base URL. Port-based routing: each
 * gateway instance reads RUNTIME_HTTP_PORT to discover its co-located
 * daemon's HTTP port. In multi-instance setups, the CLI passes a
 * per-instance daemon port so each gateway proxies to the correct daemon
 * process (see cli/src/lib/local.ts startGateway).
 *
 * Use IPv4 loopback to match the Assistant listener. Bun can resolve
 * `localhost` to ::1 without falling back to IPv4.
 */
export function getAssistantRuntimeBaseUrl(): string {
  const runtimePort = process.env.RUNTIME_HTTP_PORT || "7821";
  return `http://127.0.0.1:${runtimePort}`;
}

/**
 * The tunnel's public base URL, when public ingress is configured.
 * Env-only by design: the workspace config file is writable by the
 * assistant container, and the assistant must not be able to edit gateway
 * settings.
 */
export function getTunnelBaseUrl(): string | undefined {
  return process.env.TUNNEL_BASE_URL?.trim() || undefined;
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

