import {
  getGatewayUrl,
  getGuardianAccessToken,
  readLockfile,
} from "@mycadet/local-mode";

import type {
  ActiveBundleGateway,
  BundleHostProvider,
} from "./bundle-platform";
import { denyAllPermissions } from "./permissions";

/**
 * The lockfile-backed bundle host shared by both desktop shells: the active
 * assistant's gateway and a guardian token for it, minted through the
 * `cadet` CLI. On-machine topologies front through their recorded loopback
 * port; a paired remote (`cadet connect import`) fronts through its recorded
 * https address, whose pairing already wrote this machine a guardian token.
 * The platform-managed kinds don't front here: a cloud entry's gateway rides
 * the platform, and baseten's edge is minted dynamically.
 */
export const createBundleHostProvider = (): BundleHostProvider => ({
  resolveActiveGateway: (): ActiveBundleGateway | null => {
    const { assistants, activeAssistant } = readLockfile();
    if (!activeAssistant) {
      return null;
    }

    const entry = assistants.find(
      (assistant) => assistant.assistantId === activeAssistant,
    );
    if (
      !entry ||
      (entry.cloud !== "local" &&
        entry.cloud !== "docker" &&
        entry.cloud !== "custom") ||
      !entry.port
    ) {
      return null;
    }
    return {
      assistantId: entry.assistantId,
      baseUrl: getGatewayUrl(entry),
    };
  },
  acquireGatewayToken: async (assistantId) => {
    try {
      const result = await getGuardianAccessToken(assistantId);
      return result.ok ? result.accessToken : null;
    } catch {
      return null;
    }
  },
  denyAllPermissions,
});
