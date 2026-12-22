/** Apply guardian decisions through the daemon ACL relays and roll back
 * the simulated decision if the ACL write fails. */
import type {
  DecideGuardianRequestIpcParams,
  DecideGuardianRequestIpcResponse,
  GuardianRequestAclOutcome,
} from "@mycadet/gateway-client";

import {
  createGuardianGatewaySim,
  useGuardianRequests,
} from "../guardian-gateway-sim.js";

export const bridgeState = createGuardianGatewaySim();

/**
 * Apply the decision's ACL outcome through the daemon relay each variant
 * maps to (per the contract), so tests observe the same ACL writes the
 * gateway transaction performs. Throws when the outcome does not land —
 * the caller reverts the CAS like the gateway transaction rollback.
 * Relay imports are deferred to call time so this helper installs no
 * production coupling before a test's own setup/mocks run.
 */
async function applyAclOutcome(
  outcome: GuardianRequestAclOutcome,
): Promise<{ mintedSession?: DecideAppliedResponse["mintedSession"] }> {
  switch (outcome.type) {
    case "activate_member": {
      const { activateMemberChannel } =
        await import("../../contacts/member-write-relay.js");
      const { type: _type, ...params } = outcome;
      const result = await activateMemberChannel(params);
      if (result.status !== "activated") {
        throw new Error("bridge: gateway refused the member activation");
      }
      return {};
    }
    case "seed_unverified": {
      const { seedUnverifiedMemberChannel } =
        await import("../../contacts/member-write-relay.js");
      const { type: _type, ...params } = outcome;
      await seedUnverifiedMemberChannel(params);
      return {};
    }
    case "block": {
      const { blockSenderChannel } =
        await import("../../contacts/member-write-relay.js");
      const { type: _type, ...params } = outcome;
      const result = await blockSenderChannel(params);
      if (!result.revoked) {
        throw new Error("bridge: block did not land");
      }
      return {};
    }
    case "mint_outbound_session": {
      const { createOutboundSession } =
        await import("../../channels/gateway-verification-sessions.js");
      const { type: _type, ...params } = outcome;
      return { mintedSession: await createOutboundSession(params) };
    }
  }
}

type DecideAppliedResponse = Extract<
  DecideGuardianRequestIpcResponse,
  { applied: true }
>;

async function decideGuardianRequest(
  params: DecideGuardianRequestIpcParams,
): Promise<DecideGuardianRequestIpcResponse> {
  const { aclOutcome, ...cas } = params;
  const result = await bridgeState.decideGuardianRequest(cas);
  if (!result.applied || !aclOutcome) {
    return result;
  }

  let mintedSession: DecideAppliedResponse["mintedSession"];
  try {
    ({ mintedSession } = await applyAclOutcome(aclOutcome));
  } catch (err) {
    // Mirror the gateway transaction rollback: the CAS never lands.
    bridgeState.reopenRequest(params.id, params.status);
    throw err;
  }

  return {
    applied: true,
    request: result.request,
    ...(mintedSession ? { mintedSession } : {}),
  };
}

export function useGuardianRequestStore() {
  useGuardianRequests(bridgeState, decideGuardianRequest);
}
