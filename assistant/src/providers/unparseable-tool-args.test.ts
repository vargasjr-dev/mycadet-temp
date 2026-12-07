import { describe, expect, test } from "bun:test";
import { beforeEach } from "bun:test";

import { createMockProvider } from "../__tests__/helpers/mock-provider.js";
import { AgentEvent, AgentLoop } from "../agent/loop.js";
import { MESSAGE_CATALOGS, MESSAGE_KEYS } from "../i18n/index.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import type { ContentBlock, Message, ProviderResponse } from "./types.js";
import {
  boundUnparseableToolArgs,
  boundUnparseableToolArgsRaw,
  isUnparseableToolArgs,
  unparseableToolArgsMessage,
  wrapUnparseableToolArgs,
} from "./unparseable-tool-args.js";

describe("unparseable tool args marker", () => {
  test("wrap/detect roundtrip", () => {
    const wrapped = wrapUnparseableToolArgs(
      '{"surface_type": "card", "data": ',
    );
    expect(isUnparseableToolArgs(wrapped)).toBe(true);
  });

  test("detects empty raw string", () => {
    expect(isUnparseableToolArgs(wrapUnparseableToolArgs(""))).toBe(true);
  });

  test("does not match input with additional keys", () => {
    expect(isUnparseableToolArgs({ _raw: "x", other: 1 })).toBe(false);
  });

  test("does not match non-string _raw", () => {
    expect(isUnparseableToolArgs({ _raw: { nested: true } })).toBe(false);
  });

  test("does not match ordinary tool input", () => {
    expect(isUnparseableToolArgs({ command: "ls" })).toBe(false);
    expect(isUnparseableToolArgs({})).toBe(false);
  });

  test("bounds long raw args while preserving the marker shape", () => {
    const raw = "a".repeat(1_000);
    const bounded = boundUnparseableToolArgs(wrapUnparseableToolArgs(raw));

    expect(isUnparseableToolArgs(bounded)).toBe(true);
    expect(bounded).toEqual({ _raw: "a".repeat(200) + "…" });
  });

  test("bounds raw diagnostic copies with the same preview contract", () => {
    expect(boundUnparseableToolArgsRaw("a".repeat(1_000))).toBe(
      "a".repeat(200) + "…",
    );
    expect(boundUnparseableToolArgsRaw("short")).toBe("short");
  });

  test("leaves short markers and ordinary input unchanged", () => {
    const marker = wrapUnparseableToolArgs("short");
    const ordinary = { command: "ls" };

    expect(boundUnparseableToolArgs(marker)).toBe(marker);
    expect(boundUnparseableToolArgs(ordinary)).toBe(ordinary);
  });

  test("message includes tool name, raw preview, and retry instruction", () => {
    const msg = unparseableToolArgsMessage("ui_show", '{"surface_type": ');
    expect(msg).toContain('"ui_show"');
    expect(msg).toContain('{"surface_type": ');
    expect(msg).toContain("NOT executed");
    expect(msg).toContain("Retry");
  });

  test("message truncates long raw args", () => {
    const raw = "a".repeat(1000);
    const msg = unparseableToolArgsMessage("bash", raw);
    expect(msg).not.toContain(raw);
    expect(msg).toContain("a".repeat(200) + "…");
  });

  test("message handles empty raw args", () => {
    const msg = unparseableToolArgsMessage("bash", "");
    expect(msg).toContain("(empty)");
  });
});

const userMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "Write the file" }],
};

function malformedToolResponse(
  id: string,
  raw: string,
  options: { name?: string; text?: string } = {},
): ProviderResponse {
  return {
    content: [
      ...(options.text ? [{ type: "text" as const, text: options.text }] : []),
      {
        type: "tool_use",
        id,
        name: options.name ?? "file_write",
        input: wrapUnparseableToolArgs(raw),
      },
    ],
    model: "mock-model",
    usage: { inputTokens: 1, outputTokens: 1 },
    stopReason: "tool_use",
  };
}

function toolBlocks(
  history: Message[],
  type: "tool_use" | "tool_result",
): ContentBlock[] {
  return history
    .flatMap((message) => message.content)
    .filter((block) => {
      return block.type === type;
    });
}

describe("AgentLoop: unparseable tool retries", () => {
  beforeEach(() => {
    resetPluginRegistryAndRegisterDefaults();
  });

  test("bounds persisted input and stops after three consecutive malformed turns", async () => {
    const raw =
      '{"path":"/workspace/file.md","content":"' + "x".repeat(2_000_000);
    const { provider, calls } = createMockProvider([
      malformedToolResponse("bad-1", raw),
      malformedToolResponse("bad-2", raw),
      malformedToolResponse("bad-3", raw, { text: "Still trying." }),
      malformedToolResponse("bad-4", raw),
    ]);
    const executionInputs: Record<string, unknown>[] = [];
    const events: AgentEvent[] = [];
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "conversation-123",
      tools: [
        {
          name: "file_write",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async (_name, input) => {
        executionInputs.push(input);
        return { content: "invalid JSON", isError: true };
      },
    });

    const result = await loop.run({
      requestId: "request-123",
      messages: [userMessage],
      onEvent: (event) => {
        events.push(event);
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(3);
    expect(executionInputs).toHaveLength(2);
    expect(executionInputs[0]).toEqual(wrapUnparseableToolArgs(raw));
    expect(toolBlocks(result.history, "tool_use")).toHaveLength(2);
    expect(toolBlocks(result.history, "tool_result")).toHaveLength(2);

    const serializedHistory = JSON.stringify(result.history);
    expect(serializedHistory.length).toBeLessThan(5_000);
    expect(serializedHistory).not.toContain("x".repeat(1_000));
    expect(result.history.at(-1)?.content).toEqual([
      { type: "text", text: "Still trying." },
      {
        type: "text",
        text: `\n\n${MESSAGE_KEYS.AGENT_LOOP_UNPARSEABLE_TOOL_RETRY_STOP}`,
      },
    ]);
    expect(events.filter((event) => event.type === "tool_use")).toHaveLength(2);
    expect(
      events
        .filter((event) => event.type === "text_delta")
        .map((event) => event.text)
        .join(""),
    ).toEndWith(
      `Still trying.\n\n${
        MESSAGE_CATALOGS.en[MESSAGE_KEYS.AGENT_LOOP_UNPARSEABLE_TOOL_RETRY_STOP]
      }`,
    );
  });

  test("streams the localized stop notice while persisting its key", async () => {
    const raw = "{" + "x".repeat(1_000);
    const { provider } = createMockProvider([
      malformedToolResponse("bad-1", raw),
      malformedToolResponse("bad-2", raw),
      malformedToolResponse("bad-3", raw),
    ]);
    const events: AgentEvent[] = [];
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "conversation-spanish",
      tools: [
        {
          name: "file_write",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async () => ({ content: "invalid JSON", isError: true }),
    });

    const result = await loop.run({
      requestId: "request-spanish",
      messages: [userMessage],
      onEvent: (event) => {
        events.push(event);
      },
      locale: "es",
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(result.history.at(-1)?.content).toEqual([
      {
        type: "text",
        text: MESSAGE_KEYS.AGENT_LOOP_UNPARSEABLE_TOOL_RETRY_STOP,
      },
    ]);
    expect(
      events
        .filter((event) => event.type === "text_delta")
        .map((event) => event.text)
        .join(""),
    ).toBe(
      MESSAGE_CATALOGS.es[MESSAGE_KEYS.AGENT_LOOP_UNPARSEABLE_TOOL_RETRY_STOP],
    );
  });

  test("does not count skill_execute envelopes recovered from valid outer JSON", async () => {
    const recoverableRaw = JSON.stringify({
      tool: "document_update",
      input: "body",
      activity: "Updating the document",
    });
    const malformedRaw = "{" + "x".repeat(1_000);
    const done: ProviderResponse = {
      content: [{ type: "text", text: "Done" }],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "end_turn",
    };
    const { provider, calls } = createMockProvider([
      malformedToolResponse("recover-1", recoverableRaw, {
        name: "skill_execute",
      }),
      malformedToolResponse("bad-1", malformedRaw),
      malformedToolResponse("recover-2", recoverableRaw, {
        name: "skill_execute",
      }),
      malformedToolResponse("bad-2", malformedRaw),
      done,
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "conversation-789",
      tools: [
        {
          name: "skill_execute",
          description: "",
          input_schema: { type: "object" },
        },
        {
          name: "file_write",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async () => ({ content: "result", isError: false }),
    });

    const result = await loop.run({
      requestId: "request-789",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(5);
    expect(result.history.at(-1)?.content).toEqual([
      { type: "text", text: "Done" },
    ]);
  });

  test("resets the streak after a well-formed tool turn", async () => {
    const raw = "{" + "x".repeat(1_000);
    const valid: ProviderResponse = {
      content: [
        {
          type: "tool_use",
          id: "valid",
          name: "file_write",
          input: { path: "/workspace/file.md", content: "ok" },
        },
      ],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "tool_use",
    };
    const done: ProviderResponse = {
      content: [{ type: "text", text: "Done" }],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "end_turn",
    };
    const { provider, calls } = createMockProvider([
      malformedToolResponse("bad-1", raw),
      malformedToolResponse("bad-2", raw),
      valid,
      malformedToolResponse("bad-3", raw),
      malformedToolResponse("bad-4", raw),
      done,
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "conversation-456",
      tools: [
        {
          name: "file_write",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async () => ({ content: "result", isError: false }),
    });

    const result = await loop.run({
      requestId: "request-456",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(6);
    expect(result.history.at(-1)?.content).toEqual([
      { type: "text", text: "Done" },
    ]);
  });
});
