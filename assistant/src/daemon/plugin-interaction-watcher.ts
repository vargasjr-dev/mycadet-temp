import { mkdirSync, watch } from "node:fs";

import { pluginInteractionsSyncTag } from "../api/events/sync-changed.js";
import {
  PENDING_DATABASE,
  visiblePluginRequests,
} from "../runtime/pending-store.js";
import { publishSyncInvalidation } from "../runtime/sync/sync-publisher.js";
import { getDataDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";

const log = getLogger("plugin-interaction-watcher");

// Plugins commit in separate processes. Watch the directory because SQLite
// can replace the WAL. Diff the visible IDs so checkpoints, host RPCs and
// queued prompts behind the current card don't cause web requests.
export function startPluginInteractionWatcher() {
  let previous = new Map<string, string>();
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;

  function reconcile() {
    try {
      const { visible, expiresAt } = visiblePluginRequests();
      const changed = new Set([...previous.keys(), ...visible.keys()]);
      const tags = [...changed]
        .filter((id) => previous.get(id) !== visible.get(id))
        .map(pluginInteractionsSyncTag);
      previous = visible;
      if (tags.length) {
        void publishSyncInvalidation(tags);
      }
      // A crashed plugin may never delete its row.
      clearTimeout(expiry);
      if (Number.isFinite(expiresAt)) {
        expiry = setTimeout(reconcile, Math.max(1, expiresAt - Date.now()));
      }
    } catch (err) {
      log.warn({ err }, "Failed to read pending plugin requests");
    }
  }

  mkdirSync(getDataDir(), { recursive: true });
  const watcher = watch(getDataDir(), (_, file) => {
    if (
      file &&
      file !== PENDING_DATABASE &&
      file !== PENDING_DATABASE + "-wal"
    ) {
      return;
    }
    // SQLite may write several WAL frames before the commit becomes visible.
    scheduled ??= setTimeout(() => {
      scheduled = undefined;
      reconcile();
    }, 25);
  });
  watcher.on("error", (err) =>
    log.warn({ err }, "Pending interaction watcher failed"),
  );
  reconcile();
  return () => {
    watcher.close();
    clearTimeout(scheduled);
    clearTimeout(expiry);
  };
}
