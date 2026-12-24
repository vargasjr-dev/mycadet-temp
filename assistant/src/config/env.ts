/**
 * Centralized environment variable access with validation.
 *
 * All runtime environment variables should be accessed through this module
 * instead of reading process.env directly. This provides:
 * - Single source of truth for env var names and defaults
 * - Type-safe accessors (string, number, boolean)
 * - Fail-fast validation via loadEnv() at startup
 * - Shared derived values (e.g. gateway base URL) instead of duplicated logic
 *
 * Bootstrap-level env vars (IS_CONTAINERIZED, DEBUG_STDOUT_LOGS) are defined
 * in config/env-registry.ts which has no internal dependencies and can be
 * imported from platform/logger without circular imports.
 */

import { getCloudBaseUrl } from "@mycadet/shared";
import { config as dotenvConfig } from "dotenv";

import { getDotEnvPath } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { checkUnrecognizedEnvVars } from "./env-registry.js";
import { getConfig } from "./loader.js";

const log = getLogger("env");

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Read an env var as a trimmed non-empty string, or undefined. */
function str(name: string): string | undefined {
  const v = process.env[name]?.trim();
  return v || undefined;
}

/** Read an env var as an integer with fallback. Returns undefined if not set and no fallback given. */
function int(name: string, fallback: number): number;
function int(name: string): number | undefined;
function int(name: string, fallback?: number): number | undefined {
  const raw = str(name);
  if (!raw) {
    return fallback;
  }
  const n = parseInt(raw, 10);
  if (isNaN(n)) {
    throw new Error(
      `Invalid integer for ${name}: "${raw}"${
        fallback !== undefined ? ` (fallback: ${fallback})` : ""
      }`,
    );
  }
  return n;
}

// ── Gateway ──────────────────────────────────────────────────────────────────

const DEFAULT_GATEWAY_PORT = 7830;

function getGatewayPort(): number {
  return int("GATEWAY_PORT", DEFAULT_GATEWAY_PORT);
}

/**
 * Resolve the gateway base URL for internal service-to-service calls.
 *
 * In containerized deployments the gateway runs in a separate container,
 * reachable via `GATEWAY_INTERNAL_URL` (e.g. `http://gateway:7822`).
 * Falls back to `http://127.0.0.1:<GATEWAY_PORT>` for local deployments.
 */
export function getGatewayInternalBaseUrl(): string {
  return str("GATEWAY_INTERNAL_URL") ?? `http://127.0.0.1:${getGatewayPort()}`;
}

// ── Runtime HTTP ─────────────────────────────────────────────────────────────

export function getRuntimeHttpPort(): number {
  return int("RUNTIME_HTTP_PORT") ?? 7821;
}

export function getRuntimeHttpHost(): string {
  return str("RUNTIME_HTTP_HOST") || "127.0.0.1";
}

// ── Qdrant ───────────────────────────────────────────────────────────────────

export function getQdrantUrlEnv(): string | undefined {
  return str("QDRANT_URL");
}

export function getQdrantHttpPortEnv(): number | undefined {
  return int("QDRANT_HTTP_PORT");
}

export function getQdrantReadyzTimeoutMs(): number | undefined {
  return int("QDRANT_READYZ_TIMEOUT_MS");
}

// ── Ollama ───────────────────────────────────────────────────────────────────

export function getOllamaBaseUrlEnv(): string | undefined {
  return str("OLLAMA_BASE_URL");
}

// ── Platform ─────────────────────────────────────────────────────────────────

export function resolveCloudBaseUrl(): string {
  let configUrl: string | undefined;
  try {
    const val = getConfig().cloud.baseUrl;
    if (val) {
      configUrl = val;
    }
  } catch {
    // Config not yet available (early bootstrap) — fall through
  }
  // The default comes from the shared environment seeds via
  // `getCloudBaseUrl()` — the explicit `CADET_CLOUD_URL` override and the
  // Cadet Cloud origin, the same resolution every other surface reads.
  return configUrl || getCloudBaseUrl();
}

/**
 * Returns the environment-level apex domain (e.g. "mycadet.bot",
 * "dev.mycadet.bot", "staging.mycadet.bot"). Never includes the
 * assistant-specific subdomain.
 */
export function getApexDomain(): string {
  try {
    const url = resolveCloudBaseUrl();
    const host = new URL(url).hostname;

    if (host === "mycadet.ai" || host.endsWith(".mycadet.ai")) {
      const prefix = host.replace(/\.?mycadet\.ai$/, "");
      if (prefix) {
        return `${prefix}.mycadet.bot`;
      }
      return "mycadet.bot";
    }

    const env = str("CADET_ENVIRONMENT")?.trim();
    if (env && env !== "production") {
      return `${env}.mycadet.bot`;
    }
    return "local.mycadet.bot";
  } catch {
    // Fall through to default
  }
  return "mycadet.bot";
}

export function getAssistantDomain(): string {
  const subdomain = (() => {
    try {
      return getConfig().cloud?.subdomain;
    } catch {
      return undefined;
    }
  })();
  const apex = getApexDomain();
  if (subdomain) {
    return `${subdomain}.${apex}`;
  }
  return apex;
}

let _cloudAssistantIdOverride: string | undefined;

export function setCloudAssistantId(value: string | undefined): void {
  _cloudAssistantIdOverride = value;
}

/**
 * Platform assistant ID — UUID of this assistant on the cloud.
 *
 * Resolved from the in-memory override (populated by the daemon boot's
 * cloud-identity rehydration via cloud validate, or by secret-routes when the
 * platform pushes the value).
 */
export function getCloudAssistantId(): string {
  return _cloudAssistantIdOverride ?? "";
}

let _cloudOrganizationIdOverride: string | undefined;

export function setCloudOrganizationId(value: string | undefined): void {
  _cloudOrganizationIdOverride = value;
}

/**
 * Organization ID — UUID of the organization this assistant belongs to.
 * Resolved from the in-memory override (populated by cloud identity
 * validation); the API key resolves the credentials.
 */
export function getCloudOrganizationId(): string {
  return _cloudOrganizationIdOverride ?? "";
}

let _platformUserIdOverride: string | undefined;

export function setCloudUserId(value: string | undefined): void {
  _platformUserIdOverride = value;
}

/**
 * User ID — UUID of the user who owns this assistant.
 * Resolved from the in-memory override (populated by cloud identity
 * validation); the API key resolves the credentials.
 */
export function getCloudUserId(): string {
  return _platformUserIdOverride ?? "";
}

// ── Startup validation ──────────────────────────────────────────────────────

/** Load before the first log call so the logger sees the final workspace path. */
export function loadEnv(): void {
  dotenvConfig({ path: getDotEnvPath(), quiet: true });
  const gatewayPort = getGatewayPort();
  if (gatewayPort < 1 || gatewayPort > 65535) {
    throw new Error(`Invalid GATEWAY_PORT: ${gatewayPort} (must be 1-65535)`);
  }

  const httpPort = getRuntimeHttpPort();
  if (httpPort < 1 || httpPort > 65535) {
    throw new Error(`Invalid RUNTIME_HTTP_PORT: ${httpPort} (must be 1-65535)`);
  }

  for (const warning of checkUnrecognizedEnvVars()) {
    log.warn(warning);
  }
}
