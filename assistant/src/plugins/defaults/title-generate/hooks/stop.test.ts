import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import { setConfig } from "../../../../__tests__/helpers/set-config.js";
import { PluginLogger, StopContext } from "../../../../hooks/types.js";
import {
  ensureConversationExists,
  updateConversationTitle,
} from "../../../../persistence/conversation-crud.js";
import * as titleService from "../../../../persistence/conversation-title-service.js";
import { initializeDb } from "../../../../persistence/db-init.js";
import { HOOKS } from "../../../../plugin-api/constants.js";
import type { Message } from "../../../../providers/types.js";
import { runHook } from "../../../pipeline.js";
import {
  registerPlugin,
  resetPluginRegistryForTests,
} from "../../../registry.js";
import { defaultTitleGeneratePlugin } from "../../index.js";
import stop from "./stop.js";

const queueRegenerateConversationTitleMock = spyOn(
  titleService,
  "queueRegenerateConversationTitle",
);

afterAll(() => queueRegenerateConversationTitleMock.mockRestore());
beforeAll(async () => {
  await initializeDb();
  ensureConversationExists("conv-1", "telegram");
});

/** Seed the conversation row the stop hook reads, via the real setter. */
function seedConversation(title: string, isAutoTitle: number): void {
  updateConversationTitle("conv-1", title, isAutoTitle);
}

// The `stop` hook reads `conversations.skipAutoRetitling`; seed it for real so
// the opt-out is controllable per test.
/** Seed the retitling opt-out into the workspace config. */
function setSkipAutoRetitling(skipAutoRetitling: boolean): void {
  setConfig("conversations", { skipAutoRetitling });
}

const noopLogger: PluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

/** Flush pending `setTimeout(0)` callbacks so the fire-and-forget trigger runs. */
function flushMacrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function userTurn(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistantTurn(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

/** A user-role message carrying only tool results, not a fresh prompt. */
function toolResultTurn(): Message {
  return {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }],
  };
}

/** History with `count` genuine user turns interleaved with assistant replies. */
function historyWithUserTurns(count: number): Message[] {
  const messages: Message[] = [];
  for (let i = 1; i <= count; i++) {
    messages.push(userTurn(`message ${i}`));
    messages.push(assistantTurn(`reply ${i}`));
  }
  return messages;
}

function makeStopCtx(overrides: Partial<StopContext> = {}): StopContext {
  return {
    conversationId: "conv-1",
    messages: historyWithUserTurns(3),
    exitReason: "no_tool_calls",
    logger: noopLogger,
    broadcast: () => {},
    ...overrides,
  };
}

describe("title-generate stop hook", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    queueRegenerateConversationTitleMock.mockClear();
    seedConversation("Existing Title", 1);
    setSkipAutoRetitling(false);
  });

  test("regenerates the title on the third user turn", async () => {
    // GIVEN a turn ending with three genuine user prompts in history
    const ctx = makeStopCtx({ messages: historyWithUserTurns(3) });

    // WHEN the stop hook runs and its deferred work flushes
    await stop(ctx);
    await flushMacrotasks();

    // THEN the second-pass regeneration is triggered with just the
    // conversation id — provider resolution and emit are owned by the service.
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    const call = queueRegenerateConversationTitleMock.mock.calls[0]?.[0];
    expect(call?.conversationId).toBe("conv-1");
    expect(call).not.toHaveProperty("provider");
    expect(call).not.toHaveProperty("signal");
    expect(call).not.toHaveProperty("onlyIfReplaceable");
  });

  test("retries a replaceable fallback title after a successful turn", async () => {
    seedConversation("Untitled Conversation", 2);
    const ctx = makeStopCtx({ messages: historyWithUserTurns(1) });

    await stop(ctx);
    await flushMacrotasks();

    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledWith({
      conversationId: "conv-1",
      onlyIfReplaceable: true,
    });
  });

  test("preserves the third-turn retitle when the title is still replaceable", async () => {
    seedConversation("Untitled Conversation", 2);
    const ctx = makeStopCtx({ messages: historyWithUserTurns(3) });

    await stop(ctx);
    await flushMacrotasks();

    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    const call = queueRegenerateConversationTitleMock.mock.calls[0]?.[0];
    expect(call?.conversationId).toBe("conv-1");
    expect(call).not.toHaveProperty("onlyIfReplaceable");
  });

  test("fallback title retry is not blocked by the retitling opt-out", async () => {
    setSkipAutoRetitling(true);
    seedConversation("Generating title...", 1);
    const ctx = makeStopCtx({ messages: historyWithUserTurns(1) });

    await stop(ctx);
    await flushMacrotasks();

    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledWith({
      conversationId: "conv-1",
      onlyIfReplaceable: true,
    });
  });

  test("defers the regeneration so the completed turn is persisted first", async () => {
    // GIVEN a turn ending on the third user turn
    const ctx = makeStopCtx({ messages: historyWithUserTurns(3) });

    // WHEN the hook resolves
    await stop(ctx);

    // THEN the regeneration has not fired yet — it is deferred to a later
    // macrotask so the turn's assistant reply lands first, AND it fires once
    // the macrotask queue is flushed.
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(0);
    await flushMacrotasks();
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
  });

  test("does not regenerate before the third user turn", async () => {
    // GIVEN a turn ending with only two genuine user prompts
    const ctx = makeStopCtx({ messages: historyWithUserTurns(2) });

    // WHEN the stop hook runs and any deferred work flushes
    await stop(ctx);
    await flushMacrotasks();

    // THEN no regeneration fires — the conversation lacks enough context yet
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(0);
  });

  test("does not regenerate after the third user turn", async () => {
    // GIVEN a turn ending with four genuine user prompts
    const ctx = makeStopCtx({ messages: historyWithUserTurns(4) });

    // WHEN the stop hook runs and any deferred work flushes
    await stop(ctx);
    await flushMacrotasks();

    // THEN no regeneration fires — the single second pass already passed
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(0);
  });

  test("ignores tool-result user messages when counting turns", async () => {
    // GIVEN three genuine user prompts plus a tool-result user message
    const messages: Message[] = [
      userTurn("message 1"),
      assistantTurn("reply 1"),
      userTurn("message 2"),
      assistantTurn("calling a tool"),
      toolResultTurn(),
      assistantTurn("reply 2"),
      userTurn("message 3"),
    ];
    const ctx = makeStopCtx({ messages });

    // WHEN the stop hook runs and its deferred work flushes
    await stop(ctx);
    await flushMacrotasks();

    // THEN the tool-result message is not counted as a turn, so the third
    // genuine prompt still triggers the regeneration
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
  });

  test("does not regenerate on a non-success terminal exit", async () => {
    // GIVEN a third-user-turn stop that ended on a provider error rather than
    // a finalized no-tool reply
    const ctx = makeStopCtx({
      messages: historyWithUserTurns(3),
      exitReason: "error",
      error: new Error("provider rejected"),
    });

    // WHEN the stop hook runs and any deferred work flushes
    await stop(ctx);
    await flushMacrotasks();

    // THEN no regeneration fires — there is no new topic to re-title from
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(0);
  });

  test("respects the skipAutoRetitling opt-out", async () => {
    // GIVEN the user opted out of second-pass retitling
    setSkipAutoRetitling(true);
    const ctx = makeStopCtx({ messages: historyWithUserTurns(3) });

    // WHEN the stop hook runs on the third user turn and any work flushes
    await stop(ctx);
    await flushMacrotasks();

    // THEN no regeneration fires
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(0);
  });

  test("fires through runHook once the default plugin is registered", async () => {
    // GIVEN the default title-generate plugin registered in the registry
    registerPlugin(defaultTitleGeneratePlugin);

    // WHEN a third-user-turn stop is dispatched through the hook chain
    await runHook(
      HOOKS.STOP,
      makeStopCtx({ messages: historyWithUserTurns(3) }),
    );
    await flushMacrotasks();

    // THEN the second-pass regeneration is triggered
    expect(queueRegenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    expect(
      queueRegenerateConversationTitleMock.mock.calls[0]?.[0]?.conversationId,
    ).toBe("conv-1");
  });
});
