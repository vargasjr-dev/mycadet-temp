/**
 * Requester trust resolution for cadet-channel surface routes.
 *
 * Maps the verified `x-cadet-actor-principal-id` header to a
 * {@link TrustContext} via the gateway guardian binding: a cadet principal
 * is the guardian or nobody, so the mapper yields guardian or unknown. No
 * header means a local/IPC caller, which is the guardian by construction.
 *
 * Shared by `surface-action-routes` (which additionally stamps the result
 * onto the conversation) and `surface-content-routes` (which only reads it
 * to scope the persisted-surface fallback) so the two routes cannot drift.
 */
import type { TrustContext } from "../../daemon/trust-context-types.js";
import { resolveActorPrincipalIdForLocalGuardian } from "../local-actor-identity.js";
import { resolveLocalPrincipalTrustContext } from "../local-principal-trust.js";

export async function resolveCadetActorTrustContext(
  actorPrincipalId: string | undefined,
): Promise<TrustContext> {
  const sourceChannel = "cadet" as const;
  if (!actorPrincipalId) {
    return { trustClass: "guardian", sourceChannel };
  }

  const principalId =
    await resolveActorPrincipalIdForLocalGuardian(actorPrincipalId);
  return principalId
    ? resolveLocalPrincipalTrustContext({
        actorPrincipalId: principalId,
        sourceChannel,
        conversationExternalId: "local",
      })
    : { trustClass: "unknown", sourceChannel };
}
