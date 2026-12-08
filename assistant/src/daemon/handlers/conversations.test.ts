/**
 * Tests for confirmation response handling (handleConfirmationResponse).
 *
 * The legacy handleUserMessage tests that previously lived here were removed
 * when conversation-user-message.ts was deleted. The approval-reply behavior they
 * tested now lives on the HTTP path and is covered by
 * conversation-routes-guardian-reply.test.ts, send-endpoint-busy.test.ts,
 * and http-user-message-parity.test.ts.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { asConversation } from "../../__tests__/helpers/mock-conversation.js";

process.env.DISABLE_HTTP_AUTH = "true";

import { createGuardianGatewaySim } from "../../__tests__/guardian-gateway-sim.js";
import { ConfirmationResponse } from "../message-types/messages.js";

const resolveMock = mock(() => undefined);

// Sim-backed gateway client: `gatewaySim.state.decideCalls` records any
// guardian-request status writes the handler under test performs.
const gatewaySim = createGuardianGatewaySim();
mock.module(
  "../../channels/gateway-guardian-requests.js",
  () => gatewaySim.module,
);

mock.module("../../runtime/pending-interactions.js", () => ({
  register: mock(() => {}),
  getByConversation: mock(() => []),
  resolvePendingInteraction: resolveMock,
}));

const realLocalActorIdentity =
  await import("../../runtime/local-actor-identity.js");
mock.module("../../runtime/local-actor-identity.js", () => ({
  ...realLocalActorIdentity,
  resolveLocalAuthContext: () => ({
    scope: "local_v1",
    actorPrincipalId: "local-principal",
  }),
}));

import { afterEach } from "bun:test";

import {
  clearConversations,
  setConversation,
} from "../conversation-registry.js";
import { deleteConversation } from "../conversation-registry.js";
import { handleConfirmationResponse } from "./conversations.js";
import { cancelGeneration } from "./conversations.js";

describe("handleConfirmationResponse guardian status sync", () => {
  beforeEach(() => {
    clearConversations();
    gatewaySim.reset();
    resolveMock.mockClear();
  });

  test("delegates approval status sync for allow decisions", () => {
    const conversationObj = {
      hasPendingConfirmation: (requestId: string) =>
        requestId === "req-confirm-allow",
      handleConfirmationResponse: mock((..._args: unknown[]) => {}),
    };
    setConversation("conv-1", asConversation(conversationObj));

    const msg: ConfirmationResponse = {
      type: "confirmation_response",
      requestId: "req-confirm-allow",
      decision: "allow",
    };

    handleConfirmationResponse(msg);

    expect(conversationObj).toMatchObject({
      handleConfirmationResponse: { mock: { calls: { length: 1 } } },
    });
    expect(conversationObj.handleConfirmationResponse.mock.calls[0]).toEqual([
      "req-confirm-allow",
      "allow",
      {
        emissionContext: { source: "button" },
      },
    ]);
    // Guardian-request status sync and pendingInteractions lifecycle are
    // owned by Conversation.handleConfirmationResponse (mocked above). The
    // IPC handler delegates fully and does not call either directly.
    expect(gatewaySim.state.decideCalls).toHaveLength(0);
    expect(resolveMock).not.toHaveBeenCalled();
  });
});

/**
 * Cancel contract: a user cancel raises the conversation's AbortController and
 * defers clearing the `processing` flag to the in-flight turn's `finally`.
 *
 * `cancelGeneration` no longer force-clears `processing` itself. Abort now
 * propagates into the provider call and tool execution — and is backed by the
 * agent loop's abort watchdog — so a cancelled turn always reaches its
 * `finally` within a bounded time and tears down its own state there. The
 * watchdog-driven path (turn reaches `finally`, processing clears) is covered
 * by `conversation-agent-loop.test.ts`; this file pins the handler-side
 * contract: cancel signals abort and leaves the flag to the turn.
 */

interface CancelledConversation {
  isProcessing: () => boolean;
  setProcessingCalls: () => boolean[];
  abortCount: () => number;
}

/**
 * Register a conversation whose in-flight turn is processing. The fake records
 * abort calls and any `setProcessing` writes so the test can assert that
 * `cancelGeneration` signals abort without flipping the flag itself.
 */
function registerProcessingTurn(id: string): CancelledConversation {
  let processing = true;
  let abortCount = 0;
  const setProcessingCalls: boolean[] = [];
  const fake = {
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      setProcessingCalls.push(value);
      processing = value;
    },
    abort: () => {
      abortCount += 1;
    },
  };
  setConversation(id, asConversation(fake));
  return {
    isProcessing: () => processing,
    setProcessingCalls: () => setProcessingCalls,
    abortCount: () => abortCount,
  };
}

describe("cancelGeneration", () => {
  const conversationId = "cancel-clears-processing-test-conversation";

  afterEach(() => {
    deleteConversation(conversationId);
  });

  test("raises abort and defers clearing processing to the turn's finally", () => {
    // GIVEN a registered conversation that is processing
    const fake = registerProcessingTurn(conversationId);
    expect(fake.isProcessing()).toBe(true);

    // WHEN the user cancels generation
    const cancelled = cancelGeneration(conversationId);

    // THEN the cancel is acknowledged
    expect(cancelled).toBe(true);
    // AND the abort signal is raised on the conversation
    expect(fake.abortCount()).toBe(1);
    // AND cancelGeneration does NOT force-clear the flag itself — the in-flight
    // turn's `finally` owns that teardown once abort drives it there.
    expect(fake.setProcessingCalls()).not.toContain(false);
    expect(fake.isProcessing()).toBe(true);
  });

  test("returns false for a conversation that is not registered", () => {
    // GIVEN no conversation registered under the id

    // WHEN the user cancels generation for the unknown id
    const cancelled = cancelGeneration("cancel-clears-processing-unknown-id");

    // THEN the cancel reports that nothing was found
    expect(cancelled).toBe(false);
  });
});
