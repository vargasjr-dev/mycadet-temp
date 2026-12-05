import { ensureCloudIdentityIds } from "../config/cloud-identity.js";
import { initializeProviders } from "../providers/registry.js";
import { validateSubagentRoleAllowlists } from "../subagent/validate-allowlists.js";
import { initializeTools } from "../tools/registry.js";
import { getLogger } from "../util/logger.js";
const log = getLogger("lifecycle");

export async function initializeProvidersAndTools(): Promise<void> {
  try {
    await ensureCloudIdentityIds();
    await initializeProviders();
    await initializeTools();
    try {
      validateSubagentRoleAllowlists();
    } catch (err) {
      log.warn(
        { err },
        "Subagent role allowlist validation failed — continuing startup",
      );
    }
  } catch (err) {
    log.warn(
      { err },
      "Provider/tool initialization failed — continuing with degraded functionality",
    );
    return;
  }
  log.info("Daemon startup: providers and tools initialized");
}
