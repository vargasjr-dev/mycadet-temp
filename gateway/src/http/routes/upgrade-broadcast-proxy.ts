/**
 * Gateway proxy for the daemon upgrade-broadcast control-plane endpoint.
 *
 * Follows the same forwarding pattern as channel-readiness-proxy.ts:
 * strips hop-by-hop headers, replaces the client's edge JWT with a
 * minted service token, and proxies the request to the daemon.
 */

import { proxyForwardToResponse } from "@mycadet/assistant-client";

import { getAssistantRuntimeBaseUrl } from "../../config.js";
import { getRuntimeTimeoutMs } from "../../config.js";
import { fetchImpl } from "../../fetch.js";
import { getLogger } from "../../logger.js";
import type { RouteDefinition } from "./types.js";

const log = getLogger("upgrade-broadcast-proxy");

export async function handleUpgradeBroadcast(req: Request): Promise<Response> {
  const start = performance.now();

  const response = await proxyForwardToResponse(req, {
    baseUrl: getAssistantRuntimeBaseUrl(),
    path: "/v1/admin/upgrade-broadcast",
    timeoutMs: getRuntimeTimeoutMs(),
    fetchImpl,
  });

  const duration = Math.round(performance.now() - start);

  if (response.status >= 400) {
    log.warn(
      { status: response.status, duration },
      "Upgrade broadcast proxy upstream error",
    );
  } else {
    log.info(
      { status: response.status, duration },
      "Upgrade broadcast proxy completed",
    );
  }

  return response;
}

export const ROUTES: RouteDefinition[] = [
  {
    path: "/admin/upgrade-broadcast",
    method: "post",
    auth: "edge-scoped",
    authRateLimit: true,
    scope: "admin.write",
    handler: handleUpgradeBroadcast,
  },
];
