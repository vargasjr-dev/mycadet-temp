/**
 * Deterministic local actor identity for local connections.
 *
 * Local connections come from the native app via local HTTP sessions.
 * No actor token is sent over the connection; instead, the daemon assigns a
 * deterministic local actor identity server-side by looking up the cadet
 * channel guardian binding — the same gateway-owned binding
 * `resolveLocalPrincipalTrustContext` maps trust from.
 */

import {
  getGuardianDelivery,
  guardianForChannel,
} from "../contacts/guardian-delivery-reader.js";
import { getLogger } from "../util/logger.js";
import { DAEMON_INTERNAL_ASSISTANT_ID } from "./assistant-scope.js";
import { CURRENT_POLICY_EPOCH } from "./auth/policy.js";
import { resolveScopeProfile } from "./auth/scopes.js";
import type { AuthContext } from "./auth/types.js";

const log = getLogger("local-actor-identity");

/**
 * Build a synthetic AuthContext for a local session.
 *
 * Local connections are pre-authenticated via the daemon's file-system
 * permission model. This produces the same AuthContext shape that HTTP
 * routes receive from JWT verification, keeping downstream code
 * transport-agnostic.
 */
export function buildLocalAuthContext(conversationId: string): AuthContext {
  return {
    subject: `local:self:${conversationId}`,
    principalType: "local",
    assistantId: DAEMON_INTERNAL_ASSISTANT_ID,
    conversationId,
    scopeProfile: "local_v1",
    scopes: resolveScopeProfile("local_v1"),
    policyEpoch: CURRENT_POLICY_EPOCH,
  };
}

/**
 * Resolve the local cadet guardian's principalId from the gateway.
 *
 * The gateway owns guardian binding; this reads it through the cached
 * `getGuardianDelivery` reader (PR-3 TTL + single-flight) so hot paths don't
 * storm the IPC.
 *
 * Returns `undefined` when no cadet guardian binding exists (e.g. fresh
 * install before bootstrap, or the gateway is unreachable). Callers should
 * treat that case as "not yet available" and proceed without a principalId.
 */
export async function findLocalGuardianPrincipalId(): Promise<
  string | undefined
> {
  const list = await getGuardianDelivery({ channelTypes: ["cadet"] });
  if (!list) {
    return undefined;
  }
  return guardianForChannel(list, "cadet")?.principalId ?? undefined;
}

/**
 * Resolve a decidable guardian principal for guardian-request
 * creation: the channel binding's principal when present, else the cadet
 * anchor principal (the adopt/repair path for guardian rows that carry no
 * principal). A falsy binding principal (`null` or `""`) is unresolved by
 * contract — decisionable requests must never be created with an empty
 * principal, so callers fail closed on `undefined`.
 */
export async function resolveDecidableGuardianPrincipalId(
  bindingPrincipalId: string | null,
): Promise<string | undefined> {
  return bindingPrincipalId || (await findLocalGuardianPrincipalId());
}

/**
 * Build an AuthContext for a local connection.
 *
 * Produces the same AuthContext shape that HTTP routes receive from JWT
 * verification, using the `local_v1` scope profile. The `actorPrincipalId`
 * is populated from the cadet guardian binding when available, enabling
 * downstream code to resolve guardian context using the same
 * `authContext.actorPrincipalId` path as HTTP sessions.
 */
export async function resolveLocalAuthContext(
  conversationId: string,
): Promise<AuthContext> {
  const authContext = buildLocalAuthContext(conversationId);

  const guardianPrincipalId = await findLocalGuardianPrincipalId();
  if (guardianPrincipalId) {
    return { ...authContext, actorPrincipalId: guardianPrincipalId };
  }

  log.warn(
    "No cadet guardian binding found — gateway may not have started yet; returning without actorPrincipalId",
  );
  return authContext;
}
