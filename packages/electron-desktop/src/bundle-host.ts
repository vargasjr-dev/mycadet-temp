import {
  findAssistant,
  getGatewayUrl,
  getGuardianAccessToken,
} from "@mycadet/local-mode";

import type {
  ActiveBundleGateway,
  BundleHostProvider,
} from "./bundle-platform";
import { denyAllPermissions } from "./permissions";

/**
 * The lockfile-backed bundle host shared by both desktop shells: the active
 * assistant's gateway and a guardian token for it, minted through the
 * `cadet` CLI. The entry resolves through the consolidated `findAssistant`
 * (the active assistant, or the sole entry before a selection) and fronts
 * through its recorded gateway address — loopback for on-machine
 * topologies, the paired https address for a `cadet connect import`-ed
 * remote, the platform edge for a cloud kind. The pairing already wrote
 * this machine a guardian token, so the token arm is kind-agnostic too. An
 * entry whose gateway address doesn't resolve doesn't front.
 */
export const createBundleHostProvider = (): BundleHostProvider => ({
  resolveActiveGateway: (): ActiveBundleGateway | null => {
    const entry = findAssistant();
    if (!entry) {
      return null;
    }
    try {
      return {
        assistantId: entry.assistantId,
        baseUrl: getGatewayUrl(entry),
      };
    } catch {
      return null;
    }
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
