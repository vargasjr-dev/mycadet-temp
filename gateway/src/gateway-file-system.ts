import { initGatewayDb } from "./db/connection.js";
import { initSigningKey } from "./auth/token-service.js";

/**
 * One-shot init of the gateway's filesystem-owned state: the JWT signing key
 * shared with the daemon, and the gateway DB. The signing key must exist
 * before any request handling; the DB must be open before anything reads or
 * writes gateway state.
 *
 * The logger is deliberately absent — it bootstraps itself on the first
 * `getLogger()` call, resolving the log dir from the same constants the
 * retention sweep uses, so there is no logger init to run here.
 */
export async function initGatewayFileSystem(
  options: { migrate?: boolean } = {},
): Promise<void> {
  initSigningKey();
  await initGatewayDb(options);
}
