import {
  type ClientOs,
  type InterfaceId,
  parseClientOs,
  supportsHostProxy,
} from "../channels/types.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import type { HostProxyCapability } from "../types/host-capabilities.js";
import type { ToolContext } from "./types.js";

interface HostClientContext {
  trustClass?: ToolContext["trustClass"];
  clientOs?: ClientOs;
  transportInterface?: InterfaceId;
  sourceActorPrincipalId?: string;
}

export function desktopClientName(
  context: HostClientContext,
): "Windows" | "macOS" {
  return context.clientOs === "windows" ||
    context.transportInterface === "windows"
    ? "Windows"
    : "macOS";
}

export function supportsClientOs(
  supportedClientOs: readonly ClientOs[] | undefined,
  clientOs: ClientOs | undefined,
): boolean {
  return (
    clientOs === undefined ||
    supportedClientOs === undefined ||
    supportedClientOs.includes(clientOs)
  );
}

function getEligibleHostClientOs(
  capability: HostProxyCapability,
  context: HostClientContext,
): Set<ClientOs> {
  const eligible = new Set<ClientOs>();
  const sourceClientOs =
    context.transportInterface === "macos" ||
    context.transportInterface === "windows" ||
    context.transportInterface === "linux"
      ? context.transportInterface
      : context.clientOs;
  if (
    sourceClientOs !== undefined &&
    context.transportInterface !== undefined &&
    supportsHostProxy(context.transportInterface, capability)
  ) {
    eligible.add(sourceClientOs);
  }

  if (context.sourceActorPrincipalId !== undefined) {
    for (const client of assistantEventHub.listClientsByCapability(
      capability,
    )) {
      if (client.actorPrincipalId !== context.sourceActorPrincipalId) {
        continue;
      }
      const clientOs = parseClientOs(client.interfaceId);
      if (clientOs !== null) {
        eligible.add(clientOs);
      }
    }
  }
  return eligible;
}

export function resolveInvocationHostClientOs(
  capability: HostProxyCapability,
  input: Record<string, unknown>,
  context: HostClientContext,
): ClientOs | undefined {
  const targetClientId =
    typeof input.target_client_id === "string" && input.target_client_id !== ""
      ? input.target_client_id
      : undefined;
  if (targetClientId !== undefined) {
    const client = assistantEventHub.getClientById(targetClientId);
    return client?.capabilities.includes(capability)
      ? (parseClientOs(client.interfaceId) ?? undefined)
      : undefined;
  }

  const eligible = getEligibleHostClientOs(capability, context);
  return eligible.size === 1 ? eligible.values().next().value : undefined;
}
