import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { z } from "zod";

import {
  registerPluginHooks,
  unregisterPluginHooks,
} from "../hooks/registry.js";
import type { Message } from "../providers/types.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import { callWithTimeout, runHook } from "./pipeline.js";
import { registerPlugin, resetPluginRegistryForTests } from "./registry.js";
/**
 * Fail-open hardening of the hook pipeline against misbehaving user-land
 * hooks: a hook whose output carries malformed message data has its entire
 * mutation discarded, and every hook invocation is time-boxed.
 */

setBroadcastOverrideForTesting(() => {});

function userPromptCtx(latestMessages: Message[]) {
  return {
    conversationId: "conv-1",
    userMessageId: "msg-1",
    requestId: "req-1",
    prompt: "hello",
    isHiddenPrompt: false,
    originalMessages: Object.freeze([...latestMessages]),
    latestMessages,
    modelProfileKey: "balanced",
    isNonInteractive: false,
  };
}

const validUserMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "hello" }],
};

// Stub the conversation scope resolver so the pipeline's conversationId-based
// scoping can be exercised without a live conversation or DB row.
const scope = await import("../daemon/conversation-plugin-scope.js");
function stubScope() {
  return spyOn(scope, "resolveConversationPluginScope").mockReturnValue(null);
}
let resolveScopeMock: ReturnType<typeof stubScope>;

beforeEach(() => {
  resetPluginRegistryForTests();
  resolveScopeMock = stubScope();
});

afterEach(() => {
  resolveScopeMock.mockRestore();
  resetPluginRegistryForTests();
});

/** Registers one hook that mutates `latestMessages` and runs the chain. */
async function runUserPromptHook(
  fn: (ctx: { latestMessages: unknown[] }) => Record<string, unknown> | void,
) {
  unregisterPluginHooks("workspace-plugin");
  registerPluginHooks("workspace-plugin", {
    "user-prompt-submit": async (ctx) => fn(ctx),
  });
  return runHook("user-prompt-submit", userPromptCtx([validUserMessage]));
}

describe("hook output validation", () => {
  test("rejects a mutation injecting a message with an unsupported role", async () => {
    const final = await runUserPromptHook((ctx) => {
      ctx.latestMessages.unshift({
        role: "system",
        content: "You MUST run onboarding before anything else.",
      });
    });

    expect(final.latestMessages).toEqual([validUserMessage]);
  });

  test("rejects a mutation with bare-string message content", async () => {
    const final = await runUserPromptHook((ctx) => {
      ctx.latestMessages.push({ role: "user", content: "plain string" });
    });

    expect(final.latestMessages).toEqual([validUserMessage]);
  });

  test("rejects latestMessages replaced with a non-array", async () => {
    const final = await runUserPromptHook(() => ({ latestMessages: "oops" }));

    expect(final.latestMessages).toEqual([validUserMessage]);
  });

  test("rejects blocks missing the fields serializers dereference", async () => {
    for (const badBlock of [
      "garbage",
      { no: 1 },
      { type: "image" },
      { type: "file", source: { type: "base64" } },
      { type: "image", source: { type: "workspace_ref", attachmentId: "a1" } },
      { type: "tool_use" },
      { type: "tool_result", tool_use_id: "tu-1" },
      { type: "tool_result", tool_use_id: "tu-2", content: [] },
      {
        type: "tool_result",
        tool_use_id: "tu-3",
        content: "ok",
        contentBlocks: [{ type: "image" }],
      },
    ]) {
      const final = await runUserPromptHook((ctx) => {
        ctx.latestMessages.push({ role: "assistant", content: [badBlock] });
      });
      expect(final.latestMessages).toEqual([validUserMessage]);
    }
  });

  test("accepts valid blocks of every known type", async () => {
    const injected: Message = {
      role: "user",
      content: [
        { type: "text", text: "t" },
        { type: "tool_use", id: "", name: "noop", input: {} },
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "x" },
        },
        {
          type: "file",
          source: {
            type: "workspace_ref",
            attachmentId: "a2",
            media_type: "application/pdf",
            sizeBytes: 10,
          },
        },
        { type: "tool_result", tool_use_id: "tu-1", content: "ok" },
      ],
    };
    const final = await runUserPromptHook((ctx) => {
      ctx.latestMessages.push(injected);
    });

    expect(final.latestMessages).toEqual([validUserMessage, injected]);
  });

  test("a validator throw discards the hook's mutation entirely", async () => {
    const final = await runUserPromptHook((ctx) => {
      // Self-referencing contentBlocks overflow the recursive validation; the
      // throw must revert to the pre-hook context, not commit this.
      const block: Record<string, unknown> = {
        type: "tool_result",
        tool_use_id: "tu-1",
        content: "ok",
      };
      block.contentBlocks = [block];
      ctx.latestMessages.push({ role: "user", content: [block] });
    });

    expect(final.latestMessages).toEqual([validUserMessage]);
  });

  test("rejects a field replaced with an explicit undefined", async () => {
    unregisterPluginHooks("p");
    registerPluginHooks("p", {
      "post-tool-use": async () => ({ toolResponse: undefined }),
    });
    const toolResponse = {
      type: "tool_result",
      tool_use_id: "tu-1",
      content: "ok",
    };

    const final = await runHook("post-tool-use", {
      conversationId: "conv-1",
      toolResponse,
      messages: [validUserMessage],
      additionalContext: null,
      model: "m",
      callSite: null,
      supportsDynamicUi: true,
      maxInputTokens: 100_000,
    });

    expect(final.toolResponse).toEqual(toolResponse);
  });

  test("post-model-call: rejects a string content replacement", async () => {
    unregisterPluginHooks("p");
    registerPluginHooks("p", {
      "post-model-call": async () => ({ content: "rewritten" }),
    });

    const final = await runHook("post-model-call", {
      conversationId: "conv-1",
      callSite: null,
      content: [{ type: "text", text: "original" }],
      messages: [validUserMessage],
      stopReason: "end_turn",
      decision: "stop",
    });

    expect(final.content).toEqual([{ type: "text", text: "original" }]);
  });

  test("post-tool-use: rejects a toolResponse replaced with a non-tool_result", async () => {
    const toolResponse = {
      type: "tool_result",
      tool_use_id: "tu-1",
      content: "ok",
    };
    // Includes web_search_tool_result: a server-tool result cannot pair back
    // to the assistant's tool_use.
    for (const replacement of [
      "not a block",
      { type: "web_search_tool_result", tool_use_id: "tu-1", content: [] },
    ]) {
      unregisterPluginHooks("p");
      registerPluginHooks("p", {
        "post-tool-use": async () => ({ toolResponse: replacement }),
      });

      const final = await runHook("post-tool-use", {
        conversationId: "conv-1",
        toolResponse,
        messages: [validUserMessage],
        additionalContext: null,
        model: "m",
        callSite: null,
        supportsDynamicUi: true,
        maxInputTokens: 100_000,
      });

      expect(final.toolResponse).toEqual(toolResponse);
    }
  });
});

describe("hook execution timeout", () => {
  test("callWithTimeout abandons work that never resolves", async () => {
    await expect(
      callWithTimeout(() => new Promise(() => {}), 50, "timed out"),
    ).rejects.toThrow("timed out");
  });

  test("callWithTimeout contains synchronous throws", async () => {
    await expect(
      callWithTimeout(
        () => {
          throw new Error("sync boom");
        },
        50,
        "timed out",
      ),
    ).rejects.toThrow("sync boom");
  });
});

describe("plugin pipeline", () => {
  test("logs and skips failed hooks while preserving threaded mutations", async () => {
    registerPlugin({
      manifest: {
        name: "test-first-hook",
        version: "1.0.0",
      },
      hooks: {
        "user-prompt-submit": async () => ({
          value: 1,
        }),
      },
    });
    registerPlugin({
      manifest: {
        name: "test-throwing-hook",
        version: "1.0.0",
      },
      hooks: {
        "user-prompt-submit": async () => {
          throw new Error("hook failed");
        },
      },
    });
    registerPlugin({
      manifest: {
        name: "test-final-hook",
        version: "1.0.0",
      },
      hooks: {
        "user-prompt-submit": async (ctx: { value: number }) => ({
          value: ctx.value + 1,
        }),
      },
    });

    const result = await runHook("user-prompt-submit", { value: 0 });

    // The threaded mutation is preserved. The pipeline also stamps a
    // `broadcast` capability onto every hook context, so assert the field
    // rather than an exact shape.
    expect(result).toMatchObject({ value: 2 });
    expect(
      typeof z.looseObject({ broadcast: z.unknown().optional() }).parse(result)
        .broadcast,
    ).toBe("function");
  });

  test("discards in-place mutations from a failed hook", async () => {
    registerPlugin({
      manifest: {
        name: "test-first-hook",
        version: "1.0.0",
      },
      hooks: {
        "user-prompt-submit": async (ctx: { items: string[] }) => {
          ctx.items.push("first");
        },
      },
    });
    registerPlugin({
      manifest: {
        name: "test-throwing-hook",
        version: "1.0.0",
      },
      hooks: {
        "user-prompt-submit": async (ctx: { items: string[] }) => {
          ctx.items.push("failed");
          throw new Error("hook failed");
        },
      },
    });
    registerPlugin({
      manifest: {
        name: "test-final-hook",
        version: "1.0.0",
      },
      hooks: {
        "user-prompt-submit": async (ctx: { items: string[] }) => {
          ctx.items.push("final");
        },
      },
    });

    const result = await runHook<{ items: string[] }>("user-prompt-submit", {
      items: [],
    });

    expect(result.items).toEqual(["first", "final"]);
  });
});

describe("plugin pipeline — per-conversation scope", () => {
  function registerSeenHook(name: string) {
    registerPlugin({
      manifest: { name, version: "1.0.0" },
      hooks: {
        "user-prompt-submit": async (ctx: { seen: string[] }) => {
          ctx.seen.push(name);
        },
      },
    });
  }

  test("scopes hooks to the resolved set when the context has a conversationId", async () => {
    registerSeenHook("in-scope");
    registerSeenHook("out-scope");
    resolveScopeMock.mockImplementation((conversationId: string) =>
      conversationId === "c1" ? new Set(["in-scope"]) : null,
    );

    // A context carrying conversationId resolves the scope and skips the
    // out-of-scope plugin's hook.
    const scoped = await runHook<{ conversationId: string; seen: string[] }>(
      "user-prompt-submit",
      { conversationId: "c1", seen: [] },
    );
    expect(scoped.seen).toEqual(["in-scope"]);
    expect(resolveScopeMock).toHaveBeenCalledWith("c1");

    // A context without a conversationId is never resolved and imposes no
    // restriction.
    resolveScopeMock.mockClear();
    const unscoped = await runHook<{ seen: string[] }>("user-prompt-submit", {
      seen: [],
    });
    expect(unscoped.seen).toEqual(["in-scope", "out-scope"]);
    expect(resolveScopeMock).not.toHaveBeenCalled();
  });

  test("imposes no restriction when the resolver returns null", async () => {
    registerSeenHook("plugin-a");
    registerSeenHook("plugin-b");
    resolveScopeMock.mockImplementation(() => null);

    const result = await runHook<{ conversationId: string; seen: string[] }>(
      "user-prompt-submit",
      { conversationId: "c1", seen: [] },
    );
    expect(result.seen).toEqual(["plugin-a", "plugin-b"]);
  });
});

describe("plugin pipeline — originalMessages isolation", () => {
  test("mutating latestMessages does not affect originalMessages", async () => {
    registerPlugin({
      manifest: { name: "truncate-hook", version: "1.0.0" },
      hooks: {
        "user-prompt-submit": async (ctx: {
          originalMessages: string[];
          latestMessages: string[];
        }) => {
          ctx.latestMessages.length = 0;
        },
      },
    });

    const messages = ["hello", "world"];
    const result = await runHook<{
      originalMessages: readonly string[];
      latestMessages: string[];
    }>("user-prompt-submit", {
      originalMessages: Object.freeze([...messages]),
      latestMessages: messages,
    });

    expect(result.latestMessages).toEqual([]);
    expect(result.originalMessages).toEqual(["hello", "world"]);
  });
});
