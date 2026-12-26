import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, test } from "bun:test";

import pino from "pino";

import { captureLogs } from "../__tests__/helpers/capture-logs.js";
import {
  appendHistoryRow,
  seedHistory,
} from "../__tests__/helpers/conversation-history.js";
import { useGuardianDeliveryRequests } from "../__tests__/helpers/guardian-delivery-requests.js";
import {
  blockSignalInserts,
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import {
  getToolResultFilePath,
  THRESHOLD_CHARS,
  TRUNCATION_MARKER,
} from "../context/post-turn-tool-result-truncation.js";
import { projectAssistantMessage } from "../persistence/conversation-attention-store.js";
import {
  deleteConversation,
  getConversation,
} from "../persistence/conversation-crud.js";
import { getResolvedConversationDirPath } from "../persistence/conversation-directories.js";
import { initializeDb } from "../persistence/db-init.js";
import type { Message } from "../providers/types.js";
import {
  runDeferredTurnTail,
  settleTurnContent,
} from "./conversation-turn-finalize.js";

// The finalize module's import graph reaches the memory indexer; keep it inert
// so no embedding backend is touched.
setConfig("memory", { enabled: false, v2: { enabled: false } });

const CONVERSATION_ID = "conv-tail-1";
const ASSISTANT_MESSAGE_ID = "msg-assistant-1";
const USER_MESSAGE_ID = "msg-user-1";

await initializeDb();
useMemorySecureKeys();
const startedAt = Date.now() - 1000;
let lookupGate: Promise<void> | undefined;
let lookupStarted = false;
useGuardianDeliveryRequests(async () => {
  lookupStarted = true;
  await lookupGate;
  return [
    {
      channelType: "cadet",
      contactId: "guardian-contact",
      address: "local",
      status: "active",
      principalId: "guardian-1",
    },
  ];
});

function seedReply(metadata?: Record<string, unknown>) {
  seedHistory(CONVERSATION_ID, [
    {
      id: USER_MESSAGE_ID,
      role: "user",
      content: [{ type: "text", text: "What happened?" }],
      createdAt: startedAt + 100,
      metadata: JSON.stringify(metadata),
    },
    {
      id: ASSISTANT_MESSAGE_ID,
      role: "assistant",
      content: [{ type: "text", text: "The report is ready." }],
      createdAt: startedAt + 200,
    },
  ]);
}

function projectReply() {
  projectAssistantMessage({
    conversationId: CONVERSATION_ID,
    messageId: ASSISTANT_MESSAGE_ID,
    messageAt: startedAt + 200,
  });
}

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

describe("runDeferredTurnTail notifications", () => {
  let failed = false;
  captureLogs((level, args, name) => {
    if (
      name === "emit-signal" &&
      level === "error" &&
      args.includes("Signal pipeline failed")
    ) {
      failed = true;
    }
  });
  beforeEach(() => {
    clearSignals();
    lookupStarted = false;
    lookupGate = undefined;
    failed = false;
  });
  async function expectSilence() {
    // Both producers finish their eligibility checks in microtasks once
    // the in-memory guardian request returns.
    await waitFor(() => lookupStarted);
    await setImmediate();
    expect(recordedSignals()).toEqual([]);
  }

  async function expectReply() {
    await waitFor(() => recordedSignals().length > 0);
    expect(recordedSignals()).toHaveLength(1);
    expect(recordedSignals()).toMatchObject([
      {
        sourceEventName: "chat.assistant_reply",
        sourceContextId: CONVERSATION_ID,
        dedupeKey: `chat.assistant_reply:${CONVERSATION_ID}:${ASSISTANT_MESSAGE_ID}`,
        contextPayload: { requestedMessage: "The report is ready." },
      },
    ]);
  }

  test("emits once after deferred effects project the unseen reply", async () => {
    seedReply();
    const order: string[] = [];
    await runTail({
      turnCompleted: true,
      deferredFinalizeEffects: [
        async () => {
          order.push("first");
        },
        async () => {
          order.push("second");
          projectReply();
        },
      ],
    });
    expect(order).toEqual(["first", "second"]);
    await expectReply();
  });

  test("emits for an app-only retry of a Telegram turn", async () => {
    seedReply({ userMessageChannel: "telegram" });
    projectReply();
    await runTail({ turnCompleted: true, replyDeliveredInAppOnly: true });
    await expectReply();
  });

  test("an ordinary Telegram turn stays silent", async () => {
    seedReply({ userMessageChannel: "telegram" });
    projectReply();
    await runTail({ turnCompleted: true });
    await expectSilence();
  });
  for (const [name, overrides] of [
    ["a cancelled turn", { turnCompleted: false }],
    [
      "a turn without an assistant row",
      { turnCompleted: true, lastAssistantMessageId: undefined },
    ],
  ] as const) {
    test("skips a reply for " + name, async () => {
      seedReply();
      projectReply();
      await runTail(overrides);
      await expectSilence();
    });
  }
  function seedBackgroundResult() {
    seedReply({
      backgroundEventSource: "background-tool",
      backgroundToolCompletion: {
        id: "report",
        toolName: "bash",
        conversationId: CONVERSATION_ID,
        command: "report",
        startedAt,
        completedAt: startedAt + 100,
        status: "completed",
        exitCode: 0,
        output: "ready",
      },
    });
    projectReply();
  }

  test("a cancelled continuation does not announce its own background result", async () => {
    seedBackgroundResult();
    await runTail({ turnCompleted: false });
    await expectSilence();
  });

  test("a cancelled continuation recovers the earlier background result", async () => {
    seedBackgroundResult();
    appendHistoryRow(CONVERSATION_ID, 2, {
      id: "wake",
      role: "user",
      content: [{ type: "text", text: "Internal wake" }],
      metadata: JSON.stringify({ backgroundEventSource: "agent-wake" }),
      createdAt: startedAt + 300,
    });
    await runTail({ turnCompleted: false, userMessageId: "wake" });
    await waitFor(() => recordedSignals().length > 0);
    expect(recordedSignals()).toHaveLength(1);
    expect(recordedSignals()).toMatchObject([
      {
        sourceEventName: "activity.complete",
        dedupeKey: "activity.complete:" + CONVERSATION_ID + ":tool:report",
        contextPayload: { requestedMessage: "The report is ready." },
      },
    ]);
  });

  test("finishes while the guardian lookup is still pending", async () => {
    seedReply();
    projectReply();
    let release = () => {};
    lookupGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await runTail({ turnCompleted: true });
      await waitFor(() => lookupStarted);
      expect(recordedSignals()).toEqual([]);
    } finally {
      release();
    }
    await expectReply();
  });

  test("a failed signal insert leaves the finalized reply eligible for retry", async () => {
    seedReply();
    projectReply();
    const unblock = blockSignalInserts();
    try {
      await runTail({ turnCompleted: true });
      await waitFor(() => failed);
      expect(recordedSignals()).toEqual([]);
    } finally {
      unblock();
    }
    await runTail({ turnCompleted: true });
    await expectReply();
  });
});

describe("settleTurnContent", () => {
  const output = "x".repeat(THRESHOLD_CHARS + 1);
  function prepare() {
    const conversationId = crypto.randomUUID();
    seedHistory(conversationId, [
      {
        id: "earlier-" + conversationId,
        role: "assistant",
        content: [{ type: "text", text: "Delivered reply" }],
      },
      {
        id: "last-" + conversationId,
        role: "assistant",
        content: [{ type: "text", text: "Final row" }],
      },
    ]);
    const dir = getResolvedConversationDirPath(
      conversationId,
      getConversation(conversationId)!.createdAt,
    );
    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "report", content: output },
        ],
      },
    ];
    const ctx = { conversationId, messages };
    const lastAssistantMessageId = "last-" + conversationId;
    async function settle(queued: string[] = []) {
      await settleTurnContent({
        ctx,
        state: {
          lastAssistantMessageId,
          assistantMessageIdsToSync: new Set(queued),
          inflightWriters: new Map(),
        },
        rlog,
      });
    }
    function mirroredRows() {
      return readFileSync(join(dir, "messages.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    }
    return { ctx, dir, settle, mirroredRows, lastAssistantMessageId };
  }

  test("a conversation deleted before settlement stays deleted and its history stays intact", async () => {
    const { ctx, dir, settle } = prepare();
    deleteConversation(ctx.conversationId);
    await settle();
    expect(existsSync(dir)).toBe(false);
    expect(ctx.messages[0].content[0]).toMatchObject({ content: output });
  });

  test("spools a large tool result and mirrors the final reply", async () => {
    const { ctx, dir, settle, mirroredRows } = prepare();
    await settle();
    expect(readFileSync(getToolResultFilePath(dir, "report"), "utf8")).toBe(
      output,
    );
    expect(ctx.messages[0].content[0]).toMatchObject({
      content: expect.stringContaining(TRUNCATION_MARKER),
    });
    expect(mirroredRows()).toEqual([
      expect.objectContaining({ content: "Final row" }),
    ]);
  });

  test("mirrors a queued attachment target only once when it is also the final row", async () => {
    const { settle, lastAssistantMessageId, mirroredRows } = prepare();
    await settle([lastAssistantMessageId]);
    expect(mirroredRows()).toEqual([
      expect.objectContaining({ content: "Final row" }),
    ]);
  });

  test("mirrors an earlier attachment target before the final row", async () => {
    const { ctx, settle, mirroredRows } = prepare();
    await settle(["earlier-" + ctx.conversationId]);
    expect(mirroredRows()).toMatchObject([
      { content: "Delivered reply" },
      { content: "Final row" },
    ]);
  });
});
