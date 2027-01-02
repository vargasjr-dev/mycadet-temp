import type { InterfaceId } from "../channels/types.js";
import { supportsHostProxy } from "../channels/types.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { HostProxyCapability } from "../types/host-capabilities.js";
/* Desktop proxy eligibility is independent of skill activation. */
export type HostProxyAttachmentReason =
  | "native_support"
  | "cross_client"
  | "denied_no_interface"
  | "denied_chrome_extension"
  | "denied_no_clients";

export interface HostProxyAttachmentDecision {
  shouldAttach: boolean;
  reason: HostProxyAttachmentReason;
  clientCount?: number;
}
/**
 * Capabilities a client asks for on its connection rather than getting from
 * what it is. Each rides the host_cu transport and is answered only by a
 * macOS build new enough to send the header (`events-routes.ts`), so the
 * interface alone cannot say whether one is really there.
 */
const NEGOTIATED_CAPABILITIES: ReadonlySet<HostProxyCapability> = new Set([
  "host_cu_window_capture",
  "host_cu_sequence",
  "host_cu_annotate",
]);

export function evaluateHostProxyAttachment(
  capability: HostProxyCapability,
  sourceInterface: InterfaceId | undefined,
  sourceActorPrincipalId?: string,
): HostProxyAttachmentDecision {
  if (!sourceInterface) {
    return { shouldAttach: false, reason: "denied_no_interface" };
  }
  // A negotiated capability is never taken from the interface table. The
  // table says macOS can draw, which is true of the client that sends the
  // header and false of every build that predates it, and this shortcut does
  // not look at the connection at all. Granting it here offered the skill to
  // an older macOS client whose every point and clear was then refused for
  // having nothing to draw on. Falling through puts it on the same footing as
  // a cross-client grant, where an actual registered client has to advertise
  // it.
  if (
    !NEGOTIATED_CAPABILITIES.has(capability) &&
    supportsHostProxy(sourceInterface, capability)
  ) {
    return { shouldAttach: true, reason: "native_support" };
  }
  if (sourceInterface === "chrome-extension") {
    return { shouldAttach: false, reason: "denied_chrome_extension" };
  }
  if (sourceActorPrincipalId == null) {
    return { shouldAttach: false, reason: "denied_no_clients", clientCount: 0 };
  }
  const sameActorClients = assistantEventHub
    .listClientsByCapability(capability)
    .filter((c) => c.actorPrincipalId === sourceActorPrincipalId);
  if (sameActorClients.length > 0) {
    return {
      shouldAttach: true,
      reason: "cross_client",
      clientCount: sameActorClients.length,
    };
  }
  return { shouldAttach: false, reason: "denied_no_clients", clientCount: 0 };
}

/**
 * Boolean wrapper retained for the proxy-instantiation call sites that only
 * need the gate result. Prefer `evaluateHostProxyAttachment` when the reason
 * is also useful (e.g. for logging or telemetry).
 */
export function shouldAttachHostProxyForCapability(
  capability: HostProxyCapability,
  sourceInterface: InterfaceId | undefined,
  sourceActorPrincipalId?: string,
): boolean {
  return evaluateHostProxyAttachment(
    capability,
    sourceInterface,
    sourceActorPrincipalId,
  ).shouldAttach;
}
