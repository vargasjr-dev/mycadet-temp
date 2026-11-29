import type { GatewayConfig } from "../../config.js";

/**
 * Canonical GatewayConfig test fixture (PR 648 review: seven test files
 * carried byte-identical copies of this object — centralize). Pass
 * `overrides` for the per-file deltas; everything else stays in lockstep so
 * a new required config field lands here once, not seven times.
 */
export function makeGatewayConfig(
  overrides: Partial<GatewayConfig> = {},
): GatewayConfig {
  return {
    assistantRuntimeBaseUrl: "http://localhost:7821",
    port: 7830,
    routingEntries: [],
    runtimeProxyRequireAuth: false,
    runtimeTimeoutMs: 30000,
    trustProxy: false,
    ...overrides,
  };
}
