import { proxyForwardToResponse } from "@mycadet/assistant-client";

import { getAssistantRuntimeBaseUrl } from "../../config.js";
import { getRuntimeTimeoutMs } from "../../config.js";
import { fetchImpl } from "../../fetch.js";
import type { RouteDefinition } from "./types.js";

export async function handleDesktopSetup(req: Request): Promise<Response> {
  return proxyForwardToResponse(req, {
    baseUrl: getAssistantRuntimeBaseUrl(),
    path: "/v1/desktop/setup",
    timeoutMs: getRuntimeTimeoutMs(),
    fetchImpl,
  });
}

export const ROUTES: RouteDefinition[] = [
  {
    path: "/desktop/setup",
    method: "get",
    aliases: ["post"],
    scoped: true,
    auth: "edge-guardian",
    authRateLimit: true,
    handler: handleDesktopSetup,
  },
];
