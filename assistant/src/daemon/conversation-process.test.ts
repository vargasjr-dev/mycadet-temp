import { describe, expect, test } from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../api/index.js";
import { stripInjectionsForCompaction } from "../context/strip-injections.js";
import type { Message } from "../providers/types.js";
import { formatCleanResult, kickQueueDrain } from "./conversation-process.js";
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
): QueuedMessage {
  return {
    content,
    attachments: [],
    requestId,
    onEvent: (event: AssistantEvent) => {
      events.push(event);
    },
    sentAt: Date.now(),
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
