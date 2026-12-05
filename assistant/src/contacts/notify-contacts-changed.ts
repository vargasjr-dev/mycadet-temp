import { invalidateAllContactThresholdCaches } from "../permissions/gateway-threshold-reader.js";
import { broadcastMessage } from "../runtime/assistant-event-hub.js";
import { invalidateGuardianContactCache } from "./guardian-contact-reader.js";
import { invalidateGuardianDeliveryCache } from "./guardian-delivery-reader.js";
import { scheduleMirrorReconcile } from "./mirror-reconciler.js";

/**
 * Notify everything that cares about a contact mutation. Called directly after
 * a successful contact write:
 *
 * - broadcasts `contacts_changed` so connected clients refresh their view,
 * - drops the guardian-contact, guardian-delivery, and contact-threshold
 *   caches so the next read refetches from the gateway instead of serving
 *   a stale set, and
 * - schedules the mirror reconciler's debounced convergence pass, so
 *   gateway- and daemon-side drift heals on contact activity.
 */
export function notifyContactsChanged(): void {
  broadcastMessage({ type: "contacts_changed" });
  invalidateGuardianContactCache();
  invalidateGuardianDeliveryCache();
  invalidateAllContactThresholdCaches();
  scheduleMirrorReconcile();
}
