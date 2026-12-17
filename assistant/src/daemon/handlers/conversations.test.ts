import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import {
  asConversation,
  mockMessageQueue,
} from "../../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../../api/index.js";
import type { QuestionPromptResult } from "../../permissions/question-prompter.js";
import { questionPromptResultSchema } from "../../permissions/question-prompter.js";
import { setBroadcastOverrideForTesting } from "../../runtime/assistant-event-hub.js";
import * as pendingInteractions from "../../runtime/pending-interactions.js";
import { createGuardianGatewaySim } from "../../test-support/guardian-gateway-sim.js";
import type { Conversation } from "../conversation.js";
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
  answerParkedQuestionWithEnqueuedMessage,
  cancelGeneration,
  deleteQueuedMessage,
  handleConfirmationResponse,
  steerOnEnqueuedMessageIfQuestionParked,
  steerToMessage,
  supersedePendingInteractionsOnEnqueue,
} from "./conversations.js";

/**
 * Tests for confirmation response handling (handleConfirmationResponse).
 *
 * The legacy handleUserMessage tests that previously lived here were removed
 * when conversation-user-message.ts was deleted. The approval-reply behavior they
 * tested now lives on the HTTP path and is covered by
 * runtime/http-server.test.ts
 * and runtime/routes/conversation-routes.test.ts.
 */

process.env.DISABLE_HTTP_AUTH = "true";

// Sim-backed gateway client: `gatewaySim.state.decideCalls` records any
// guardian-request status writes the handler under test performs.
const gatewaySim = createGuardianGatewaySim();
mock.module(
  "../../channels/gateway-guardian-requests.js",
  () => gatewaySim.module,
);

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
  const resolveMock = spyOn(pendingInteractions, "resolvePendingInteraction");
  afterAll(() => resolveMock.mockRestore());
  beforeEach(() => resolveMock.mockClear());
  beforeEach(() => {
    clearConversations();
    gatewaySim.reset();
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

/**
 * Enqueue contract for a message typed while an `ask_question` card is open.
 *
 * The message is read as the answer: `answerParkedQuestionWithEnqueuedMessage`
 * resolves the parked prompt with the typed text as free text and consumes the
 * queued message, so the parked turn keeps running and the model reads the
 * answer once, in the tool result.
 *
 * Everything a single free-text answer cannot honestly stand in for falls back
 * to `steerOnEnqueuedMessageIfQuestionParked`, which supersedes the prompt by
 * aborting the parked turn and draining the message instead. Confirmations and
 * secrets are separate interaction kinds and are untouched by both paths.
 */

interface ParkedTurn {
  abortCount: () => number;
  fake: { pendingSteerRepair: boolean };
  /** Queue entries still waiting, by request id. */
  queuedIds: () => string[];
  /** Event types emitted through the queued message's own sink. */
  emittedTypes: () => string[];
  enqueue: (message: Partial<QueuedMessage> & { requestId: string }) => void;
}

/**
 * Register a fake conversation whose in-flight turn is parked. The fake exposes
 * just the surface the enqueue paths touch: a processing flag, a queue that can
 * be looked up, promoted and removed from, an abort controller that records
 * aborts, and the confirmation-deny hook.
 */
function registerParkedTurn(id: string): ParkedTurn {
  let abortCount = 0;
  const emitted: string[] = [];
  const queue = new Map<string, QueuedMessage>();
  const fake: Conversation = asConversation({
    isProcessing: () => true,
    queue: mockMessageQueue({
      findByRequestId: (requestId: string) => queue.get(requestId),
      promoteToHead: (requestId: string) => queue.get(requestId),
    }),
    removeQueuedMessage: (requestId: string) => {
      const item = queue.get(requestId);
      queue.delete(requestId);
      return item;
    },
    pendingSteerRepair: false,
    abortController: Object.assign(Object.create(AbortController.prototype), {
      abort: () => {
        abortCount += 1;
      },
    }),
    hasAnyPendingConfirmation: () => false,
    denyAllPendingConfirmations: () => {},
  });
  setConversation(id, fake);
  const enqueue = (
    message: Partial<QueuedMessage> & { requestId: string },
  ): void => {
    queue.set(message.requestId, {
      content: "",
      attachments: [],
      onEvent: (event) => {
        emitted.push(event.type);
      },
      sentAt: 0,
      ...message,
    });
  };
  // Every case needs a queued message to act on; the plain typed reply is the
  // common one, and cases that need other content re-enqueue over it.
  enqueue({ requestId: "msg-1", content: "next tuesday works" });
  return {
    abortCount: () => abortCount,
    fake,
    queuedIds: () => [...queue.keys()],
    emittedTypes: () => [...emitted],
    enqueue,
  };
}

const registeredRequestIds: string[] = [];
function registerInteraction(
  conversationId: string,
  kind: "question" | "confirmation" | "secret",
  options: { requestId?: string; questionIds?: string[] } = {},
): { requestId: string; result: () => QuestionPromptResult | undefined } {
  const requestId =
    options.requestId ?? `pending-${kind}-${conversationId}-${Date.now()}`;
  let result: QuestionPromptResult | undefined;
  const questionIds = options.questionIds ?? ["q1"];
  pendingInteractions.register(requestId, {
    conversationId,
    kind,
    ...(kind === "question"
      ? {
          metadata: {
            orderedIds: questionIds,
            optionsById: Object.fromEntries(
              questionIds.map((id) => [id, ["opt-a"]]),
            ),
          },
          rpcResolve: (value: unknown) => {
            result = questionPromptResultSchema.parse(value);
          },
        }
      : {}),
  });
  registeredRequestIds.push(requestId);
  return { requestId, result: () => result };
}

const QUESTION_CONV = "steer-enqueue-question";
const CONFIRMATION_CONV = "steer-enqueue-confirmation";
const NONE_CONV = "steer-enqueue-none";

describe("a typed reply answers a parked question", () => {
  afterEach(() => {
    for (const id of registeredRequestIds) {
      pendingInteractions.resolvePendingInteraction(id, "cancelled");
    }
    registeredRequestIds.length = 0;
    deleteConversation(QUESTION_CONV);
    deleteConversation(CONFIRMATION_CONV);
    deleteConversation(NONE_CONV);
  });

  test("resolves a single parked question with the typed text", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const question = registerInteraction(QUESTION_CONV, "question");

    const answered = answerParkedQuestionWithEnqueuedMessage(
      QUESTION_CONV,
      "msg-1",
    );

    expect(answered).toBe(true);
    expect(question.result()).toEqual({
      entries: [
        { questionId: "q1", decision: "free_text", text: "next tuesday works" },
      ],
      overall: "completed",
      answeredInChat: true,
    });
    // The parked turn keeps running: no abort, no tool-result repair.
    expect(conv.abortCount()).toBe(0);
    expect(conv.fake.pendingSteerRepair).toBe(false);
    // The message reaches the model through the tool result, so it is consumed
    // rather than run as a turn of its own, and the client's queued row is
    // retired the way a queue delete retires it.
    expect(conv.queuedIds()).toEqual([]);
    expect(conv.emittedTypes()).toEqual(["message_queued_deleted"]);
  });

  test("answers the first question of a batch and leaves the rest unanswered", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const question = registerInteraction(QUESTION_CONV, "question", {
      questionIds: ["q1", "q2", "q3"],
    });

    const answered = answerParkedQuestionWithEnqueuedMessage(
      QUESTION_CONV,
      "msg-1",
    );

    expect(answered).toBe(true);
    expect(question.result()).toEqual({
      entries: [
        { questionId: "q1", decision: "free_text", text: "next tuesday works" },
        { questionId: "q2", decision: "skipped" },
        { questionId: "q3", decision: "skipped" },
      ],
      overall: "completed",
      answeredInChat: true,
    });
    expect(conv.abortCount()).toBe(0);
  });

  test("supersedes instead when the message carries an attachment", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const question = registerInteraction(QUESTION_CONV, "question");
    conv.enqueue({
      requestId: "msg-1",
      content: "here it is",
      attachments: [
        {
          id: "att-1",
          filename: "notes.txt",
          mimeType: "text/plain",
          data: "",
        },
      ],
    });

    supersedePendingInteractionsOnEnqueue(QUESTION_CONV, "msg-1");

    expect(question.result()).toBeUndefined();
    expect(conv.abortCount()).toBe(1);
    expect(conv.queuedIds()).toEqual(["msg-1"]);
  });

  test("supersedes instead when the message is a slash command", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const question = registerInteraction(QUESTION_CONV, "question");
    conv.enqueue({ requestId: "msg-1", content: "/compact" });

    supersedePendingInteractionsOnEnqueue(QUESTION_CONV, "msg-1");

    expect(question.result()).toBeUndefined();
    expect(conv.abortCount()).toBe(1);
  });

  test("supersedes instead when the message is blank", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const question = registerInteraction(QUESTION_CONV, "question");
    conv.enqueue({ requestId: "msg-1", content: "   " });

    supersedePendingInteractionsOnEnqueue(QUESTION_CONV, "msg-1");

    expect(question.result()).toBeUndefined();
    expect(conv.abortCount()).toBe(1);
  });

  test("supersedes instead when the send is automated rather than typed", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const question = registerInteraction(QUESTION_CONV, "question");
    conv.enqueue({
      requestId: "msg-1",
      content: "scheduled follow-up",
      metadata: { automated: true },
    });

    supersedePendingInteractionsOnEnqueue(QUESTION_CONV, "msg-1");

    expect(question.result()).toBeUndefined();
    expect(conv.abortCount()).toBe(1);
  });

  test("supersedes instead when two questions are parked at once", () => {
    // Which prompt the text answers would be a guess, so the old behavior
    // stands: abort the turn and run the message as its own turn.
    const conv = registerParkedTurn(QUESTION_CONV);
    const first = registerInteraction(QUESTION_CONV, "question", {
      requestId: "question-a",
    });
    const second = registerInteraction(QUESTION_CONV, "question", {
      requestId: "question-b",
    });

    supersedePendingInteractionsOnEnqueue(QUESTION_CONV, "msg-1");

    expect(first.result()).toBeUndefined();
    expect(second.result()).toBeUndefined();
    expect(conv.abortCount()).toBe(1);
  });

  test("leaves a parked secret alone while answering the question", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    const secret = registerInteraction(QUESTION_CONV, "secret");
    const question = registerInteraction(QUESTION_CONV, "question");

    supersedePendingInteractionsOnEnqueue(QUESTION_CONV, "msg-1");

    expect(question.result()?.overall).toBe("completed");
    expect(conv.abortCount()).toBe(0);
    expect(pendingInteractions.get(secret.requestId)?.kind).toBe("secret");
  });

  test("does not answer from a pending confirmation (not a question)", () => {
    const conv = registerParkedTurn(CONFIRMATION_CONV);
    registerInteraction(CONFIRMATION_CONV, "confirmation");

    const answered = answerParkedQuestionWithEnqueuedMessage(
      CONFIRMATION_CONV,
      "msg-1",
    );
    const steered = steerOnEnqueuedMessageIfQuestionParked(
      CONFIRMATION_CONV,
      "msg-1",
    );

    expect(answered).toBe(false);
    expect(steered).toBe(false);
    expect(conv.abortCount()).toBe(0);
    // The message is left on the queue to run as its own turn.
    expect(conv.queuedIds()).toEqual(["msg-1"]);
  });

  test("does nothing when no prompt is parked", () => {
    const conv = registerParkedTurn(NONE_CONV);

    supersedePendingInteractionsOnEnqueue(NONE_CONV, "msg-1");

    expect(conv.abortCount()).toBe(0);
    expect(conv.queuedIds()).toEqual(["msg-1"]);
    expect(conv.emittedTypes()).toEqual([]);
  });
});

describe("steerOnEnqueuedMessageIfQuestionParked", () => {
  afterEach(() => {
    for (const id of registeredRequestIds) {
      pendingInteractions.resolvePendingInteraction(id, "cancelled");
    }
    registeredRequestIds.length = 0;
    deleteConversation(QUESTION_CONV);
    deleteConversation(CONFIRMATION_CONV);
    deleteConversation(NONE_CONV);
  });

  test("steers to the enqueued message when an ask_question is parked", () => {
    const conv = registerParkedTurn(QUESTION_CONV);
    registerInteraction(QUESTION_CONV, "question");

    const steered = steerOnEnqueuedMessageIfQuestionParked(
      QUESTION_CONV,
      "msg-1",
    );

    // The parked turn is aborted (which settles the open question) and marked
    // for tool-result repair so the drain path can pick up the new message.
    expect(steered).toBe(true);
    expect(conv.abortCount()).toBe(1);
    expect(conv.fake.pendingSteerRepair).toBe(true);
  });

  test("steers for a parked question even when a confirmation is also pending", () => {
    // A single model response can open an ask_question and a confirmation
    // concurrently (tools run via Promise.all), so both interactions can be
    // registered at once. The steer must still fire for the question — the
    // enqueue path runs it before the confirmation auto-deny clears entries.
    const conv = registerParkedTurn(QUESTION_CONV);
    registerInteraction(QUESTION_CONV, "confirmation");
    registerInteraction(QUESTION_CONV, "question");

    const steered = steerOnEnqueuedMessageIfQuestionParked(
      QUESTION_CONV,
      "msg-1",
    );

    expect(steered).toBe(true);
    expect(conv.abortCount()).toBe(1);
  });

  test("does not steer for a pending confirmation (not a question)", () => {
    const conv = registerParkedTurn(CONFIRMATION_CONV);
    registerInteraction(CONFIRMATION_CONV, "confirmation");

    const steered = steerOnEnqueuedMessageIfQuestionParked(
      CONFIRMATION_CONV,
      "msg-1",
    );

    expect(steered).toBe(false);
    expect(conv.abortCount()).toBe(0);
  });

  test("does not steer when no prompt is parked", () => {
    const conv = registerParkedTurn(NONE_CONV);

    const steered = steerOnEnqueuedMessageIfQuestionParked(NONE_CONV, "msg-1");

    expect(steered).toBe(false);
    expect(conv.abortCount()).toBe(0);
  });
});

describe("removeByConversation preserves question interactions", () => {
  // The enqueue path's confirmation auto-deny calls removeByConversation before
  // the question is answered or steered to. Questions must survive it (they
  // are settled instead by the answer or by the steer's turn abort) or, when
  // an ask_question and a confirmation are pending concurrently, the queued
  // message would strand behind a question whose entry was cleared (and whose
  // Promise was never settled) before either path fired.
  const CONV = "remove-by-conv-preserve-question";
  const ids: string[] = [];
  function register(kind: "question" | "confirmation"): void {
    const requestId = `rbc-${kind}`;
    pendingInteractions.register(requestId, { conversationId: CONV, kind });
    ids.push(requestId);
  }

  afterEach(() => {
    for (const id of ids) {
      pendingInteractions.resolvePendingInteraction(id, "cancelled");
    }
    ids.length = 0;
  });

  test("removes confirmations but leaves questions registered", () => {
    register("confirmation");
    register("question");

    pendingInteractions.removeByConversation(CONV);

    const remaining = pendingInteractions
      .getByConversation(CONV)
      .map((interaction) => interaction.kind);
    expect(remaining).toEqual(["question"]);
  });
});
