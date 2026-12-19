import {
  type GuardianRequestWire,
  INTERACTION_BOUND_KINDS,
  isGuardianRequestExpired,
} from "@mycadet/gateway-client";

// Match the gateway's millisecond timestamps. A gateway restart alone
// does not invalidate interactions held by this assistant.
export const assistantStartedAt = Math.floor(performance.timeOrigin);

export function hasGuardianRequestExpired(
  request: GuardianRequestWire,
): boolean {
  return (
    isGuardianRequestExpired(request) ||
    (request.createdAt < assistantStartedAt &&
      INTERACTION_BOUND_KINDS.some((kind) => kind === request.kind))
  );
}
