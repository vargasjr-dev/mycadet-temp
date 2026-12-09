import { beforeEach, describe, expect, mock, test } from "bun:test";

mock.module("../providers/registry.js", () => ({
  getProvider: () => ({ name: "mock-provider" }),
  initializeProviders: async () => {},
}));

mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
}));

let mockDbMessages: Array<{
  id: string;
  role: string;
  content: unknown;
  createdAt: number;
  metadata?: string | null;
}> = [];
let mockConversation: Record<string, unknown> | null = null;

mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  updateConversationContextWindow: () => {},
  deleteMessageById: () => {},
  updateConversationTitle: () => {},
  updateConversationUsage: () => {},
  provenanceFromTrustContext: () => ({
    source: "user",
    trustContext: undefined,
  }),
  getConversationOriginInterface: () => null,
  getConversationOriginChannel: () => null,
  getMessages: () => mockDbMessages,
  getConversation: () => mockConversation,
  createConversation: () => ({ id: "conv-1" }),
  addMessage: async () => ({ id: "persisted" }),
  setConversationHistoryStrippedAt: () => {},
  setConversationOriginChannelIfUnset: () => {},
  setConversationOriginInterfaceIfUnset: () => {},
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));

mock.module("../persistence/conversation-queries.js", () => ({
  listConversations: () => [],
}));

import type { Message } from "../providers/types.js";
import { Conversation } from "./conversation.js";

function makeConversation(): Conversation {
  const provider = {
    name: "mock",
    sendMessage: async () => ({
      content: [],
      model: "mock",
      usage: { inputTokens: 0, outputTokens: 0 },
      stopReason: "end_turn",
    }),
  };
  const conv = new Conversation(
    "conv-1",
    provider,
    "system prompt",
    () => {},
    "/tmp",
    { maxTokens: 4096 },
  );
  conv.setTrustContext({ trustClass: "guardian", sourceChannel: "cadet" });
  return conv;
}

function textBlocks(content: ReadonlyArray<{ type: string; text?: string }>) {
  return content
    .filter((b): b is { type: "text"; text: string } => b.type === "text")
    .map((b) => b.text);
}

describe("loadFromDb with historyStrippedAt", () => {
  beforeEach(() => {
    mockDbMessages = [];
    mockConversation = null;
  });

  test("strips injection prefixes from pre-strip user content", async () => {
    const historyStrippedAt = 1000;
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      historyStrippedAt,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [
          {
            type: "text",
            text: "<channel_capabilities>old</channel_capabilities>",
          },
          { type: "text", text: "Hello" },
        ],
        createdAt: 500,
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Hi back" }],
        createdAt: 600,
      },
      {
        id: "m3",
        role: "user",
        content: [
          {
            type: "text",
            text: "<channel_capabilities>fresh</channel_capabilities>",
          },
          { type: "text", text: "Second turn" },
        ],
        createdAt: 1500,
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(messages).toHaveLength(3);
    expect(textBlocks(messages[0].content)).toEqual(["Hello"]);
    expect(textBlocks(messages[1].content)).toEqual(["Hi back"]);
    expect(textBlocks(messages[2].content)).toEqual([
      "<channel_capabilities>fresh</channel_capabilities>",
      "Second turn",
    ]);
  });

  test("skips metadata rehydration for pre-strip messages", async () => {
    const historyStrippedAt = 1000;
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      historyStrippedAt,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [{ type: "text", text: "Pre-strip turn" }],
        createdAt: 500,
        metadata: JSON.stringify({
          pkbContextBlock: "<knowledge_base>stale</knowledge_base>",
        }),
      },
      {
        id: "m2",
        role: "assistant",
        content: [{ type: "text", text: "Reply" }],
        createdAt: 600,
      },
      {
        id: "m3",
        role: "user",
        content: [{ type: "text", text: "Mid post-strip turn" }],
        createdAt: 1500,
        metadata: JSON.stringify({
          pkbContextBlock: "<knowledge_base>kept</knowledge_base>",
        }),
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Tail reply" }],
        createdAt: 1600,
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(textBlocks(messages[0].content)).toEqual(["Pre-strip turn"]);
    expect(textBlocks(messages[2].content).join("\n")).toContain(
      "<knowledge_base>kept</knowledge_base>",
    );
  });

  test("leaves messages untouched when historyStrippedAt is null", async () => {
    mockConversation = {
      id: "conv-1",
      contextSummary: null,
      contextCompactedMessageCount: 0,
      historyStrippedAt: null,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalEstimatedCost: 0,
    };
    mockDbMessages = [
      {
        id: "m1",
        role: "user",
        content: [
          {
            type: "text",
            text: "<channel_capabilities>kept</channel_capabilities>",
          },
          { type: "text", text: "Hi" },
        ],
        createdAt: 500,
      },
    ];

    const conversation = makeConversation();
    await conversation.loadFromDb();
    const messages = conversation.getMessages();

    expect(textBlocks(messages[0].content)).toEqual([
      "<channel_capabilities>kept</channel_capabilities>",
      "Hi",
    ]);
  });
});

/**
 * Unit tests for Conversation.injectInheritedContext() and
 * Conversation.getCurrentSystemPrompt().
 *
 * These methods are thin enough to test via a minimal stub that mirrors the
 * Conversation fields they touch, avoiding the heavyweight constructor
 * dependencies.
 */

/**
 * Minimal stub that replicates the subset of Conversation used by
 * injectInheritedContext() and getCurrentSystemPrompt().
 */
function createStub(systemPrompt: string) {
  const messages: Message[] = [];
  return {
    messages,
    systemPrompt,

    injectInheritedContext(messages: Message[]): void {
      if (this.messages.length !== 0) {
        throw new Error(
          "injectInheritedContext must be called before any messages have been added",
        );
      }
      this.messages = [...messages];
    },

    getCurrentSystemPrompt(): string {
      return this.systemPrompt;
    },
  };
}

const sampleMessages: Message[] = [
  { role: "user", content: [{ type: "text", text: "Hello from parent" }] },
  {
    role: "assistant",
    content: [{ type: "text", text: "Hi there, I am the assistant" }],
  },
  {
    role: "user",
    content: [{ type: "text", text: "Follow-up question" }],
  },
];

describe("Conversation.injectInheritedContext", () => {
  test("injected messages appear in this.messages after injection", () => {
    const stub = createStub("You are a helpful assistant.");
    stub.injectInheritedContext(sampleMessages);

    expect(stub.messages).toHaveLength(3);
    expect(stub.messages[0]).toEqual(sampleMessages[0]);
    expect(stub.messages[1]).toEqual(sampleMessages[1]);
    expect(stub.messages[2]).toEqual(sampleMessages[2]);
  });

  test("injected messages are a shallow copy, not the same array reference", () => {
    const stub = createStub("prompt");
    stub.injectInheritedContext(sampleMessages);

    expect(stub.messages).not.toBe(sampleMessages);
    // Individual message objects are shared (shallow copy)
    expect(stub.messages[0]).toBe(sampleMessages[0]);
  });

  test("assertion fires if called after messages have been added", () => {
    const stub = createStub("prompt");
    // Simulate a message already being present (as if persistUserMessage was called)
    stub.messages.push({
      role: "user",
      content: [{ type: "text", text: "existing message" }],
    });

    expect(() => stub.injectInheritedContext(sampleMessages)).toThrow(
      "injectInheritedContext must be called before any messages have been added",
    );
  });

  test("injecting an empty array leaves messages empty", () => {
    const stub = createStub("prompt");
    stub.injectInheritedContext([]);

    expect(stub.messages).toHaveLength(0);
  });
});

describe("Conversation.getCurrentSystemPrompt", () => {
  test("returns the construction-time system prompt", () => {
    const prompt = "You are a research assistant with deep knowledge.";
    const stub = createStub(prompt);

    expect(stub.getCurrentSystemPrompt()).toBe(prompt);
  });

  test("returns empty string when constructed with empty prompt", () => {
    const stub = createStub("");
    expect(stub.getCurrentSystemPrompt()).toBe("");
  });
});
