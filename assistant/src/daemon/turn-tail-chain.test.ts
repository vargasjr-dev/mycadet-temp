/**
 * Wiring tests for the `chat.assistant_reply` emit in `runDeferredTurnTail`:
 * which turn outcomes reach the producer, what the tail hands it, and that the
 * emit can neither block nor break turn finalization.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

import pino from "pino";

import { setConfig } from "../__tests__/helpers/set-config.js";
/**
 * Tests for the per-conversation end-of-turn tail chain.
 *
 * The chain lives at module scope keyed by conversation id, which is the whole
 * point: a tail runs after the agent loop released the processing lock, so the
 * conversation reads idle and the live `Conversation` instance can be evicted
 * and rebuilt underneath it. These tests pin the two properties that depend on
 * that: tails scheduled from different instances of the same conversation still
 * run in order, and the map does not accumulate an entry per conversation the
 * daemon has ever served.
 */
import {
  __turnTailChainSizeForTests,
  chainTurnTail,
  settleTurnTail,
} from "./turn-tail-chain.js";
/** Unique per test so cases cannot chain onto each other's tails. */

// The finalize module's import graph reaches the memory indexer; keep it inert
// so no embedding backend is touched.
setConfig("memory", { enabled: false, v2: { enabled: false } });

const CONVERSATION_ID = "conv-tail-1";
const ASSISTANT_MESSAGE_ID = "msg-assistant-1";
const USER_MESSAGE_ID = "msg-user-1";

interface EmitCall {
  conversationId: string;
  assistantMessageId: string;
  userMessageId: string | undefined;
  replyDeliveredInAppOnly?: boolean;
}

const emitCalls: EmitCall[] = [];
const backgroundCalls: Array<{
  recoverOnly?: boolean;
  assistantMessageId?: string;
}> = [];
mock.module("../notifications/background-result-producer.js", () => ({
  emitBackgroundResultNotification: async (params: {
    recoverOnly?: boolean;
    assistantMessageId?: string;
  }) => {
    backgroundCalls.push(params);
  },
}));
/** Ordered trace of the tail's deferred work, for the ordering assertion. */
const trace: string[] = [];
let producerBehavior: "resolve" | "reject" | "hang" = "resolve";

mock.module("../notifications/assistant-reply-producer.js", () => ({
  emitAssistantReplyNotification: (params: EmitCall): Promise<void> => {
    emitCalls.push({
      conversationId: params.conversationId,
      assistantMessageId: params.assistantMessageId,
      userMessageId: params.userMessageId,
      ...("replyDeliveredInAppOnly" in params
        ? { replyDeliveredInAppOnly: params.replyDeliveredInAppOnly }
        : {}),
    });
    trace.push("emit");
    if (producerBehavior === "reject") {
      const rejected = Promise.reject(new Error("simulated producer failure"));
      // The call site fires the producer without awaiting it, so nothing in
      // the tail observes this rejection. Settle it here so the failure stays
      // a test fixture rather than a process-level unhandled rejection.
      rejected.catch(() => {});
      return rejected;
    }
    if (producerBehavior === "hang") {
      return new Promise<void>(() => {});
    }
    return Promise.resolve();
  },
}));

const { runDeferredTurnTail } = await import("./conversation-turn-finalize.js");

const rlog = pino({ level: "silent" });

async function runTail(overrides: {
  turnCompleted: boolean;
  lastAssistantMessageId?: string | undefined;
  deferredFinalizeEffects?: ReadonlyArray<() => Promise<void>>;
  userMessageId?: string | undefined;
  replyDeliveredInAppOnly?: boolean;
}): Promise<void> {
  await runDeferredTurnTail({
    conversationId: CONVERSATION_ID,
    state: {
      deferredFinalizeEffects: overrides.deferredFinalizeEffects ?? [],
      lastAssistantMessageId:
        "lastAssistantMessageId" in overrides
          ? overrides.lastAssistantMessageId
          : ASSISTANT_MESSAGE_ID,
    },
    rlog,
    criticalSectionMs: 0,
    turnCompleted: overrides.turnCompleted,
    userMessageId:
      "userMessageId" in overrides ? overrides.userMessageId : USER_MESSAGE_ID,
    ...(overrides.replyDeliveredInAppOnly
      ? { replyDeliveredInAppOnly: true }
      : {}),
  });
}

beforeEach(() => {
  emitCalls.length = 0;
  backgroundCalls.length = 0;
  trace.length = 0;
  producerBehavior = "resolve";
});

describe("runDeferredTurnTail assistant-reply notification", () => {
  test("emits once for a completed turn", async () => {
    await runTail({ turnCompleted: true });

    expect(emitCalls).toEqual([
      {
        conversationId: CONVERSATION_ID,
        assistantMessageId: ASSISTANT_MESSAGE_ID,
        userMessageId: USER_MESSAGE_ID,
      },
    ]);
  });

  test("forwards the app-only delivery marker to the producer", async () => {
    await runTail({ turnCompleted: true, replyDeliveredInAppOnly: true });

    expect(emitCalls).toEqual([
      {
        conversationId: CONVERSATION_ID,
        assistantMessageId: ASSISTANT_MESSAGE_ID,
        userMessageId: USER_MESSAGE_ID,
        replyDeliveredInAppOnly: true,
      },
    ]);
  });

  test("omits the app-only delivery marker for an ordinary turn", async () => {
    await runTail({ turnCompleted: true });

    expect(emitCalls[0]).not.toHaveProperty("replyDeliveredInAppOnly");
  });

  test("stays silent for a handed-off or cancelled turn", async () => {
    await runTail({ turnCompleted: false });

    expect(emitCalls).toEqual([]);
    expect(backgroundCalls).toMatchObject([
      { recoverOnly: true, assistantMessageId: undefined },
    ]);
  });

  test("stays silent when the turn produced no assistant row", async () => {
    await runTail({ turnCompleted: true, lastAssistantMessageId: undefined });

    expect(emitCalls).toEqual([]);
  });

  test("emits after the deferred finalize effects have run", async () => {
    await runTail({
      turnCompleted: true,
      deferredFinalizeEffects: [
        async () => {
          trace.push("effect-1");
        },
        async () => {
          trace.push("effect-2");
        },
      ],
    });

    expect(trace).toEqual(["effect-1", "effect-2", "emit"]);
  });

  test("completes without awaiting the producer, even when it never settles", async () => {
    producerBehavior = "hang";

    await runTail({ turnCompleted: true });

    expect(emitCalls).toHaveLength(1);
  });

  test("survives a failing producer", async () => {
    producerBehavior = "reject";

    await runTail({ turnCompleted: true });

    expect(emitCalls).toHaveLength(1);
  });
});

let nextConversationSeq = 0;
function conversationId(): string {
  nextConversationSeq += 1;
  return `turn-tail-conv-${nextConversationSeq}`;
}

describe("turn-tail-chain", () => {
  test("tails scheduled for one conversation run strictly in order", async () => {
    const id = conversationId();
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstHangs = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    // The first instance schedules its tail and is then disposed, so the
    // second tail is scheduled with no reference to the first.
    chainTurnTail(id, async () => {
      order.push("first:start");
      await firstHangs;
      order.push("first:end");
    });
    chainTurnTail(id, async () => {
      order.push("second:start");
      order.push("second:end");
    });

    // The second tail is parked behind the first rather than overlapping it.
    await Promise.resolve();
    expect(order).toEqual(["first:start"]);

    releaseFirst?.();
    await settleTurnTail(id);
    expect(order).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
    ]);
  });

  test("a rejected tail neither escapes nor poisons the tails behind it", async () => {
    const id = conversationId();
    const order: string[] = [];

    chainTurnTail(id, async () => {
      order.push("first");
      throw new Error("tail exploded");
    });
    chainTurnTail(id, async () => {
      order.push("second");
    });

    // The chain settles rather than rejecting, so the throw can neither surface
    // as an unhandled rejection nor skip the queued tail.
    await settleTurnTail(id);
    expect(order).toEqual(["first", "second"]);
  });

  test("separate conversations run their tails concurrently", async () => {
    const first = conversationId();
    const second = conversationId();
    const order: string[] = [];
    let releaseFirst: (() => void) | undefined;
    const firstHangs = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    chainTurnTail(first, async () => {
      order.push("first:start");
      await firstHangs;
      order.push("first:end");
    });
    chainTurnTail(second, async () => {
      order.push("second");
    });

    await settleTurnTail(second);
    expect(order).toEqual(["first:start", "second"]);

    releaseFirst?.();
    await settleTurnTail(first);
    expect(order).toEqual(["first:start", "second", "first:end"]);
  });

  test("the chain entry is released once the last tail settles", async () => {
    const id = conversationId();
    const sizeBefore = __turnTailChainSizeForTests();

    let releaseTail: (() => void) | undefined;
    const tailHangs = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    chainTurnTail(id, () => tailHangs);
    chainTurnTail(id, async () => {});

    // Both tails share the one entry the conversation is allowed.
    expect(__turnTailChainSizeForTests()).toBe(sizeBefore + 1);

    releaseTail?.();
    await settleTurnTail(id);
    // The cleanup link runs a microtask after the tail body, so let it land.
    await Promise.resolve();
    expect(__turnTailChainSizeForTests()).toBe(sizeBefore);

    // A later turn on the same conversation still chains normally.
    const order: string[] = [];
    chainTurnTail(id, async () => {
      order.push("later");
    });
    await settleTurnTail(id);
    expect(order).toEqual(["later"]);
  });
});
