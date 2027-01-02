/**
 * Sync assistant identity fields to the cloud Assistant record.
 *
 * When the configured identity changes on disk the daemon broadcasts an
 * `identity_changed` event to connected clients. This module hooks into that
 * same change signal and PATCHes the cloud `Assistant` record through the
 * shared platform PATCH queue so the name stays in sync: rapid changes
 * collapse to the newest name, and an unchanged name is not re-sent to the
 * same platform destination.
 */

import { getAssistantName } from "../daemon/identity-helpers.js";
import { getLogger } from "../util/logger.js";
import { createCloudPatchQueue } from "./cloud-patch-queue.js";

const log = getLogger("sync-identity");

const queue = createCloudPatchQueue<string>({
  log,
  label: "assistant name",
  buildPayload: (name) => ({
    key: name,
    body: { name },
  }),
});

/**
 * Push the current assistant name to the cloud `Assistant` record.
 * Empty names are ignored.
 */
export function syncIdentityNameToPlatform(name: string): void {
  if (name) {
    queue.enqueue(name);
  }
}

/**
 * Read the workspace config and best-effort sync the assistant name to
 * the cloud record. Called once at daemon startup; later edits are picked
 * up by the config watcher's config.json change reaction.
 */
export function syncWorkspaceIdentityToPlatform(): void {
  try {
    syncIdentityNameToPlatform(getAssistantName() ?? "");
  } catch (err) {
    log.error({ err }, "Failed to sync identity to platform at startup");
  }
}
