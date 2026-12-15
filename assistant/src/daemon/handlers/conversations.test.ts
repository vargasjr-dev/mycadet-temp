import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { createGuardianGatewaySim } from "../../__tests__/guardian-gateway-sim.js";
import {
  asConversation,
  mockMessageQueue,
} from "../../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../../api/index.js";
import { setBroadcastOverrideForTesting } from "../../runtime/assistant-event-hub.js";
import type {
  QueuedMessage,
  QueueDrainReason,
} from "../conversation-queue-manager.js";
import {
  clearConversations,
  deleteConversation,
  setConversation,
} from "../conversation-registry.js";
import { ConfirmationResponse } from "../message-types/messages.js";
import {
  cancelGeneration,
  deleteQueuedMessage,
  handleConfirmationResponse,
  steerToMessage,
} from "./conversations.js";
/**
 * Tests for confirmation response handling (handleConfirmationResponse).
 *
 * The legacy handleUserMessage tests that previously lived here were removed
 * when conversation-user-message.ts was deleted. The approval-reply behavior they
 * tested now lives on the HTTP path and is covered by
 * conversation-routes-guardian-reply.test.ts, send-endpoint-busy.test.ts,
 * and conversation-routes.test.ts.
 */

process.env.DISABLE_HTTP_AUTH = "true";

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

/**
 * Queue-cancellation and steer-recovery contracts on the shared handlers.
 *
 * `deleteQueuedMessage` closes out the queued row on the sender's event sink,
 * pairing that terminal event with the same visibility predicate the enqueue
 * ack used.
 *
 * `steerToMessage` promotes a queued message and then aborts the in-flight
 * turn. When the flag is latched with no live controller there is nothing to
 * abort and no agent-loop release coming, so the handler force-clears and
 * drains itself instead of leaving the promoted message at the head of a queue
 * that never runs.
 */

describe("queued message handlers", () => {
  const broadcasts: AssistantEvent[] = [];
  beforeAll(() => {
    setBroadcastOverrideForTesting((msg: AssistantEvent) => {
      broadcasts.push(msg);
    });
  });
  afterAll(() => setBroadcastOverrideForTesting());

  /** A minimal queued message the queue fakes can hand back for `requestId`. */
  function queuedItem(requestId: string): QueuedMessage {
    return {
      content: "",
      attachments: [],
      requestId,
      onEvent: () => {},
      sentAt: 0,
    };
  }

  const CONV = "queued-cancel-conv";

  /**
   * Register a conversation holding one queued message, and hand back the events
   * the handler delivered to that message's sender sink.
   */
  function registerWithQueuedMessage(
    queued: Partial<QueuedMessage> | undefined,
  ): AssistantEvent[] {
    const sent: AssistantEvent[] = [];
    const item: QueuedMessage | undefined = queued
      ? {
          ...queued,
          content: queued.content ?? "",
          attachments: queued.attachments ?? [],
          requestId: queued.requestId ?? "",
          sentAt: queued.sentAt ?? 0,
          onEvent: (msg: AssistantEvent) => sent.push(msg),
        }
      : undefined;
    const fake = asConversation({
      conversationId: CONV,
      isProcessing: () => false,
      queue: mockMessageQueue({
        findByRequestId: (requestId: string) =>
          item?.requestId === requestId ? item : undefined,
      }),
      removeQueuedMessage: () => item,
    });
    setConversation(CONV, fake);
    return sent;
  }

  interface LatchedTurn {
    cleared: () => boolean;
    drainReasons: string[];
    pendingSteerRepair: () => boolean;
  }

  /**
   * Register a conversation whose processing flag is latched with no live
   * controller: the shape a turn leaves behind when it tore its controller down
   * (or died) without any release running.
   */
  function registerLatchedTurn(): LatchedTurn {
    let processing = true;
    const drainReasons: string[] = [];
    const fake = asConversation({
      conversationId: CONV,
      isProcessing: () => processing,
      setProcessing: (value: boolean) => {
        processing = value;
      },
      abortController: null,
      queue: mockMessageQueue({
        findByRequestId: queuedItem,
        promoteToHead: queuedItem,
      }),
      pendingSteerRepair: false,
      kickDrainQueue: async (reason: QueueDrainReason = "loop_complete") => {
        drainReasons.push(reason);
      },
      denyAllPendingConfirmations: () => {},
    });
    setConversation(CONV, fake);
    return {
      cleared: () => !processing,
      drainReasons,
      pendingSteerRepair: () => fake.pendingSteerRepair,
    };
  }

  describe("deleteQueuedMessage", () => {
    afterEach(() => {
      broadcasts.length = 0;
      deleteConversation(CONV);
    });

    test("closes out the queued row so clients retire the pending indicator", () => {
      const sent = registerWithQueuedMessage({
        requestId: "req-1",
        clientMessageId: "client-1",
        metadata: {},
      });

      expect(deleteQueuedMessage(CONV, "req-1")).toEqual({ removed: true });
      expect(sent).toEqual([
        {
          type: "message_queued_deleted",
          conversationId: CONV,
          requestId: "req-1",
          clientMessageId: "client-1",
        },
      ]);
    });

    test("omits clientMessageId when the sender minted none", () => {
      const sent = registerWithQueuedMessage({
        requestId: "req-2",
        metadata: {},
      });

      expect(deleteQueuedMessage(CONV, "req-2")).toEqual({ removed: true });
      expect(sent).toEqual([
        {
          type: "message_queued_deleted",
          conversationId: CONV,
          requestId: "req-2",
        },
      ]);
    });

    test("stays silent for an echo-suppressed entry", () => {
      // A daemon-injected notification never produced a `message_queued` ack, so
      // a delete event would be an unpaired retire for a row no client renders.
      const sent = registerWithQueuedMessage({
        requestId: "req-3",
        metadata: {
          subagentNotification: { subagentId: "child-1", label: "research" },
        },
      });

      expect(deleteQueuedMessage(CONV, "req-3")).toEqual({ removed: true });
      expect(sent).toEqual([]);
    });

    test("stays silent when nothing matched the request id", () => {
      const sent = registerWithQueuedMessage(undefined);

      expect(deleteQueuedMessage(CONV, "req-missing")).toEqual({
        removed: false,
        reason: "message_not_found",
      });
      expect(sent).toEqual([]);
      expect(broadcasts).toEqual([]);
    });
  });

  describe("steerToMessage with a latched processing flag", () => {
    afterEach(() => {
      broadcasts.length = 0;
      deleteConversation(CONV);
    });

    test("force-clears and drains when no live controller can be aborted", () => {
      const turn = registerLatchedTurn();

      expect(steerToMessage(CONV, "req-steer")).toEqual({ steered: true });

      // Without the force-clear the promoted message would sit behind a flag
      // nothing is going to release.
      expect(turn.cleared()).toBe(true);
      expect(turn.drainReasons).toEqual(["loop_complete"]);
      // The drain consumes the repair flag, so it must survive the force-clear.
      expect(turn.pendingSteerRepair()).toBe(true);
      expect(broadcasts).toEqual([
        {
          type: "message_steered",
          conversationId: CONV,
          requestId: "req-steer",
        },
      ]);
    });
  });
});
