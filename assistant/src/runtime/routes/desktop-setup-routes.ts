import { z } from "zod";

import { desktopAutomationLease } from "../../desktop/desktop-automation-lease.js";
import { desktopDependencies } from "../../desktop/desktop-dependencies.js";
import { isVirtualDesktopEnabled } from "../../desktop/virtual-desktop-feature.js";
import { GATEWAY_PRINCIPALS } from "../auth/route-policy.js";
import { NotFoundError } from "./errors.js";
import type { RouteDefinition } from "./types.js";

const statusSchema = z.object({
  state: z.enum(["required", "installing", "ready", "failed", "unsupported"]),
  automationActive: z.boolean().optional(),
  stage: z.enum(["packages", "chrome", "checking"]).optional(),
});

export const ROUTES: RouteDefinition[] = [
  {
    operationId: "desktop_setup_status",
    endpoint: "desktop/setup",
    method: "GET",
    policy: { requiredScopes: [], allowedPrincipalTypes: GATEWAY_PRINCIPALS },
    handler: () => {
      if (!isVirtualDesktopEnabled()) {
        throw new NotFoundError(
          "Virtual desktop is available only on enabled cloud-hosted assistants",
        );
      }
      const status = desktopDependencies.getStatus();
      return { ...status, automationActive: desktopAutomationLease.isActive };
    },
    summary: "Get virtual desktop setup status",
    tags: ["desktop"],
    responseBody: statusSchema,
  },
];
