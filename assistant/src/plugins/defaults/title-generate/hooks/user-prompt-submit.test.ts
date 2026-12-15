import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";

import {
  PluginLogger,
  UserPromptSubmitContext,
} from "../../../../hooks/types.js";
import { ensureConversationExists } from "../../../../persistence/conversation-crud.js";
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
import userPromptSubmit from "./user-prompt-submit.js";

const queueGenerateConversationTitleMock = spyOn(
  titleService,
  "queueGenerateConversationTitle",
);
afterAll(() => queueGenerateConversationTitleMock.mockRestore());
beforeAll(async () => {
  await initializeDb();
  ensureConversationExists("conv-1", "telegram");
});

const noopLogger: PluginLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

function makeCtx(
  overrides: Partial<UserPromptSubmitContext> = {},
): UserPromptSubmitContext {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "first message" }] },
  ];
  return {
    conversationId: "conv-1",
    userMessageId: "msg-1",
    requestId: "req-1",
    modelProfileKey: "balanced",
    isNonInteractive: false,
    prompt: "first message",
    originalMessages: messages,
    latestMessages: messages,
    logger: noopLogger,
    broadcast: () => {},
    ...overrides,
  };
}

/** Flush pending `setTimeout(0)` callbacks so the fire-and-forget trigger runs. */
function flushMacrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("title-generate user-prompt-submit hook", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    queueGenerateConversationTitleMock.mockClear();
  });

  test("queues a title-generation job from the submitted prompt", async () => {
    // GIVEN a fresh user prompt submission
    const ctx = makeCtx({ conversationId: "conv-1", prompt: "first message" });

    // WHEN the default hook runs and its deferred work flushes
    await userPromptSubmit(ctx);
    await flushMacrotasks();

    // THEN the title service is invoked with just the conversation id and the
    // submitted prompt — provider resolution and emit are owned by the service.
    expect(queueGenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    const call = queueGenerateConversationTitleMock.mock.calls[0]?.[0];
    expect(call?.conversationId).toBe("conv-1");
    expect(call?.userMessage).toBe("first message");
    expect(call).not.toHaveProperty("provider");
    expect(call).not.toHaveProperty("onTitleUpdated");
  });

  test("skips title generation for hidden machine-signal prompts", async () => {
    // A hidden send (e.g. the channel-setup wizard-close marker) is not user
    // speech — minting a title from it would surface invisible scaffolding
    // text in the sidebar.
    const ctx = makeCtx({
      prompt:
        "[User action on channel_setup surface: closed the slack setup wizard]",
      isHiddenPrompt: true,
    });

    await userPromptSubmit(ctx);
    await flushMacrotasks();

    expect(queueGenerateConversationTitleMock).toHaveBeenCalledTimes(0);
  });

  test("does not block: returns before the title job is scheduled", async () => {
    // GIVEN a fresh user prompt submission
    const ctx = makeCtx();

    // WHEN the hook resolves
    await userPromptSubmit(ctx);

    // THEN the title job has not run yet (it is deferred to a later macrotask),
    // AND it runs once the macrotask queue is flushed.
    expect(queueGenerateConversationTitleMock).toHaveBeenCalledTimes(0);
    await flushMacrotasks();
    expect(queueGenerateConversationTitleMock).toHaveBeenCalledTimes(1);
  });

  test("fires through runHook once the default plugin is registered", async () => {
    // GIVEN the default title-generate plugin registered in the registry
    registerPlugin(defaultTitleGeneratePlugin);

    // WHEN a prompt is submitted through the hook chain
    await runHook(
      HOOKS.USER_PROMPT_SUBMIT,
      makeCtx({ prompt: "draft a plan" }),
    );
    await flushMacrotasks();

    // THEN the title service is triggered with the submitted prompt text
    expect(queueGenerateConversationTitleMock).toHaveBeenCalledTimes(1);
    expect(
      queueGenerateConversationTitleMock.mock.calls[0]?.[0]?.userMessage,
    ).toBe("draft a plan");
  });
});
