import { describe, expect, test } from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../api/index.js";
import { stripInjectionsForCompaction } from "../context/strip-injections.js";
import type { Message } from "../providers/types.js";
import { CONVERSATION_BUSY_MESSAGE } from "./conversation-messaging.js";
import {
  drainQueue,
  formatCleanResult,
  kickQueueDrain,
} from "./conversation-process.js";
import {
  MessageQueue,
  type QueuedMessage,
} from "./conversation-queue-manager.js";

/**
 * Tests for the `/clean` slash command primitives.
 *
 * `/clean` is wired up so that:
 *   1. Runtime injection prefixes are stripped from user-message text blocks
 *      (same allowlist `/compact` uses).
 *   2. Assistant turns, tool_use blocks, and tool_result blocks are preserved
 *      verbatim — `/clean` never alters history shape.
 *   3. The user-facing result message reports tokens reclaimed and the
 *      number of messages preserved.
 *
 * The slash-routing layer is covered by `conversation-slash-commands.test.ts`;
 * the graph-memory eviction hook is covered by the v2 routing tests. This
 * file focuses on the formatter and the strip behavior that defines the
 * "no history loss" contract.
 */

describe("formatCleanResult", () => {
  test("formats token reclamation and preserved-message count", () => {
    const out = formatCleanResult({
      previousEstimatedInputTokens: 100_000,
      estimatedInputTokens: 95_000,
      maxInputTokens: 200_000,
      preservedMessages: 250,
    });
    expect(out).toContain("Context Cleaned");
    expect(out).toContain("100,000 → 95,000 (5,000 reclaimed)");
    expect(out).toContain("95,000 / 200,000 tokens");
    expect(out).toContain("250 preserved");
  });

  test("renders zero reclaimed when nothing was stripped", () => {
    const out = formatCleanResult({
      previousEstimatedInputTokens: 12_345,
      estimatedInputTokens: 12_345,
      maxInputTokens: 200_000,
      preservedMessages: 10,
    });
    expect(out).toContain("12,345 → 12,345 (0 reclaimed)");
    expect(out).toContain("10 preserved");
  });
});

describe("stripInjectionsForCompaction preserves history shape", () => {
  test("strips known injection prefixes from user text blocks", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<NOW.md Always keep this up to date>\nfoo\n</NOW.md>",
          },
          { type: "text", text: "Hello, please help with X." },
        ],
      },
    ];
    const out = stripInjectionsForCompaction(messages);
    expect(out).toHaveLength(1);
    expect(out[0].content).toHaveLength(1);
    expect(out[0].content[0]).toEqual({
      type: "text",
      text: "Hello, please help with X.",
    });
  });

  test("preserves assistant turns and tool_use/tool_result blocks verbatim", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "<knowledge_base>\nstale kb\n</knowledge_base>",
          },
          { type: "text", text: "Run the calculator." },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Using the calculator." },
          {
            type: "tool_use",
            id: "tool-1",
            name: "calculator",
            input: { expr: "1 + 2" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-1",
            content: "3",
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "The answer is 3." }],
      },
    ];

    const out = stripInjectionsForCompaction(messages);

    expect(out).toHaveLength(4);
    expect(out[0].content).toEqual([
      { type: "text", text: "Run the calculator." },
    ]);
    expect(out[1]).toEqual(messages[1]);
    expect(out[2]).toEqual(messages[2]);
    expect(out[3]).toEqual(messages[3]);
  });

  test("strips <workspace> but leaves <turn_context> and <memory __injected> alone", () => {
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "<turn_context>\nnow\n</turn_context>" },
          { type: "text", text: "<workspace>\nfiles\n</workspace>" },
          { type: "text", text: "<memory __injected>\nrecent\n</memory>" },
        ],
      },
    ];
    const out = stripInjectionsForCompaction(messages);
    expect(out[0].content).toEqual([
      { type: "text", text: "<turn_context>\nnow\n</turn_context>" },
      { type: "text", text: "<memory __injected>\nrecent\n</memory>" },
    ]);
  });
});

/**
 * kickQueueDrain — the never-rejecting drain trigger.
 *
 * Fire-and-forget drain sites (the agent loop's `finally`, route handlers
 * releasing the processing lock) call kickQueueDrain instead of drainQueue
 * directly. A drain whose promise rejects has nothing left to re-trigger it,
 * so the guard retries once, and on a second failure notifies every queued
 * sender while leaving the queue intact for the next drain trigger.
 */

/**
 * MessageQueue whose `peek` throws for the first `peekFailures` calls.
 * `drainQueue`'s batch builder reads `peek(0)` before anything else, so
 * each induced failure rejects exactly one drain attempt.
 */
class FlakyQueue extends MessageQueue {
  peekFailures = 0;

  override peek(index: number = 0): QueuedMessage | undefined {
    if (this.peekFailures > 0) {
      this.peekFailures -= 1;
      throw new Error("batch build exploded");
    }
    return super.peek(index);
  }
}

function isDrainFailure(
  event: AssistantEvent,
): event is Extract<AssistantEvent, { type: "error" }> {
  return event.type === "error" && event.category === "queue_drain_failed";
}

function makeQueued(
  content: string,
  requestId: string,
  events: AssistantEvent[],
  extra?: Partial<QueuedMessage>,
): QueuedMessage {
  return {
    content,
    attachments: [],
    requestId,
    onEvent: (event: AssistantEvent) => {
      events.push(event);
    },
    sentAt: Date.now(),
    ...extra,
  };
}

function makeFakeConversation(
  options: { persistError?: Error; activityFailures?: number } = {},
) {
  const queue = new FlakyQueue();
  const persistCalls: string[] = [];
  // Post-dequeue failure injection: emitActivityState runs after the
  // message has been popped from the queue, so a throw here exercises the
  // restore path rather than the pre-mutation (peek) path.
  let activityFailures = options.activityFailures ?? 0;
  const conversation = asConversation({
    conversationId: "conv-drain-kick",
    queue,
    pendingSteerRepair: false,
    preactivatedSkillIds: undefined,
    messages: [],
    surfaceActionRequestIds: new Set<string>(),
    activeSurfaceId: undefined,
    ensureHostProxiesForTurn: () => {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    getTurnChannelContext: () => null,
    setTurnChannelContext: () => {},
    getTurnInterfaceContext: () => null,
    setTurnInterfaceContext: () => {},
    setTransportHints: () => {},
    emitActivityState: () => {
      if (activityFailures > 0) {
        activityFailures -= 1;
        throw new Error("activity emit exploded");
      }
    },
    isProcessing: () => false,
    persistUserMessage: async (opts: { content: string }) => {
      persistCalls.push(opts.content);
      if (options.persistError) {
        throw options.persistError;
      }
      return { id: `msg-${persistCalls.length}`, deduplicated: true };
    },
  });
  return { conversation, queue, persistCalls };
}

describe("kickQueueDrain", () => {
  test("a drain that rejects is retried once and the retry drains the queue", async () => {
    const events: AssistantEvent[] = [];
    // Persist fails with a non-busy error so the retry terminates on the
    // drop-and-continue path instead of entering the full agent loop.
    const { conversation, queue, persistCalls } = makeFakeConversation({
      persistError: new Error("disk exploded"),
    });
    queue.push(makeQueued("hello there", "r1", events));
    queue.peekFailures = 1;

    await kickQueueDrain(conversation);

    // The first attempt rejected before touching the queue; the retry got
    // all the way to persist — the queue did not strand.
    expect(persistCalls.length).toBe(1);
    expect(queue.length).toBe(0);
    expect(events.filter(isDrainFailure)).toEqual([]);
  });

  test("a second failure notifies every queued sender and keeps the queue intact", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeFakeConversation();
    queue.push(makeQueued("first", "r1", events));
    queue.push(makeQueued("second", "r2", events));
    queue.peekFailures = 2;

    await kickQueueDrain(conversation);

    // Both attempts rejected: nothing was drained or dropped, and each
    // sender received a queue_drain_failed error so the stall is visible.
    expect(persistCalls).toEqual([]);
    expect(queue.length).toBe(2);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
    const failures = events.filter(isDrainFailure);
    expect(failures.map((event) => event.requestId).sort()).toEqual([
      "r1",
      "r2",
    ]);
  });

  test("a throw after the dequeue restores the message so the retry retries it", async () => {
    const events: AssistantEvent[] = [];
    // Persist fails with a non-busy error so the retry terminates on the
    // drop-and-continue path instead of entering the full agent loop.
    const { conversation, queue, persistCalls } = makeFakeConversation({
      persistError: new Error("disk exploded"),
      activityFailures: 1,
    });
    queue.push(makeQueued("hello there", "r1", events));

    await kickQueueDrain(conversation);

    // The first attempt popped r1 and then threw; the restore put it back,
    // so the retry drained r1 itself instead of skipping past it.
    expect(persistCalls).toEqual(["hello there"]);
    expect(queue.length).toBe(0);
    expect(events.filter(isDrainFailure)).toEqual([]);
  });

  test("a persistent post-dequeue throw leaves the message queued and notified", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeFakeConversation({
      activityFailures: 2,
    });
    queue.push(makeQueued("hello there", "r1", events));

    await kickQueueDrain(conversation);

    // Both attempts popped and restored r1: it is back at the head and its
    // sender was told about the stall — not silently lost.
    expect(persistCalls).toEqual([]);
    expect(queue.length).toBe(1);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(events.filter(isDrainFailure).length).toBe(1);
  });

  test("a batch popped before a throw is restored in order", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeFakeConversation({
      activityFailures: 2,
    });
    queue.push(makeQueued("first", "r1", events));
    queue.push(makeQueued("second", "r2", events));

    await kickQueueDrain(conversation);

    // Both batchable messages were shifted out together; both attempts threw
    // after the pop, and the restore preserved their order for the next
    // drain trigger.
    expect(persistCalls).toEqual([]);
    expect(queue.length).toBe(2);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
    const failures = events.filter(isDrainFailure);
    expect(failures.map((event) => event.requestId).sort()).toEqual([
      "r1",
      "r2",
    ]);
  });

  test("a healthy drain runs once with no retry and no failure events", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeFakeConversation({
      persistError: new Error("disk exploded"),
    });
    queue.push(makeQueued("hello there", "r1", events));

    await kickQueueDrain(conversation);

    expect(persistCalls.length).toBe(1);
    expect(queue.length).toBe(0);
    expect(events.filter(isDrainFailure)).toEqual([]);
  });
});

/**
 * Queue-drain behavior under processing-lock contention.
 *
 * When another turn (e.g. a barged-in voice turn woken by the idle
 * transition) takes the lock between a drain's dequeue and its persist,
 * the dequeued message must be requeued at the FRONT of the queue — not
 * dropped through the generic persist-failure path. The lock holder's own
 * finally block re-drains the queue.
 */

function makeContendedConversation(options: {
  persistError?: Error;
  persistErrors?: Error[];
  processing?: boolean;
  pendingSteerRepair?: boolean;
}) {
  const queue = new MessageQueue();
  const persistCalls: string[] = [];
  // Every per-turn conversation mutation the drain paths perform before
  // their persist, so tests can assert an early requeue touched none of it.
  const mutationCalls: string[] = [];
  const persistErrors = options.persistErrors ?? [];
  const conversation = asConversation({
    conversationId: "conv-drain-requeue",
    queue,
    pendingSteerRepair: options.pendingSteerRepair ?? false,
    preactivatedSkillIds: undefined,
    messages: [],
    surfaceActionRequestIds: new Set<string>(),
    activeSurfaceId: undefined,
    ensureHostProxiesForTurn: () => {
      mutationCalls.push("ensureHostProxiesForTurn");
    },
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    getTurnChannelContext: () => null,
    setTurnChannelContext: () => {
      mutationCalls.push("setTurnChannelContext");
    },
    getTurnInterfaceContext: () => null,
    setTurnInterfaceContext: () => {
      mutationCalls.push("setTurnInterfaceContext");
    },
    setTransportHints: () => {
      mutationCalls.push("setTransportHints");
    },
    emitActivityState: () => {
      mutationCalls.push("emitActivityState");
    },
    isProcessing: () => options.processing ?? false,
    persistUserMessage: async (opts: { content: string }) => {
      persistCalls.push(opts.content);
      const err = persistErrors.shift() ?? options.persistError;
      if (err) {
        throw err;
      }
      return { id: `msg-${persistCalls.length}`, deduplicated: true };
    },
  });
  return { conversation, queue, persistCalls, mutationCalls };
}

describe("drainQueue under processing-lock contention", () => {
  test("a busy persist requeues the message at the front instead of dropping it", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeContendedConversation({
      persistError: new Error(CONVERSATION_BUSY_MESSAGE),
    });
    queue.push(makeQueued("hello there", "r1", events));
    queue.push(makeQueued("and another", "r2", events));

    await drainQueue(conversation);

    // Exactly one persist attempt; the message is back at the head and the
    // second message was not drained past it.
    expect(persistCalls.length).toBe(1);
    expect(queue.length).toBe(2);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
    // No error event reached the client — the message is not dropped.
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  });

  test("a lock already held when a single message drains requeues it without touching conversation state", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls, mutationCalls } =
      makeContendedConversation({ processing: true });
    queue.push(makeQueued("hello there", "r1", events));

    await drainQueue(conversation);

    // Requeued intact, and the drain mutated nothing: no per-turn context
    // setters, no dequeue events to the client, no persist attempt.
    expect(queue.length).toBe(1);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(persistCalls).toEqual([]);
    expect(mutationCalls).toEqual([]);
    expect(events).toEqual([]);
    expect(conversation.preactivatedSkillIds).toBeUndefined();
  });

  test("a lock already held when a batch drains requeues it in order without touching conversation state", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls, mutationCalls } =
      makeContendedConversation({ processing: true });
    queue.push(makeQueued("hello there", "r1", events));
    queue.push(makeQueued("and another", "r2", events));

    await drainQueue(conversation);

    expect(queue.length).toBe(2);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
    expect(persistCalls).toEqual([]);
    expect(mutationCalls).toEqual([]);
    expect(events).toEqual([]);
  });

  test("a steered drain requeued by the early lock check restores the steer promotion", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls, mutationCalls } =
      makeContendedConversation({ processing: true, pendingSteerRepair: true });
    queue.push(makeQueued("steered head", "r1", events));
    queue.push(makeQueued("queued tail", "r2", events));

    await drainQueue(conversation);

    // The re-drain must see pendingSteerRepair=true so it promotes the
    // steered head alone instead of batching it with the tail.
    expect(conversation.pendingSteerRepair).toBe(true);
    expect(queue.length).toBe(2);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
    expect(persistCalls).toEqual([]);
    expect(mutationCalls).toEqual([]);
  });

  test("a steered drain requeued by a busy persist restores the steer promotion", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeContendedConversation({
      persistError: new Error(CONVERSATION_BUSY_MESSAGE),
      pendingSteerRepair: true,
    });
    queue.push(makeQueued("steered head", "r1", events));
    queue.push(makeQueued("queued tail", "r2", events));

    await drainQueue(conversation);

    expect(conversation.pendingSteerRepair).toBe(true);
    expect(persistCalls.length).toBe(1);
    expect(queue.length).toBe(2);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
    expect(events.filter((event) => event.type === "error")).toEqual([]);
  });

  test("a non-busy persist failure keeps the drop-and-continue behavior", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue, persistCalls } = makeContendedConversation({
      persistErrors: [new Error("disk exploded")],
    });
    queue.push(makeQueued("hello there", "r1", events));

    await drainQueue(conversation);

    expect(persistCalls.length).toBe(1);
    expect(queue.length).toBe(0);
    expect(
      events.filter(
        (event) => event.type === "error" && event.message === "disk exploded",
      ).length,
    ).toBe(1);
  });
});

/**
 * The corrective `message_requeued` event.
 *
 * A drain announces `message_dequeued` before the steps that can send the
 * message back, so a client that cleared its pending indicator on that
 * announcement needs to be told the message is queued again. The rule is
 * announcement-scoped: a requeue that happens before the announcement owes
 * clients nothing, because they never stopped showing the row as queued.
 */
describe("message_requeued corrective event", () => {
  test("a busy persist tells the sender its announced message is queued again", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue } = makeContendedConversation({
      persistError: new Error(CONVERSATION_BUSY_MESSAGE),
    });
    queue.push(
      makeQueued("hello there", "r1", events, {
        clientMessageId: "nonce-1",
      }),
    );
    queue.push(makeQueued("and another", "r2", events));

    await drainQueue(conversation);

    expect(events.map((event) => event.type)).toEqual([
      "message_dequeued",
      "message_requeued",
    ]);
    expect(events[1]).toEqual({
      type: "message_requeued",
      conversationId: "conv-drain-requeue",
      requestId: "r1",
      // Back at the head, so 1 of the 2 visible queued items.
      position: 1,
      clientMessageId: "nonce-1",
    });
  });

  test("a requeue before the dequeue announcement stays silent", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue } = makeContendedConversation({
      processing: true,
    });
    queue.push(makeQueued("hello there", "r1", events));

    await drainQueue(conversation);

    // The early lock check requeues before announcing anything, so a
    // corrective event here would contradict what the client is showing.
    expect(events).toEqual([]);
    expect(queue.length).toBe(1);
  });

  test("only the batch member whose dequeue was announced is corrected", async () => {
    const headEvents: AssistantEvent[] = [];
    const tailEvents: AssistantEvent[] = [];
    const { conversation, queue } = makeContendedConversation({
      persistError: new Error(CONVERSATION_BUSY_MESSAGE),
    });
    queue.push(makeQueued("hello there", "r1", headEvents));
    queue.push(makeQueued("and another", "r2", tailEvents));

    await drainQueue(conversation);

    // The batch drain announces per member as it walks the batch, and the
    // head's busy persist ends the walk before the tail is announced.
    expect(headEvents.map((event) => event.type)).toEqual([
      "message_dequeued",
      "message_requeued",
    ]);
    expect(tailEvents).toEqual([]);
    expect(queue.peek(0)?.requestId).toBe("r1");
    expect(queue.peek(1)?.requestId).toBe("r2");
  });

  test("a hidden send is announced but never corrected", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue } = makeContendedConversation({
      persistError: new Error(CONVERSATION_BUSY_MESSAGE),
    });
    queue.push(
      makeQueued("wizard closed", "r1", events, {
        metadata: { hidden: true },
      }),
    );

    await drainQueue(conversation);

    // Hidden sends get no queued ack and render no client row, so there is
    // nothing for a corrective event to restore.
    expect(events.some((event) => event.type === "message_requeued")).toBe(
      false,
    );
    expect(queue.peek(0)?.requestId).toBe("r1");
  });

  test("a second contention round corrects the message again", async () => {
    const events: AssistantEvent[] = [];
    const { conversation, queue } = makeContendedConversation({
      persistErrors: [
        new Error(CONVERSATION_BUSY_MESSAGE),
        new Error(CONVERSATION_BUSY_MESSAGE),
      ],
    });
    queue.push(makeQueued("hello there", "r1", events));

    await drainQueue(conversation);
    await drainQueue(conversation);

    // Each round re-announces the dequeue, so each round owes its own
    // correction: the flag settles per announcement, not once per message.
    expect(events.map((event) => event.type)).toEqual([
      "message_dequeued",
      "message_requeued",
      "message_dequeued",
      "message_requeued",
    ]);
  });
});
