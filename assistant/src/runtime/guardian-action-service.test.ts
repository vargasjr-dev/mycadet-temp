/**
 * Conversation scoping for in-app guardian decisions
 * (`processGuardianDecision` step 2).
 *
 * A guardian request projects an actionable card into every conversation a
 * delivery was paired with: the cadet card's pinned conversation AND each
 * channel card's paired conversation (the decision engine injects the same
 * seed blocks into every channel's copy). Taps from any of those
 * conversations are legitimate; taps from unrelated conversations are not.
 * The scope check must therefore accept any recorded delivery destination
 * conversation regardless of the delivery's channel: narrowing to cadet
 * rows silently no-opped every tap on a channel card's in-app projection
 * (LUM-3489's "one request, two independent tasks" confusion).
 */
import { beforeEach, describe, expect, test } from "bun:test";

import {
  bridgeState,
  useGuardianRequestStore,
} from "../__tests__/helpers/gateway-guardian-requests-store-bridge.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { assistantEventHub } from "./assistant-event-hub.js";
import * as pending from "./pending-interactions.js";
useWorkspaceDatabase();
useMemorySecureKeys();
useGuardianRequestStore();
function register(id: string) {
  pending.register(id, {
    kind: "confirmation",
    conversationId: "conv-thread",
    directResolve: () => {},
  });
}
import { processGuardianDecision } from "./guardian-action-service.js";

const PRINCIPAL_ID = "scope-test-principal";

function seedRequestWithProjections() {
  const req = bridgeState.seedRequest({
    kind: "tool_approval",
    sourceType: "channel",
    sourceChannel: "slack",
    sourceConversationId: "conv-thread",
    toolName: "shell",
    guardianPrincipalId: PRINCIPAL_ID,
  });
  bridgeState.seedDelivery({
    requestId: req.id,
    destinationChannel: "cadet",
    destinationConversationId: "conv-thread",
  });
  bridgeState.seedDelivery({
    requestId: req.id,
    destinationChannel: "slack",
    destinationChatId: "C1",
    destinationMessageId: "1.0",
    destinationConversationId: "conv-dm",
  });
  return req;
}

async function decideFrom(requestId: string, conversationId: string) {
  return processGuardianDecision({
    requestId,
    action: "approve_once",
    conversationId,
    channel: "cadet",
    actorContext: {
      actorPrincipalId: PRINCIPAL_ID,
      guardianPrincipalId: PRINCIPAL_ID,
    },
  });
}

describe("processGuardianDecision conversation scoping", () => {
  beforeEach(() => {
    bridgeState.reset();
    pending.clear();
  });

  test("accepts a tap from the request's source conversation", async () => {
    const req = seedRequestWithProjections();
    register(req.id);
    const result = await decideFrom(req.id, "conv-thread");
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(bridgeState.getRequest(req.id)?.status).toBe("approved");
    expect(pending.get(req.id)).toBeFalsy();
  });

  test("accepts a tap from a channel card's paired conversation", async () => {
    const req = seedRequestWithProjections();
    register(req.id);
    const result = await decideFrom(req.id, "conv-dm");
    expect(result).toMatchObject({ ok: true, applied: true });
    expect(bridgeState.getRequest(req.id)?.status).toBe("approved");
    expect(pending.get(req.id)).toBeFalsy();
  });

  test("rejects a tap from a conversation holding no projection", async () => {
    const req = seedRequestWithProjections();
    register(req.id);
    const result = await decideFrom(req.id, "conv-unrelated");
    expect(result).toMatchObject({
      ok: true,
      applied: false,
      reason: "not_found",
    });
    expect(bridgeState.getRequest(req.id)?.status).toBe("pending");
  });

  test("threads the acting conversation to the primitive for broadcast suppression", async () => {
    const req = seedRequestWithProjections();
    register(req.id);
    const ids: string[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      filter: {},
      callback: ({ message }) => {
        if (
          message.type === "ui_surface_complete" &&
          message.surfaceId === "tool-approval-" + req.id
        ) {
          ids.push(message.conversationId);
        }
      },
    });
    try {
      await decideFrom(req.id, "conv-dm");
      await waitFor(() => ids.length > 0);
      expect(ids).toEqual(["conv-thread"]);
    } finally {
      subscription.dispose();
    }
  });
});

describe("processGuardianDecision resolver failures", () => {
  beforeEach(() => {
    bridgeState.reset();
    pending.clear();
  });

  // The primitive reports both under `resolverFailed`; the route tells them
  // apart for the client, which retires a committed decision and keeps a
  // failed persist retryable.
  test("a committed decision whose follow-through failed is resolver_failed", async () => {
    const req = seedRequestWithProjections();

    const result = await decideFrom(req.id, "conv-thread");

    expect(result).toMatchObject({
      ok: true,
      applied: false,
      reason: "resolver_failed",
      committed: true,
      resolverFailureReason: "pending_interaction_not_found",
    });
  });

  test("a decision whose persist never landed is decision_not_persisted", async () => {
    const req = seedRequestWithProjections();
    bridgeState.state.decideError = new Error("gateway unreachable");

    const result = await decideFrom(req.id, "conv-thread");

    expect(result).toMatchObject({
      ok: true,
      applied: false,
      reason: "decision_not_persisted",
      committed: false,
      resolverFailureReason: "decision_persist_failed",
    });
  });
});
