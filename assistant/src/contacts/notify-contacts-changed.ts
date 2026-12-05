import { invalidateAllContactThresholdCaches } from "../permissions/gateway-threshold-reader.js";
import { broadcastMessage } from "../runtime/assistant-event-hub.js";
import { invalidateGuardianContactCache } from "./guardian-contact-reader.js";
import { invalidateGuardianDeliveryCache } from "./guardian-delivery-reader.js";

/**
 * Post-mutation hooks, registered once at daemon boot (the mirror reconciler
 * schedules its debounced convergence pass through one). A registry rather
 * than a direct call into the reconciler so the notify fan-out stays a leaf:
 * the reconciler applies its heals through the contact-store primitives,
 * whose writes land back here, and reaching into it statically closed that
 * cycle at module-load time.
 */
const changeHooks: Array<() => void> = [];

/** Register a hook to run after every contact mutation (returns an unhook). */
export function onContactsChanged(hook: () => void): () => void {
  changeHooks.push(hook);
  return () => {
    const index = changeHooks.indexOf(hook);
    if (index >= 0) {
      changeHooks.splice(index, 1);
    }
  };
}

/**
 * Notify everything that cares about a contact mutation. Called directly after
 * a successful contact write:
 *
 * - broadcasts `contacts_changed` so connected clients refresh their view,
 * - drops the guardian-contact, guardian-delivery, and contact-threshold
 *   caches so the next read refetches from the gateway instead of serving
 *   a stale set, and
 * - runs the registered change hooks (see {@link onContactsChanged}), so the
 *   mirror reconciler can schedule a debounced convergence pass on contact
 *   activity.
 */
export function notifyContactsChanged(): void {
  broadcastMessage({ type: "contacts_changed" });
  invalidateGuardianContactCache();
  invalidateGuardianDeliveryCache();
  invalidateAllContactThresholdCaches();
  for (const hook of changeHooks) {
    hook();
  }
}
