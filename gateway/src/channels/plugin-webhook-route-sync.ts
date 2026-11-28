/** Keeps the webhook registry's plugin rows equal to what the ingress gate serves. */

import { reconcilePluginWebhookIngressRoutes } from "../db/webhook-ingress-route-store.js";
import { getLogger } from "../logger.js";
import {
  refreshCachedPluginIngress,
  subscribeToPluginIngressChanges,
} from "./plugin-ingress-approvals.js";

const log = getLogger("plugin-webhook-route-sync");

/**
 * How often discovery is re-read on the watch's own account.
 *
 * Nothing tells the gateway a plugin was installed, and the shared cache
 * refreshes only when an inbound webhook asks it to, which a route that is not
 * yet claimed never gets. The timer is what closes that loop, so a plugin
 * installed while the gateway runs is reachable about this long afterwards.
 */
const DISCOVERY_POLL_INTERVAL_MS = 60_000;

// Armed by any reconcile failure or discovery change and cleared only by a
// settle that succeeded, so the poll retries failures from every call site,
// including an approval whose rows failed to settle after the grant was
// already persisted.
let routesDirty = false;

// The deferred settle: armed by a discovery change or a failed settle,
// coalesced while one is already pending. The arm happens inside the
// discovery refresh, which must not be re-entered, and a burst of changes is
// one settle rather than one per notification.
let pendingSettle: ReturnType<typeof setTimeout> | undefined;

function scheduleSettle(): void {
  if (pendingSettle !== undefined) {
    return;
  }
  pendingSettle = setTimeout(() => {
    pendingSettle = undefined;
    reconcilePluginWebhookRoutes();
  }, 0);
  pendingSettle.unref?.();
}

/**
 * Arm the retry for a settle that ran outside this module and failed.
 *
 * The approval and revocation handlers reconcile through the store directly,
 * because they report the reconciliation result to their caller. Marking the
 * routes dirty is how such a failure reaches the poll, so a grant that was
 * already persisted settles on a later tick rather than waiting for a
 * declaration change or a restart.
 */
export function markPluginWebhookRoutesDirty(): void {
  routesDirty = true;
}

/**
 * Recompute the registry's plugin rows from what the shared ingress cache
 * reports as servable.
 *
 * A failure is logged and swallowed. Callers are the watcher's startup settle
 * and change notifications, neither of which has anywhere to report to, and a
 * registry that failed to settle is a stale allowlist rather than a reason to
 * stop serving.
 */
export function reconcilePluginWebhookRoutes(): boolean {
  try {
    const { added, removed, rejected } = reconcilePluginWebhookIngressRoutes();
    if (added.length > 0 || removed.length > 0) {
      log.info(
        { added: added.length, removed: removed.length },
        "Reconciled webhook routes against plugin ingress declarations",
      );
    }
    if (rejected.length > 0) {
      log.warn(
        { rejected },
        "Declared paths the webhook registry will not claim were skipped",
      );
    }
    routesDirty = false;
    return true;
  } catch (err) {
    log.warn(
      { err },
      "Failed to reconcile webhook routes against plugin ingress declarations",
    );
    routesDirty = true;
    return false;
  }
}

/**
 * The poll's tick: re-read discovery whether or not the cache's TTL would
 * have, and settle whatever is still owed. The watcher runs this on a timer
 * because an unclaimed route draws no request to refresh it on.
 */
export function pollPluginWebhookRoutes(): void {
  try {
    refreshCachedPluginIngress();
  } catch (err) {
    log.warn({ err }, "Plugin ingress discovery poll failed");
  }
  if (routesDirty) {
    scheduleSettle();
  }
}

/**
 * Settle the registry's plugin rows at startup and on every discovery change,
 * re-reading discovery on a timer because an unclaimed route draws no request.
 * Returns the stop thunk.
 */
export function startPluginIngressWebhookRouteWatcher(): () => void {
  const unsubscribe = subscribeToPluginIngressChanges(() => {
    routesDirty = true;
    scheduleSettle();
  });

  reconcilePluginWebhookRoutes();

  const poll = setInterval(pollPluginWebhookRoutes, DISCOVERY_POLL_INTERVAL_MS);
  poll.unref?.();

  return () => {
    unsubscribe();
    clearInterval(poll);
    if (pendingSettle !== undefined) {
      clearTimeout(pendingSettle);
      pendingSettle = undefined;
    }
  };
}
