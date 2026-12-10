/**
 * Queue-branch contract for hidden sends in POST /v1/messages.
 *
 * A hidden send is a machine signal (e.g. the channel-setup wizard-close
 * marker), not a user decision — when it queues behind an in-flight turn it
 * must NOT supersede pending interactions: no auto-denied confirmations, no
 * steer of a parked ask_question. A visible send in the same state keeps the
 * existing supersede behavior ("the user chose to move on").
 */
import { afterEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { AssistantEventHub } from "../runtime/assistant-event-hub.js";

process.env.DISABLE_HTTP_AUTH = "true";

mock.module("../persistence/conversation-key-store.js", () => ({
  getOrCreateConversation: () => ({ conversationId: "conv-hidden-queue" }),
  getConversationByKey: () => null,
}));

mock.module("../runtime/guardian-reply-router.js", () => ({
  routeGuardianReply: async () => ({
    consumed: false,
    decisionApplied: false,
    type: "not_consumed",
  }),
}));

mock.module("../channels/gateway-guardian-requests.js", () => ({
  createGuardianRequest: async (params: Record<string, unknown>) => ({
    ...params,
    requestCode: "ABC123",
  }),
}));

mock.module("../runtime/confirmation-request-guardian-bridge.js", () => ({
  bridgeConfirmationRequestToGuardian: async () => undefined,
}));

mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  addMessage: async (_conversationId: string, role: string) => ({
    id: role === "user" ? "persisted-user-id" : "persisted-assistant-id",
    deduplicated: false,
  }),
  extractImageSourcePaths: () => undefined,
  getConversation: () => null,
  getConversationOverrideProfile: () => undefined,
  getMessages: () => [],
  isHiddenMessageMetadata: (meta: Record<string, unknown> | undefined) =>
    meta?.hidden === true,
  provenanceFromTrustContext: (ctx: unknown) =>
    ctx
      ? { provenanceTrustClass: jsonObjectSchema.parse(ctx).trustClass }
      : { provenanceTrustClass: "unknown" },
  setConversationOriginChannelIfUnset: () => {},
  setConversationOriginInterfaceIfUnset: () => {},
  setConversationInferenceProfile: () => {},
  setConversationEnabledPlugins: () => {},
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
  recordConversationPersistedSeq: () => {},
}));

mock.module("../persistence/conversation-disk-view.js", () => ({
  syncMessageToDisk: () => {},
  updateMetaFile: () => {},
}));

mock.module("../persistence/attachments-store.js", () => ({
  getAttachmentsByIds: () => [],
  resolveAttachmentsForPersist: () => [],
  attachmentExists: () => false,
  linkAttachmentToMessage: () => {},
  attachInlineAttachmentToMessage: () => {},
  validateAttachmentUpload: () => ({ ok: true }),
}));

mock.module("./conversation-process.js", () => ({
  buildModelInfoEvent: () => ({
    type: "model_info",
    model: "claude-opus-4-7",
    provider: "anthropic",
    configuredProviders: ["anthropic"],
  }),
  isModelSlashCommand: () => false,
  formatCompactResult: () => "",
}));

const realLocalActorIdentity =
  await import("../runtime/local-actor-identity.js");
mock.module("../runtime/local-actor-identity.js", () => ({
  ...realLocalActorIdentity,
}));

mock.module("../runtime/trust-context-resolver.js", () => ({
  resolveTrustContext: () => ({
    trustClass: "guardian",
    sourceChannel: "cadet",
  }),
  withSourceChannel: (sourceChannel: unknown, ctx: unknown) => ({
    ...jsonObjectSchema.parse(ctx),
    sourceChannel,
  }),
}));

mock.module("../contacts/guardian-delivery-reader.js", () => ({
  getGuardianDelivery: async () => [
    {
      channelType: "cadet",
      contactId: "guardian-contact",
      principalId: "test-user",
      address: "test-user",
      status: "active",
    },
  ],
}));

mock.module("../ipc/gateway-client.js", () => ({
  ipcCall: async () => ({ ok: true }),
}));

import { callHandler } from "../__tests__/helpers/call-route-handler.js";
import {
  asConversation,
  mockMessageQueue,
} from "../__tests__/helpers/mock-conversation.js";
import * as pendingInteractions from "../runtime/pending-interactions.js";
import { ROUTES } from "../runtime/routes/conversation-query-routes.js";
import { handleSendMessage } from "../runtime/routes/conversation-routes.js";
import type { Conversation } from "./conversation.js";
import type {
  QueuedMessage,
  QueueDrainReason,
} from "./conversation-queue-manager.js";
import { MessageQueue } from "./conversation-queue-manager.js";
import { DEFAULT_MAX_QUEUE_BYTES } from "./conversation-queue-manager.js";
import {
  deleteConversation,
  setConversation,
} from "./conversation-registry.js";

const CONV_ID = "conv-hidden-queue";

/** A minimal queued message the queue fake can hand back for a requestId. */
function queuedItem(requestId: string): QueuedMessage {
  return {
    content: "",
    attachments: [],
    requestId,
    onEvent: () => {},
    sentAt: 0,
  };
}

interface BusyConversationSpies {
  conversation: Conversation;
  enqueuedMetadata: () => Record<string, unknown> | undefined;
  denyAllCount: () => number;
  abortCount: () => number;
  agentLoopOptions: () => Record<string, unknown> | undefined;
}

/**
 * A live conversation with a pending tool confirmation. `processing: true`
 * models a mid-turn conversation (queue branch); `false` an idle one whose
 * confirmation outlived its turn (e.g. a guardian approval awaiting a
 * channel reply).
 */
function makeConversationWithPendingConfirmation(
  processing: boolean,
): BusyConversationSpies {
  let enqueuedMetadata: Record<string, unknown> | undefined;
  let denyAllCount = 0;
  let abortCount = 0;
  let agentLoopOptions: Record<string, unknown> | undefined;
  const conversation: Conversation = asConversation({
    conversationId: CONV_ID,
    messages: [],
    abortController: Object.assign(Object.create(AbortController.prototype), {
      abort: () => {
        abortCount += 1;
      },
    }),
    currentRequestId: undefined,
    queue: mockMessageQueue({
      length: 0,
      promoteToHead: queuedItem,
    }),
    pendingSteerRepair: false,
    // Stores rather than discarding, so a test can observe which trust the
    // route resolved and move the slot afterwards.
    setTrustContext(this: { trustContext: unknown }, ctx: unknown) {
      this.trustContext = ctx;
    },
    replayActivityState: () => {},
    emitConfirmationStateChanged: () => {},
    emitActivityState: () => {},
    setTurnChannelContext: () => {},
    setTurnInterfaceContext: () => {},
    getTurnChannelContext: () => null,
    getTurnInterfaceContext: () => null,
    ensureActorScopedHistory: async () => {},
    isProcessing: () => processing,
    setProcessing: () => {},
    hasAnyPendingConfirmation: () => true,
    denyAllPendingConfirmations: () => {
      denyAllCount += 1;
    },
    enqueueMessage: (options: { metadata?: Record<string, unknown> }) => {
      enqueuedMetadata = options.metadata;
      return { queued: true, requestId: "queued-id" };
    },
    persistUserMessage: async () => ({
      id: "persisted-user-id",
      deduplicated: false,
    }),
    runAgentLoop: async (
      _content: string,
      _messageId: string,
      options?: Record<string, unknown>,
    ) => {
      agentLoopOptions = options;
    },
    setPreactivatedSkillIds: () => {},
    drainQueue: async (_reason?: string) => {},
    kickDrainQueue: async (
      reason?: QueueDrainReason,
      _origin?: string,
    ): Promise<void> => {
      await conversation.drainQueue(reason);
    },
    warmPromptCache: async () => {},
    getMessages: () => [],
    assistantId: "self",
    trustContext: undefined,
    hasPendingConfirmation: () => false,
    setHostBrowserProxy: () => {},
    setHostCuProxy: () => {},
    addPreactivatedSkillId: () => {},
    usageStats: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.05 },
  });
  return {
    conversation,
    enqueuedMetadata: () => enqueuedMetadata,
    denyAllCount: () => denyAllCount,
    abortCount: () => abortCount,
    agentLoopOptions: () => agentLoopOptions,
  };
}

function makeBusyConversation(): BusyConversationSpies {
  return makeConversationWithPendingConfirmation(true);
}

function makeRequest(extras: Record<string, unknown> = {}) {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-cadet-actor-principal-id": "test-user",
      "x-cadet-principal-type": "actor",
    },
    body: JSON.stringify({
      conversationKey: "hidden-queue-key",
      content:
        "[User action on channel_setup surface: closed the slack setup wizard]",
      sourceChannel: "cadet",
      interface: "macos",
      ...extras,
    }),
  });
}

function makeDeps(conversation: Conversation) {
  return {
    sendMessageDeps: {
      getOrCreateConversation: async () => conversation,
      assistantEventHub: Object.assign(new AssistantEventHub(), {
        publish: async () => {},
      }),
      resolveAttachments: () => [],
    },
  };
}

const registeredRequestIds: string[] = [];
function registerConfirmation(): void {
  const requestId = `pending-confirmation-${registeredRequestIds.length}`;
  pendingInteractions.register(requestId, {
    conversationId: CONV_ID,
    kind: "confirmation",
  });
  registeredRequestIds.push(requestId);
}

afterEach(() => {
  for (const id of registeredRequestIds) {
    pendingInteractions.resolvePendingInteraction(id, "cancelled");
  }
  registeredRequestIds.length = 0;
  deleteConversation(CONV_ID);
});

describe("hidden sends queued behind an in-flight turn", () => {
  test("carry hidden metadata and do NOT supersede pending interactions", async () => {
    const spies = makeBusyConversation();
    setConversation(CONV_ID, spies.conversation);
    registerConfirmation();

    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(spies.conversation)),
      makeRequest({ hidden: true }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    // Queued with the transcript-suppression flag intact...
    expect(spies.enqueuedMetadata()?.hidden).toBe(true);
    // ...without auto-denying the live approval prompt or aborting the turn:
    // a passive UI event is not the user choosing to move on.
    expect(spies.denyAllCount()).toBe(0);
    expect(spies.abortCount()).toBe(0);
  });

  test("visible sends in the same state keep the supersede behavior", async () => {
    const spies = makeBusyConversation();
    setConversation(CONV_ID, spies.conversation);
    registerConfirmation();

    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(spies.conversation)),
      makeRequest({ content: "actually, do this instead" }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    expect(spies.enqueuedMetadata()?.hidden).toBeUndefined();
    // The typed message supersedes: pending confirmations are auto-denied.
    // The interrupt path and the queue-branch sweep both deny (idempotent),
    // so the count is an implementation detail — the denial is the contract.
    expect(spies.denyAllCount()).toBeGreaterThanOrEqual(1);
  });
});

describe("hidden sends to an idle conversation with a pending confirmation", () => {
  test("do NOT auto-deny the confirmation and mark the turn as a hidden prompt", async () => {
    const spies = makeConversationWithPendingConfirmation(false);
    setConversation(CONV_ID, spies.conversation);
    registerConfirmation();

    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(spies.conversation)),
      makeRequest({ hidden: true }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    // The confirmation that outlived its turn (e.g. a guardian approval
    // awaiting a channel reply) survives the machine signal...
    expect(spies.denyAllCount()).toBe(0);
    // ...and the turn is flagged so prompt-as-user-speech consumers (title
    // generation) skip it.
    expect(spies.agentLoopOptions()?.isHiddenPrompt).toBe(true);
  });

  test("visible sends to the same state keep the idle auto-deny cleanup", async () => {
    const spies = makeConversationWithPendingConfirmation(false);
    setConversation(CONV_ID, spies.conversation);
    registerConfirmation();

    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(spies.conversation)),
      makeRequest({ content: "hello again" }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    expect(spies.denyAllCount()).toBe(1);
    expect(spies.agentLoopOptions()?.isHiddenPrompt).toBeUndefined();
  });
});

describe("POST /messages turn trust", () => {
  test("the idle send path runs its turn under the trust resolved for the request", async () => {
    // The idle web path does not go through `processMessage`; it persists and
    // calls `runAgentLoop` directly. Without the captured trust travelling
    // with that call, the loop re-reads the conversation slot when it opens,
    // and the slot is writable in between by paths that do not own this turn
    // (channel ingress for another actor, live-voice hydration, pointer
    // elevation, the voice bridge).
    //
    // The defect here is at the call site, not inside the loop, so observing
    // the options the route passes is sufficient. The re-read *inside* the
    // loop is covered separately against a real Conversation, since a stub
    // like this one cannot see it.
    const spies = makeConversationWithPendingConfirmation(false);
    setConversation(CONV_ID, spies.conversation);

    const conversation = spies.conversation;

    // Another actor writes the slot inside the window, after the route
    // resolves this request's trust and before the loop call.
    let slotMoved = false;
    conversation["persistUserMessage"] = async () => {
      conversation["trustContext"] = {
        trustClass: "trusted_contact",
        sourceChannel: "slack",
        requesterExternalUserId: "U-other-actor",
      };
      slotMoved = true;
      return { id: "persisted-user-id", deduplicated: false };
    };

    const res = await callHandler(
      (args) => handleSendMessage(args, makeDeps(spies.conversation)),
      makeRequest({ content: "run a command" }),
      undefined,
      202,
    );

    expect(res.status).toBe(202);
    // Guard the test itself: if the injection stopped running the assertion
    // below would pass for the wrong reason.
    expect(slotMoved).toBe(true);
    expect(conversation["trustContext"]).toHaveProperty(
      "trustClass",
      "trusted_contact",
    );

    // The turn carries the trust this request resolved, not the moved slot.
    const turnTrust = z
      .looseObject({ trustClass: z.string().optional() })
      .optional()
      .parse(spies.agentLoopOptions()?.turnTrustContext);
    expect(turnTrust).toBeDefined();
    expect(turnTrust?.trustClass).toBe("guardian");
  });
});

function makeItem(content: string, requestId: string): QueuedMessage {
  return {
    content,
    attachments: [],
    requestId,
    onEvent: () => {},
    sentAt: Date.now(),
  };
}

describe("MessageQueue.promoteToHead", () => {
  test("returns undefined when queue is empty", () => {
    const q = new MessageQueue();
    expect(q.promoteToHead("nonexistent")).toBeUndefined();
  });

  test("returns undefined when requestId is not found", () => {
    const q = new MessageQueue();
    q.push(makeItem("a", "r1"));
    q.push(makeItem("b", "r2"));
    expect(q.promoteToHead("r99")).toBeUndefined();
    // Queue unchanged
    expect(q.peek(0)?.requestId).toBe("r1");
    expect(q.peek(1)?.requestId).toBe("r2");
  });

  test("no-op when the message is already at head", () => {
    const q = new MessageQueue();
    q.push(makeItem("a", "r1"));
    q.push(makeItem("b", "r2"));

    const bytesBefore = q.totalBytes;
    const result = q.promoteToHead("r1");

    expect(result).toBeDefined();
    expect(result?.requestId).toBe("r1");
    expect(q.peek(0)?.requestId).toBe("r1");
    expect(q.peek(1)?.requestId).toBe("r2");
    expect(q.length).toBe(2);
    expect(q.totalBytes).toBe(bytesBefore);
  });

  test("moves a middle item to head", () => {
    const q = new MessageQueue();
    q.push(makeItem("a", "r1"));
    q.push(makeItem("b", "r2"));
    q.push(makeItem("c", "r3"));

    const bytesBefore = q.totalBytes;
    const result = q.promoteToHead("r2");

    expect(result).toBeDefined();
    expect(result?.requestId).toBe("r2");
    expect(q.peek(0)?.requestId).toBe("r2");
    expect(q.peek(1)?.requestId).toBe("r1");
    expect(q.peek(2)?.requestId).toBe("r3");
    expect(q.length).toBe(3);
    expect(q.totalBytes).toBe(bytesBefore);
  });

  test("moves the last item to head", () => {
    const q = new MessageQueue();
    q.push(makeItem("a", "r1"));
    q.push(makeItem("b", "r2"));
    q.push(makeItem("c", "r3"));

    const bytesBefore = q.totalBytes;
    const result = q.promoteToHead("r3");

    expect(result).toBeDefined();
    expect(result?.requestId).toBe("r3");
    expect(q.peek(0)?.requestId).toBe("r3");
    expect(q.peek(1)?.requestId).toBe("r1");
    expect(q.peek(2)?.requestId).toBe("r2");
    expect(q.length).toBe(3);
    expect(q.totalBytes).toBe(bytesBefore);
  });

  test("byte accounting unchanged after promote (item is reordered, not added/removed)", () => {
    const q = new MessageQueue(10_000);
    q.push(makeItem("short", "r1"));
    q.push(makeItem("a".repeat(200), "r2"));
    q.push(makeItem("medium text", "r3"));

    const bytesBefore = q.totalBytes;
    q.promoteToHead("r2");
    expect(q.totalBytes).toBe(bytesBefore);

    // shift all and verify bytes go to 0
    q.shift();
    q.shift();
    q.shift();
    expect(q.totalBytes).toBe(0);
  });

  test("promoted item is returned by shift()", () => {
    const q = new MessageQueue();
    q.push(makeItem("a", "r1"));
    q.push(makeItem("b", "r2"));
    q.push(makeItem("c", "r3"));

    q.promoteToHead("r3");
    const head = q.shift();
    expect(head?.requestId).toBe("r3");
    expect(head?.content).toBe("c");
  });
});

/**
 * Authorization for steering to a queued message.
 *
 * Steering aborts the in-flight generation and promotes the named queued
 * message to the head of the queue, so it is scoped to the actor principal
 * that enqueued the message the same way deletion is: every subscriber sees
 * every `message_queued` ack, so requestIds are not secrets and cannot stand
 * in for authorization. The caller identity is normalized exactly as the send
 * path normalizes it before recording `sourceActorPrincipalId`.
 */

const steerRoute = ROUTES.find(
  (route) => route.operationId === "messages_queued_steer",
)!;

const registered: string[] = [];

interface QueuedFixture {
  requestId: string;
  sourceActorPrincipalId?: string;
}

/**
 * Register a live, mid-turn conversation holding `items`. The steer path
 * reads the in-memory registry and touches no persistence, so a queue-only
 * stand-in exercises the real code.
 */
function seedProcessingConversation(
  conversationId: string,
  items: QueuedFixture[],
): { queue: MessageQueue; aborted: () => boolean } {
  const queue = new MessageQueue();
  for (const item of items) {
    queue.push({
      content: `content for ${item.requestId}`,
      attachments: [],
      requestId: item.requestId,
      onEvent: () => {},
      sentAt: Date.now(),
      sourceActorPrincipalId: item.sourceActorPrincipalId,
    });
  }
  const abortController = new AbortController();
  const conversation = {
    conversationId,
    queue,
    isProcessing: () => true,
    pendingSteerRepair: false,
    abortController,
    denyAllPendingConfirmations: () => {},
  };
  setConversation(conversationId, asConversation(conversation));
  registered.push(conversationId);
  return { queue, aborted: () => abortController.signal.aborted };
}

function dispatchSteer(args: {
  conversationId: string;
  requestId: string;
  actorPrincipalId?: string;
}) {
  return Promise.resolve(
    steerRoute.handler({
      pathParams: { id: args.requestId },
      queryParams: { conversationId: args.conversationId },
      headers:
        args.actorPrincipalId !== undefined
          ? { "x-cadet-actor-principal-id": args.actorPrincipalId }
          : {},
    }),
  );
}

afterEach(() => {
  for (const conversationId of registered.splice(0)) {
    deleteConversation(conversationId);
  }
  delete process.env.DISABLE_HTTP_AUTH;
});

describe("queued message steer: actor scoping", () => {
  test("a different actor principal cannot steer to someone else's queued message", async () => {
    const { queue, aborted } = seedProcessingConversation("conv-steer-1", [
      { requestId: "r-head", sourceActorPrincipalId: "actor-owner" },
      { requestId: "r-target", sourceActorPrincipalId: "actor-owner" },
    ]);

    await expect(
      dispatchSteer({
        conversationId: "conv-steer-1",
        requestId: "r-target",
        actorPrincipalId: "actor-bystander",
      }),
    ).rejects.toThrow("sent by a different user");

    // The queue order is untouched and the live generation kept running.
    expect(queue.peek(0)?.requestId).toBe("r-head");
    expect(aborted()).toBe(false);
  });

  test("the enqueuing actor principal can steer to its own queued message", async () => {
    const { queue, aborted } = seedProcessingConversation("conv-steer-2", [
      { requestId: "r-head", sourceActorPrincipalId: "actor-owner" },
      { requestId: "r-target", sourceActorPrincipalId: "actor-owner" },
    ]);

    expect(
      await dispatchSteer({
        conversationId: "conv-steer-2",
        requestId: "r-target",
        actorPrincipalId: "actor-owner",
      }),
    ).toEqual({
      ok: true,
      conversationId: "conv-steer-2",
      requestId: "r-target",
    });

    expect(queue.peek(0)?.requestId).toBe("r-target");
    expect(aborted()).toBe(true);
  });

  test("a caller with no actor principal is the guardian by construction", async () => {
    const { queue } = seedProcessingConversation("conv-steer-3", [
      { requestId: "r-head", sourceActorPrincipalId: "actor-owner" },
      { requestId: "r-target", sourceActorPrincipalId: "actor-owner" },
    ]);

    // Local/IPC and service principals carry no actorPrincipalId; the CLI
    // must keep being able to steer.
    await dispatchSteer({
      conversationId: "conv-steer-3",
      requestId: "r-target",
    });

    expect(queue.peek(0)?.requestId).toBe("r-target");
  });

  test("a daemon-internal enqueue with no recorded requester stays steerable", async () => {
    const { queue } = seedProcessingConversation("conv-steer-4", [
      { requestId: "r-head" },
      { requestId: "r-target" },
    ]);

    await dispatchSteer({
      conversationId: "conv-steer-4",
      requestId: "r-target",
      actorPrincipalId: "actor-anyone",
    });

    expect(queue.peek(0)?.requestId).toBe("r-target");
  });
});

function makeItemMessageQueue(content: string, requestId = "r"): QueuedMessage {
  return {
    content,
    attachments: [],
    requestId,
    onEvent: () => {},
    sentAt: Date.now(),
  };
}

describe("MessageQueue.peek", () => {
  test("peek(0) on empty queue returns undefined", () => {
    const q = new MessageQueue();
    expect(q.peek(0)).toBeUndefined();
  });

  test("peek(0) on non-empty queue returns head without mutating length or totalBytes", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("first", "r1"));
    q.push(makeItemMessageQueue("second", "r2"));

    const lengthBefore = q.length;
    const bytesBefore = q.totalBytes;

    const head = q.peek(0);
    expect(head).toBeDefined();
    expect(head?.requestId).toBe("r1");
    expect(head?.content).toBe("first");

    expect(q.length).toBe(lengthBefore);
    expect(q.totalBytes).toBe(bytesBefore);
  });

  test("peek(2) returns the third item; peek(99) returns undefined", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("a", "r1"));
    q.push(makeItemMessageQueue("b", "r2"));
    q.push(makeItemMessageQueue("c", "r3"));

    expect(q.peek(2)?.requestId).toBe("r3");
    expect(q.peek(99)).toBeUndefined();
  });
});

describe("MessageQueue.shiftN", () => {
  test("shiftN(0) returns [] and does not mutate", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("a", "r1"));
    q.push(makeItemMessageQueue("b", "r2"));

    const lengthBefore = q.length;
    const bytesBefore = q.totalBytes;

    const popped = q.shiftN(0);
    expect(popped).toEqual([]);
    expect(q.length).toBe(lengthBefore);
    expect(q.totalBytes).toBe(bytesBefore);
  });

  test("shiftN(2) on a 3-item queue returns the first two in FIFO order; length becomes 1; totalBytes matches remaining", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("a", "r1"));
    q.push(makeItemMessageQueue("b", "r2"));
    q.push(makeItemMessageQueue("c", "r3"));

    // Capture the remaining-item bytes by draining a fresh queue with just "c".
    const reference = new MessageQueue();
    reference.push(makeItemMessageQueue("c", "r3"));
    const expectedRemainingBytes = reference.totalBytes;

    const popped = q.shiftN(2);
    expect(popped.map((m) => m.requestId)).toEqual(["r1", "r2"]);
    expect(q.length).toBe(1);
    expect(q.totalBytes).toBe(expectedRemainingBytes);
    expect(q.peek(0)?.requestId).toBe("r3");
  });

  test("shiftN(99) on a 3-item queue returns all three; length becomes 0; totalBytes becomes 0", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("a", "r1"));
    q.push(makeItemMessageQueue("b", "r2"));
    q.push(makeItemMessageQueue("c", "r3"));

    const popped = q.shiftN(99);
    expect(popped.map((m) => m.requestId)).toEqual(["r1", "r2", "r3"]);
    expect(q.length).toBe(0);
    expect(q.totalBytes).toBe(0);
  });

  test("after shiftN, a subsequent push up to the budget still succeeds (byte accounting not drifted)", () => {
    // Tight budget so we can verify the freed bytes are exactly correct.
    // Each 500-char item ≈ 500*2 + 512 = 1512 bytes.
    // Budget of 3000 fits two items (3024 > 3000 — actually only one, since 1512+1512=3024 exceeds).
    // Use 4000: fits two (3024) but not three (4536).
    const q = new MessageQueue(4_000);
    expect(q.push(makeItemMessageQueue("a".repeat(500), "r1"))).toBe(true);
    expect(q.push(makeItemMessageQueue("b".repeat(500), "r2"))).toBe(true);
    expect(q.push(makeItemMessageQueue("c".repeat(500), "r3"))).toBe(false);

    // Drain both — budget should be fully reclaimed.
    const popped = q.shiftN(2);
    expect(popped).toHaveLength(2);
    expect(q.totalBytes).toBe(0);

    // Now we should be able to push two fresh items again.
    expect(q.push(makeItemMessageQueue("d".repeat(500), "r4"))).toBe(true);
    expect(q.push(makeItemMessageQueue("e".repeat(500), "r5"))).toBe(true);
    expect(q.length).toBe(2);
  });
});

describe("MessageQueue.unshift", () => {
  test("requeues at the front and shift returns it first", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("first", "r1"));
    q.push(makeItemMessageQueue("second", "r2"));

    const popped = q.shift();
    expect(popped?.requestId).toBe("r1");
    q.unshift(popped!);

    expect(q.shift()?.requestId).toBe("r1");
    expect(q.shift()?.requestId).toBe("r2");
  });

  test("byte accounting round-trips through shift + unshift", () => {
    const q = new MessageQueue();
    q.push(makeItemMessageQueue("first", "r1"));
    const bytesBefore = q.totalBytes;

    const popped = q.shift()!;
    q.unshift(popped);

    expect(q.totalBytes).toBe(bytesBefore);
    expect(q.length).toBe(1);
  });

  test("accepts a requeue even when the queue is at its byte budget", () => {
    const q = new MessageQueue(8);
    const item = makeItemMessageQueue("0123456789", "r1");
    // First push into an empty queue is always accepted.
    expect(q.push(item)).toBe(true);
    const popped = q.shift()!;
    q.push(makeItemMessageQueue("xxxxxxxxxx", "r2"));
    // A requeue must never reject: the item was already accepted once.
    q.unshift(popped);
    expect(q.length).toBe(2);
    expect(q.shift()?.requestId).toBe("r1");
  });
});

describe("MessageQueue exports", () => {
  test("DEFAULT_MAX_QUEUE_BYTES is importable and positive", () => {
    expect(typeof DEFAULT_MAX_QUEUE_BYTES).toBe("number");
    expect(DEFAULT_MAX_QUEUE_BYTES).toBeGreaterThan(0);
  });
});
