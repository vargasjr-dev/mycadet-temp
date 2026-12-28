import assert from "node:assert/strict";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { OpenAI } from "openai/client";
import { z } from "zod";

import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { ToolDefinition } from "../../tools/tool-types.js";
import { createAbortReason } from "../../util/abort-reasons.js";
import { ProviderError } from "../../util/errors.js";
import { FireworksProvider } from "../fireworks/client.js";
import { GEMINI_3_UNSIGNED_TOOL_CALL_THOUGHT_SIGNATURE } from "../gemini-thought-signature.js";
import { MinimaxProvider } from "../minimax/client.js";
import { OllamaProvider } from "../ollama/client.js";
import {
  openRouterOutputTokenLimitField,
  OpenRouterProvider,
} from "../openrouter/client.js";
import { isPlaceholderSentinelText } from "../placeholder-sentinels.js";
import { RetryProvider } from "../retry.js";
import type {
  Message,
  Provider,
  ProviderEvent,
  ProviderResponse,
  SendMessageOptions,
} from "../types.js";
import { type ContentBlock, ContextOverflowError } from "../types.js";
import {
  detectVisionNotSupported,
  EMPTY_ASSISTANT_TURN_PLACEHOLDER,
  isThinkingEnabledOnWire,
  mapNeutralToolChoice,
  OpenAIChatCompletionsProvider,
  OpenAIChatCompletionsProvider as OpenAIProvider,
  type OpenAIChatCompletionsProviderOptions,
  resetReasoningOptOutRejectersForTests,
} from "./chat-completions-provider.js";

// ---------------------------------------------------------------------------
// Mock openai module — must be before importing the provider
// ---------------------------------------------------------------------------

interface FakeChunk {
  choices: Array<{
    delta: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      reasoning_details?: Array<{
        type?: string;
        summary?: string | null;
        text?: string | null;
      }> | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        type?: "function";
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
  } | null;
  model: string;
}

let fakeChunks: FakeChunk[] = [];
interface CapturedCreateParams extends Record<string, unknown> {
  messages: Record<string, unknown>[];
  tools?: Record<string, unknown>[];
}

let lastCreateParams: CapturedCreateParams | null = null;
let lastCreateOptions: Record<string, unknown> | null = null;
function recordRequests<T extends OpenAIChatCompletionsProvider>(
  provider: T,
): T {
  const client = provider["client"];
  lastConstructorOptions = {
    apiKey: client.apiKey,
    baseURL: client.baseURL,
    timeout: client.timeout,
    fetch: client["fetch"],
  };
  Object.assign(client.chat.completions, {
    create: async (
      params: CapturedCreateParams,
      options?: Record<string, unknown>,
    ) => {
      // The SDK prefers options.body over its default body.
      lastCreateParams =
        options?.body === undefined
          ? params
          : z
              .looseObject({
                messages: z.array(z.record(z.string(), z.unknown())),
                tools: z.array(z.record(z.string(), z.unknown())).optional(),
              })
              .parse(options.body);
      lastCreateOptions = options ?? null;
      if (shouldThrow) {
        throw shouldThrow;
      }

      return {
        [Symbol.asyncIterator]: async function* () {
          for (const chunk of fakeChunks) {
            yield chunk;
          }
        },
      };
    },
  });
  return provider;
}
let lastConstructorOptions: Record<string, unknown> | null = null;
let shouldThrow: Error | null = null;
const DEFAULT_SDK_TIMEOUT_MS = 1_860_000;

// Each provider installs a `fetch` wrapper to capture raw error bodies, so the
// constructor options carry a `fetch` function; assert the meaningful options
// via objectContaining and confirm `fetch` is wired.
function expectOpenAIConstructorOptions(
  expected: Record<string, unknown>,
): void {
  expect(lastConstructorOptions).toEqual(expect.objectContaining(expected));
  expect(typeof lastConstructorOptions?.fetch).toBe("function");
}

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function textChunk(content: string, finish: string | null = null): FakeChunk {
  return {
    choices: [{ delta: { content }, finish_reason: finish }],
    usage: null,
    model: "gpt-5.2",
  };
}

function toolCallChunks(
  calls: Array<{ id: string; name: string; args: string }>,
): FakeChunk[] {
  const chunks: FakeChunk[] = [];
  for (let i = 0; i < calls.length; i++) {
    // First chunk: id + name
    chunks.push({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: i,
                id: calls[i].id,
                type: "function",
                function: { name: calls[i].name },
              },
            ],
          },
          finish_reason: null,
        },
      ],
      usage: null,
      model: "gpt-5.2",
    });
    // Second chunk: arguments
    chunks.push({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: i,
                function: { arguments: calls[i].args },
              },
            ],
          },
          finish_reason: null,
        },
      ],
      usage: null,
      model: "gpt-5.2",
    });
  }
  return chunks;
}

function usageChunk(prompt: number, completion: number): FakeChunk {
  return {
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
    },
    model: "gpt-5.2",
  };
}

function reasoningUsageChunk(
  prompt: number,
  completion: number,
  reasoning: number,
): FakeChunk {
  return {
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      completion_tokens_details: {
        reasoning_tokens: reasoning,
      },
    },
    model: "gpt-5.2",
  };
}

function cachedUsageChunk(
  prompt: number,
  completion: number,
  cached: number,
): FakeChunk {
  return {
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      prompt_tokens_details: {
        cached_tokens: cached,
      },
    },
    model: "gpt-5.2",
  };
}

function reasoningChunk(
  reasoning: string,
  finish: string | null = null,
): FakeChunk {
  return {
    choices: [
      { delta: { reasoning_content: reasoning }, finish_reason: finish },
    ],
    usage: null,
    model: "gpt-5.2",
  };
}

// OpenRouter spec uses `delta.reasoning` rather than `delta.reasoning_content`.
function openRouterReasoningChunk(
  reasoning: string,
  finish: string | null = null,
): FakeChunk {
  return {
    choices: [{ delta: { reasoning }, finish_reason: finish }],
    usage: null,
    model: "gpt-5.2",
  };
}

// OpenRouter's documented reasoning-summary shape: a `reasoning_details` array
// with entries tagged `reasoning.summary` / `reasoning.text` / `reasoning.encrypted`.
function reasoningDetailsChunk(
  details: Array<{ type?: string; summary?: string; text?: string }>,
  finish: string | null = null,
): FakeChunk {
  return {
    choices: [{ delta: { reasoning_details: details }, finish_reason: finish }],
    usage: null,
    model: "gpt-5.2",
  };
}

// ---------------------------------------------------------------------------
// Class extraction sanity checks
// ---------------------------------------------------------------------------

describe("OpenAIChatCompletionsProvider extraction", () => {
  test("OpenAIProvider is an alias for OpenAIChatCompletionsProvider", () => {
    expect(OpenAIProvider).toBe(OpenAIChatCompletionsProvider);
  });

  test("compatibility providers extend OpenAIChatCompletionsProvider", () => {
    lastConstructorOptions = null;

    const or = recordRequests(
      new OpenRouterProvider("or-key", "openai/gpt-4o"),
    );
    expect(or).toBeInstanceOf(OpenAIChatCompletionsProvider);

    const fw = recordRequests(
      new FireworksProvider(
        "fw-key",
        "accounts/fireworks/models/llama-v3p1-70b-instruct",
      ),
    );
    expect(fw).toBeInstanceOf(OpenAIChatCompletionsProvider);

    const ol = recordRequests(new OllamaProvider("llama3.2"));
    expect(ol).toBeInstanceOf(OpenAIChatCompletionsProvider);
  });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("OpenAIProvider", () => {
  let provider: OpenAIProvider;

  beforeEach(() => {
    fakeChunks = [];
    lastCreateParams = null;
    lastCreateOptions = null;
    lastConstructorOptions = null;
    shouldThrow = null;
    provider = recordRequests(new OpenAIProvider("sk-test-key", "gpt-5.2"));
  });

  test("supports OpenAI-compatible baseURL/provider metadata", () => {
    const compatible = recordRequests(
      new OpenAIProvider("sk-local", "llama3.2", {
        baseURL: "http://127.0.0.1:11434/v1",
        providerName: "ollama",
        providerLabel: "Ollama",
      }),
    );

    expect(compatible.name).toBe("ollama");
    expectOpenAIConstructorOptions({
      apiKey: "sk-local",
      baseURL: "http://127.0.0.1:11434/v1",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("ollama wrapper uses OpenAI-compatible defaults", () => {
    const previousBaseUrl = process.env.OLLAMA_BASE_URL;
    try {
      delete process.env.OLLAMA_BASE_URL;
      const ollama = recordRequests(new OllamaProvider("llama3.2"));
      expect(ollama.name).toBe("ollama");
      expectOpenAIConstructorOptions({
        apiKey: "ollama",
        baseURL: "http://127.0.0.1:11434/v1",
        timeout: DEFAULT_SDK_TIMEOUT_MS,
      });
    } finally {
      if (previousBaseUrl !== undefined) {
        process.env.OLLAMA_BASE_URL = previousBaseUrl;
      } else {
        delete process.env.OLLAMA_BASE_URL;
      }
    }
  });

  test("ollama wrapper prefers an explicit baseURL over OLLAMA_BASE_URL", () => {
    const previousBaseUrl = process.env.OLLAMA_BASE_URL;
    try {
      process.env.OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
      const ollama = recordRequests(
        new OllamaProvider("llama3.2", {
          baseURL: "http://192.168.1.50:11434/v1",
        }),
      );
      expect(ollama.name).toBe("ollama");
      expectOpenAIConstructorOptions({
        apiKey: "ollama",
        baseURL: "http://192.168.1.50:11434/v1",
        timeout: DEFAULT_SDK_TIMEOUT_MS,
      });
    } finally {
      if (previousBaseUrl !== undefined) {
        process.env.OLLAMA_BASE_URL = previousBaseUrl;
      } else {
        delete process.env.OLLAMA_BASE_URL;
      }
    }
  });

  test("ollama wrapper treats empty OLLAMA_BASE_URL as unset", () => {
    const previousBaseUrl = process.env.OLLAMA_BASE_URL;
    try {
      process.env.OLLAMA_BASE_URL = "   ";
      const ollama = recordRequests(new OllamaProvider("llama3.2"));
      expect(ollama.name).toBe("ollama");
      expectOpenAIConstructorOptions({
        apiKey: "ollama",
        baseURL: "http://127.0.0.1:11434/v1",
        timeout: DEFAULT_SDK_TIMEOUT_MS,
      });
    } finally {
      if (previousBaseUrl !== undefined) {
        process.env.OLLAMA_BASE_URL = previousBaseUrl;
      } else {
        delete process.env.OLLAMA_BASE_URL;
      }
    }
  });

  // -----------------------------------------------------------------------
  // Basic text response
  // -----------------------------------------------------------------------
  test("returns text response from streaming chunks", async () => {
    fakeChunks = [textChunk("Hello"), textChunk(", world!"), usageChunk(10, 5)];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({ type: "text", text: "Hello, world!" });
    expect(result.model).toBe("gpt-5.2");
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(result.stopReason).toBe("stop");
  });

  // -----------------------------------------------------------------------
  // Streaming events
  // -----------------------------------------------------------------------
  test("fires text_delta events during streaming", async () => {
    fakeChunks = [textChunk("Hello"), textChunk(", world!"), usageChunk(10, 5)];

    const events: ProviderEvent[] = [];
    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { onEvent: (e) => events.push(e) },
    );

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ type: "text_delta", text: "Hello" });
    expect(events[1]).toEqual({ type: "text_delta", text: ", world!" });
  });

  test("fires tool preview and argument progress events while tool calls stream", async () => {
    fakeChunks = [
      ...toolCallChunks([
        {
          id: "call_write",
          name: "app_create",
          args: '{"source_files":[{"path":"src/App.tsx","content":"hello"}]}',
        },
      ]),
      usageChunk(10, 15),
    ];

    const events: ProviderEvent[] = [];
    await provider.sendMessage([userMsg("Create an app")], {
      onEvent: (e) => events.push(e),
    });

    expect(events.slice(0, 2)).toEqual([
      {
        type: "tool_use_preview_start",
        toolUseId: "call_write",
        toolName: "app_create",
      },
      {
        type: "input_json_delta",
        toolUseId: "call_write",
        toolName: "app_create",
        accumulatedJson:
          '{"source_files":[{"path":"src/App.tsx","content":"hello"}]}',
      },
    ]);
  });

  // -----------------------------------------------------------------------
  // Reasoning content (MiniMax / DeepSeek extension)
  // -----------------------------------------------------------------------
  test("parses reasoning_content into thinking block", async () => {
    fakeChunks = [
      reasoningChunk("Let me think..."),
      textChunk("The answer is 42."),
      usageChunk(10, 20),
    ];

    const result = await provider.sendMessage([userMsg("Hi")]);

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "thinking",
      thinking: "Let me think...",
      signature: "",
    });
    expect(result.content[1]).toEqual({
      type: "text",
      text: "The answer is 42.",
    });
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
  });

  test("fires thinking_delta events during streaming", async () => {
    fakeChunks = [
      reasoningChunk("Let me think..."),
      textChunk("The answer is 42."),
      usageChunk(10, 20),
    ];

    const events: ProviderEvent[] = [];
    await provider.sendMessage([userMsg("Hi")], {
      onEvent: (e) => events.push(e),
    });

    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({
      type: "thinking_delta",
      thinking: "Let me think...",
    });
    expect(events[1]).toEqual({
      type: "text_delta",
      text: "The answer is 42.",
    });
  });

  test("reasoning + tool calls orders correctly (thinking → tool_use)", async () => {
    fakeChunks = [
      reasoningChunk("Planning..."),
      ...toolCallChunks([
        { id: "call_1", name: "file_read", args: '{"path":"/a"}' },
      ]),
      usageChunk(10, 30),
    ];

    const result = await provider.sendMessage([userMsg("Read /a")]);

    expect(result.content).toHaveLength(2);
    expect(result.content[0].type).toBe("thinking");
    expect(result.content[1].type).toBe("tool_use");
  });

  test("no thinking block when reasoning_content is absent", async () => {
    fakeChunks = [textChunk("Just text"), usageChunk(10, 5)];

    const result = await provider.sendMessage([userMsg("Hi")]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
  });

  test("parses OpenRouter's `delta.reasoning` field into thinking block", async () => {
    fakeChunks = [
      openRouterReasoningChunk("Hmm, let me think..."),
      textChunk("Final answer."),
      usageChunk(10, 8),
    ];

    const events: ProviderEvent[] = [];
    const result = await provider.sendMessage([userMsg("Hi")], {
      onEvent: (e) => events.push(e),
    });

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "thinking",
      thinking: "Hmm, let me think...",
      signature: "",
    });
    expect(result.content[1]).toEqual({ type: "text", text: "Final answer." });
    expect(events).toContainEqual({
      type: "thinking_delta",
      thinking: "Hmm, let me think...",
    });
  });

  test("parses OpenRouter `delta.reasoning_details` summary/text entries and skips encrypted", async () => {
    fakeChunks = [
      reasoningDetailsChunk([
        { type: "reasoning.summary", summary: "Plan step one. " },
        { type: "reasoning.encrypted", text: "ENCRYPTED_BLOB" },
        { type: "reasoning.text", text: "Detailed thought." },
      ]),
      textChunk("Done."),
      usageChunk(10, 8),
    ];

    const events: ProviderEvent[] = [];
    const result = await provider.sendMessage([userMsg("Hi")], {
      onEvent: (e) => events.push(e),
    });

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "thinking",
      thinking: "Plan step one. Detailed thought.",
      signature: "",
    });
    expect(result.content[1]).toEqual({ type: "text", text: "Done." });
    expect(events).toContainEqual({
      type: "thinking_delta",
      thinking: "Plan step one. ",
    });
    expect(events).toContainEqual({
      type: "thinking_delta",
      thinking: "Detailed thought.",
    });
    // Encrypted blob must never surface as visible thinking.
    for (const e of events) {
      if (e.type === "thinking_delta") {
        expect(e.thinking).not.toContain("ENCRYPTED_BLOB");
      }
    }
  });

  // -----------------------------------------------------------------------
  // System prompt
  // -----------------------------------------------------------------------
  test("places system prompt as first message", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { systemPrompt: "You are a helpful assistant." },
    );

    const messages = lastCreateParams!.messages;
    expect(messages[0]).toEqual({
      role: "system",
      content: "You are a helpful assistant.",
    });
    expect(messages[1]).toEqual({ role: "user", content: "Hi" });
  });

  // -----------------------------------------------------------------------
  // Tool definitions
  // -----------------------------------------------------------------------
  test("converts tool definitions to OpenAI function format", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];

    const tools: ToolDefinition[] = [
      {
        name: "file_read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    ];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Read /tmp/test" }] }],
      { tools: tools },
    );

    const sentTools = lastCreateParams!.tools!;
    expect(sentTools).toHaveLength(1);
    expect(sentTools[0]).toEqual({
      type: "function",
      function: {
        name: "file_read",
        description: "Read a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
        },
      },
    });
  });

  // -----------------------------------------------------------------------
  // Tool call response
  // -----------------------------------------------------------------------
  test("parses tool calls from streaming chunks", async () => {
    fakeChunks = [
      ...toolCallChunks([
        { id: "call_abc", name: "file_read", args: '{"path":"/tmp/test"}' },
      ]),
      usageChunk(10, 15),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /tmp/test" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_abc",
      name: "file_read",
      input: { path: "/tmp/test" },
    });
    expect(result.stopReason).toBe("stop");
  });

  // -----------------------------------------------------------------------
  // Mixed text + tool calls
  // -----------------------------------------------------------------------
  test("handles text + tool calls in same response", async () => {
    fakeChunks = [
      textChunk("I will read that file."),
      ...toolCallChunks([
        { id: "call_1", name: "file_read", args: '{"path":"/a"}' },
      ]),
      usageChunk(10, 20),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /a" }] },
    ]);

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "text",
      text: "I will read that file.",
    });
    expect(result.content[1]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "file_read",
      input: { path: "/a" },
    });
  });

  // -----------------------------------------------------------------------
  // Multiple tool calls
  // -----------------------------------------------------------------------
  test("handles multiple parallel tool calls", async () => {
    fakeChunks = [
      ...toolCallChunks([
        { id: "call_1", name: "file_read", args: '{"path":"/a"}' },
        { id: "call_2", name: "file_read", args: '{"path":"/b"}' },
      ]),
      usageChunk(10, 30),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /a and /b" }] },
    ]);

    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "file_read",
      input: { path: "/a" },
    });
    expect(result.content[1]).toEqual({
      type: "tool_use",
      id: "call_2",
      name: "file_read",
      input: { path: "/b" },
    });
  });

  // -----------------------------------------------------------------------
  // Tool result messages
  // -----------------------------------------------------------------------
  test("converts tool_result blocks to tool-role messages", async () => {
    fakeChunks = [textChunk("The file contains..."), usageChunk(20, 10)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read /tmp/test" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_abc",
            name: "file_read",
            input: { path: "/tmp/test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_abc",
            content: "file content here",
            is_error: false,
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    // user → assistant → tool → (no extra user since no text blocks)
    expect(sent).toHaveLength(3);
    expect(sent[0]).toEqual({ role: "user", content: "Read /tmp/test" });
    expect(sent[1]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_abc",
          type: "function",
          function: { name: "file_read", arguments: '{"path":"/tmp/test"}' },
        },
      ],
    });
    expect(sent[2]).toEqual({
      role: "tool",
      tool_call_id: "call_abc",
      content: "file content here",
    });
  });

  // -----------------------------------------------------------------------
  // Tool result with is_error flag
  // -----------------------------------------------------------------------
  test("prepends [ERROR] prefix when tool_result has is_error true", async () => {
    fakeChunks = [textChunk("I see the error"), usageChunk(20, 10)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read /tmp/secret" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_err",
            name: "file_read",
            input: { path: "/tmp/secret" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_err",
            content: "Permission denied",
            is_error: true,
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    expect(sent[2]).toEqual({
      role: "tool",
      tool_call_id: "call_err",
      content: "[ERROR] Permission denied",
    });
  });

  test("does not prepend [ERROR] prefix when is_error is false", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(20, 10)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Read /tmp/test" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_ok",
            name: "file_read",
            input: { path: "/tmp/test" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_ok",
            content: "file content here",
            is_error: false,
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    expect(sent[2]).toEqual({
      role: "tool",
      tool_call_id: "call_ok",
      content: "file content here",
    });
  });

  // -----------------------------------------------------------------------
  // Mixed tool_result + text in user message
  // -----------------------------------------------------------------------
  test("splits user message with tool_result + text into separate messages", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(20, 5)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "call_1", name: "test", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "result" },
          { type: "text", text: "[System: progress reminder]" },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    expect(sent).toHaveLength(4);
    // tool result first, then text as user message
    expect(sent[2]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "result",
    });
    expect(sent[3]).toEqual({
      role: "user",
      content: "[System: progress reminder]",
    });
  });

  // -----------------------------------------------------------------------
  // Image content
  // -----------------------------------------------------------------------
  test("converts image blocks to image_url parts", async () => {
    fakeChunks = [textChunk("A cat"), usageChunk(100, 5)];

    const messages: Message[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: "iVBORw0KGgo=",
            },
          },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    expect(sent).toHaveLength(1);
    const userMsg = sent[0];
    if (!Array.isArray(userMsg.content)) {
      throw new Error("Expected multipart user content");
    }
    expect(userMsg.content).toHaveLength(2);
    expect(userMsg.content[0]).toEqual({ type: "text", text: "What is this?" });
    expect(userMsg.content[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,iVBORw0KGgo=" },
    });
  });

  // -----------------------------------------------------------------------
  // max_tokens config
  // -----------------------------------------------------------------------
  test("passes max_tokens as max_completion_tokens", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(lastCreateParams!.max_completion_tokens).toBe(64000);
    expect(lastCreateParams).not.toHaveProperty("max_tokens");
  });

  test("ollama sends the output limit as max_tokens", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];
    const ollama = recordRequests(new OllamaProvider("llama3.2"));

    await ollama.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(lastCreateParams!.max_tokens).toBe(64000);
    expect(lastCreateParams).not.toHaveProperty("max_completion_tokens");
  });

  // -----------------------------------------------------------------------
  // Thinking blocks are skipped
  // -----------------------------------------------------------------------
  test("skips thinking blocks in user messages", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];

    const messages: Message[] = [
      {
        role: "user",
        content: [
          {
            type: "thinking",
            thinking: "hmm...",
            signature: "sig",
          },
          { type: "text", text: "Hello" },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ role: "user", content: "Hello" });
  });

  // -----------------------------------------------------------------------
  // Signal passthrough
  // -----------------------------------------------------------------------
  test("passes abort signal to API call", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];
    const controller = new AbortController();

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { signal: controller.signal },
    );

    // The provider wraps the signal via createStreamTimeout, so the API
    // receives a different AbortSignal linked to the external one.
    const apiSignal = lastCreateOptions!.signal;
    assert(apiSignal instanceof AbortSignal);
    expect(apiSignal).toBeInstanceOf(AbortSignal);
    // When the caller hasn't aborted, the API signal should also be non-aborted.
    expect(apiSignal.aborted).toBe(false);
  });

  test("propagates pre-aborted signal to API call", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      { signal: controller.signal },
    );

    // When the caller's signal is already aborted, createStreamTimeout
    // immediately aborts the internal signal — proving the linkage.
    const apiSignal = lastCreateOptions!.signal;
    assert(apiSignal instanceof AbortSignal);
    expect(apiSignal.aborted).toBe(true);
  });

  // -----------------------------------------------------------------------
  // API error handling
  // -----------------------------------------------------------------------
  test("wraps API errors in ProviderError", async () => {
    shouldThrow = new OpenAI.APIError(
      429,
      undefined,
      "Rate limit exceeded",
      new Headers(),
    );

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "Hi" }] },
      ]);
      expect(true).toBe(false); // should not reach
    } catch (error) {
      assert(error instanceof Error);
      expect(error.message).toContain("OpenAI API error (429)");
      expect(error.message).toContain("Rate limit exceeded");
    }
  });

  // -----------------------------------------------------------------------
  // Generic error handling
  // -----------------------------------------------------------------------
  test("wraps generic errors in ProviderError", async () => {
    shouldThrow = new Error("Network failure");

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "Hi" }] },
      ]);
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof Error);
      expect(error.message).toContain("OpenAI request failed");
      expect(error.message).toContain("Network failure");
    }
  });

  // -----------------------------------------------------------------------
  // Tagged AbortReason propagation
  // -----------------------------------------------------------------------
  test("attaches tagged abortReason to ProviderError wrapping an APIError when signal is aborted with a reason", async () => {
    shouldThrow = new OpenAI.APIError(
      0,
      undefined,
      "Request was aborted.",
      new Headers(),
    );
    const controller = new AbortController();
    const reason = createAbortReason("user_cancel", "test:openai");
    controller.abort(reason);

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        { signal: controller.signal },
      );
      expect(true).toBe(false); // should not reach
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.abortReason).toBe(reason);
    }
  });

  test("attaches tagged abortReason to ProviderError wrapping a generic error on abort", async () => {
    shouldThrow = new Error("socket hang up");
    const controller = new AbortController();
    const reason = createAbortReason("preempted_by_new_message", "test:openai");
    controller.abort(reason);

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        { signal: controller.signal },
      );
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.abortReason).toBe(reason);
    }
  });

  test("does not attach abortReason when the signal was aborted with a non-tagged reason", async () => {
    shouldThrow = new OpenAI.APIError(
      0,
      undefined,
      "Request was aborted.",
      new Headers(),
    );
    const controller = new AbortController();
    controller.abort(new Error("plain abort"));

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        { signal: controller.signal },
      );
      expect(true).toBe(false);
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.abortReason).toBeUndefined();
    }
  });

  // -----------------------------------------------------------------------
  // Malformed tool call JSON
  // -----------------------------------------------------------------------
  test("handles malformed tool call arguments gracefully", async () => {
    fakeChunks = [
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_bad",
                  type: "function" as const,
                  function: { name: "test", arguments: "not valid json{" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
        usage: null,
        model: "gpt-5.2",
      },
      usageChunk(10, 5),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "test" }] },
    ]);

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_bad",
      name: "test",
      input: { _raw: "not valid json{" },
    });
  });

  test("bounds malformed arguments in the diagnostic raw response only", async () => {
    const raw = '{"content":"' + "x".repeat(1_000);
    fakeChunks = [
      ...toolCallChunks([{ id: "call_large_bad", name: "test", args: raw }]),
      usageChunk(10, 5),
    ];

    const result = await provider.sendMessage([userMsg("test")]);

    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_large_bad",
      name: "test",
      input: { _raw: raw },
    });
    expect(result.rawResponse).toHaveProperty(
      "choices.0.message.tool_calls.0.function.arguments",
      raw.slice(0, 200) + "…",
    );
  });

  // -----------------------------------------------------------------------
  // stream_options and model
  // -----------------------------------------------------------------------
  test("sends stream_options and correct model", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(lastCreateParams!.stream).toBe(true);
    expect(lastCreateParams!.stream_options).toEqual({ include_usage: true });
    expect(lastCreateParams!.model).toBe("gpt-5.2");
  });

  // -----------------------------------------------------------------------
  // Empty content response
  // -----------------------------------------------------------------------
  test("handles response with no text content", async () => {
    fakeChunks = [
      ...toolCallChunks([{ id: "call_1", name: "test", args: "{}" }]),
      usageChunk(10, 5),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "test" }] },
    ]);

    // Only tool_use, no text block
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("tool_use");
  });

  // -----------------------------------------------------------------------
  // Reasoning tokens
  // -----------------------------------------------------------------------
  test("includes reasoningTokens in usage when present in completion_tokens_details", async () => {
    fakeChunks = [
      textChunk("Reasoning result"),
      reasoningUsageChunk(50, 120, 80),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Think carefully" }] },
    ]);

    expect(result.usage).toEqual({
      inputTokens: 50,
      outputTokens: 120,
      reasoningTokens: 80,
    });

    // Also check rawResponse diagnostics include reasoning tokens
    const rawUsage = jsonObjectSchema.parse(
      jsonObjectSchema.parse(result.rawResponse).usage,
    );
    expect(rawUsage.completion_tokens_details).toEqual({
      reasoning_tokens: 80,
    });
  });

  test("omits reasoningTokens from usage when not present", async () => {
    fakeChunks = [textChunk("Simple reply"), usageChunk(10, 5)];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(result.usage).not.toHaveProperty("reasoningTokens");

    // rawResponse should not include completion_tokens_details
    const rawUsage = jsonObjectSchema.parse(
      jsonObjectSchema.parse(result.rawResponse).usage,
    );
    expect(rawUsage).not.toHaveProperty("completion_tokens_details");
  });

  // -----------------------------------------------------------------------
  // Cached input tokens (prompt caching)
  // -----------------------------------------------------------------------
  test("maps cached prompt tokens to cacheReadInputTokens", async () => {
    // OpenAI's prompt_tokens already includes the cached portion, so the
    // normalized inputTokens stays at the API value and the cached subset
    // surfaces separately as cacheReadInputTokens.
    fakeChunks = [
      textChunk("Cached reply"),
      cachedUsageChunk(50_648, 114, 49_536),
    ];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).toEqual({
      inputTokens: 50_648,
      outputTokens: 114,
      cacheReadInputTokens: 49_536,
    });

    const rawUsage = jsonObjectSchema.parse(
      jsonObjectSchema.parse(result.rawResponse).usage,
    );
    expect(rawUsage.prompt_tokens_details).toEqual({ cached_tokens: 49_536 });
  });

  test("omits cacheReadInputTokens when no cached tokens", async () => {
    fakeChunks = [textChunk("Fresh reply"), usageChunk(10, 5)];

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Hi" }] },
    ]);

    expect(result.usage).not.toHaveProperty("cacheReadInputTokens");

    const rawUsage = jsonObjectSchema.parse(
      jsonObjectSchema.parse(result.rawResponse).usage,
    );
    expect(rawUsage).not.toHaveProperty("prompt_tokens_details");
  });

  // -----------------------------------------------------------------------
  // Assistant message with text preserves content
  // -----------------------------------------------------------------------
  test("preserves assistant text + tool_use in message conversion", async () => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "Hello" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "tool_use", id: "call_1", name: "test", input: { x: 1 } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "done" },
        ],
      },
    ];

    await provider.sendMessage(messages);

    const sent = lastCreateParams!.messages;
    expect(sent[1]).toEqual({
      role: "assistant",
      content: "Let me check.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "test", arguments: '{"x":1}' },
        },
      ],
    });
  });
});

// ---------------------------------------------------------------------------
// Custom baseURL initialization
// ---------------------------------------------------------------------------

describe("custom baseURL initialization", () => {
  beforeEach(() => {
    lastConstructorOptions = null;
  });

  test("OpenAIProvider forwards a custom baseURL", () => {
    const managed = recordRequests(
      new OpenAIProvider("ast-key-123", "gpt-4o", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/openai",
      }),
    );

    expect(managed.name).toBe("openai");
    expectOpenAIConstructorOptions({
      apiKey: "ast-key-123",
      baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/openai",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("OpenAIProvider without baseURL calls provider directly", () => {
    recordRequests(new OpenAIProvider("sk-user-key", "gpt-4o"));

    expectOpenAIConstructorOptions({
      apiKey: "sk-user-key",
      baseURL: "https://api.openai.com/v1",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("OpenAIProvider passes configured stream timeout plus buffer to SDK", () => {
    recordRequests(
      new OpenAIProvider("sk-user-key", "gpt-4o", {
        streamTimeoutMs: 300_000,
      }),
    );

    expectOpenAIConstructorOptions({
      apiKey: "sk-user-key",
      baseURL: "https://api.openai.com/v1",
      timeout: 360_000,
    });
  });

  test("FireworksProvider forwards a custom baseURL", () => {
    const managed = recordRequests(
      new FireworksProvider(
        "ast-key-123",
        "accounts/fireworks/models/llama-v3p1-70b-instruct",
        {
          baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/fireworks",
        },
      ),
    );

    expect(managed.name).toBe("fireworks");
    expectOpenAIConstructorOptions({
      apiKey: "ast-key-123",
      baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/fireworks",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("FireworksProvider without custom baseURL uses default Fireworks URL", () => {
    recordRequests(
      new FireworksProvider(
        "fw-user-key",
        "accounts/fireworks/models/llama-v3p1-70b-instruct",
      ),
    );

    expectOpenAIConstructorOptions({
      apiKey: "fw-user-key",
      baseURL: "https://api.fireworks.ai/inference/v1",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("OpenRouterProvider forwards a custom baseURL", () => {
    const managed = recordRequests(
      new OpenRouterProvider("ast-key-123", "openai/gpt-4o", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/openrouter",
      }),
    );

    expect(managed.name).toBe("openrouter");
    expectOpenAIConstructorOptions({
      apiKey: "ast-key-123",
      baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/openrouter",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("OpenRouterProvider without custom baseURL uses default OpenRouter URL", () => {
    recordRequests(new OpenRouterProvider("or-user-key", "openai/gpt-4o"));

    expectOpenAIConstructorOptions({
      apiKey: "or-user-key",
      baseURL: "https://openrouter.ai/api/v1",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("MinimaxProvider forwards a custom baseURL", () => {
    const managed = recordRequests(
      new MinimaxProvider("ast-key-123", "MiniMax-M2.7", {
        baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/minimax",
      }),
    );

    expect(managed.name).toBe("minimax");
    expectOpenAIConstructorOptions({
      apiKey: "ast-key-123",
      baseURL: "https://test-cloud.mycadet.ai/v1/runtime-proxy/minimax",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("MinimaxProvider without custom baseURL uses default MiniMax URL", () => {
    recordRequests(new MinimaxProvider("mm-user-key", "MiniMax-M2.7"));

    expectOpenAIConstructorOptions({
      apiKey: "mm-user-key",
      baseURL: "https://api.minimax.io/v1",
      timeout: DEFAULT_SDK_TIMEOUT_MS,
    });
  });

  test("MinimaxProvider sends reasoning_split so reasoning never leaks into content as <think> tags", async () => {
    fakeChunks = [textChunk("hello", "stop"), usageChunk(10, 5)];
    const provider = recordRequests(
      new MinimaxProvider("mm-user-key", "MiniMax-M3"),
    );

    await provider.sendMessage([userMsg("hi")]);

    expect(lastCreateParams!.reasoning_split).toBe(true);
  });

  test("MinimaxProvider replays prior assistant thinking via reasoning_content", async () => {
    fakeChunks = [textChunk("done", "stop"), usageChunk(10, 5)];
    const provider = recordRequests(
      new MinimaxProvider("mm-user-key", "MiniMax-M3"),
    );

    await provider.sendMessage([
      userMsg("question"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "prior reasoning", signature: "" },
          { type: "text", text: "prior answer" },
        ],
      },
      userMsg("follow-up"),
    ]);

    const sent = lastCreateParams!.messages;
    const assistantTurn = sent.find((m) => m.role === "assistant");
    expect(assistantTurn).toEqual({
      role: "assistant",
      content: "prior answer",
      reasoning_content: "prior reasoning",
    });
  });
});

// ---------------------------------------------------------------------------
// Effort config passthrough via RetryProvider
// ---------------------------------------------------------------------------

describe("effort config passthrough", () => {
  const DUMMY_MESSAGES: Message[] = [
    { role: "user", content: [{ type: "text", text: "hello" }] },
  ];

  function makeResponse(): ProviderResponse {
    return {
      content: [{ type: "text", text: "ok" }],
      model: "gpt-5.4-mini",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "end_turn",
    };
  }

  function makeProvider(
    name: string,
    onCall: (options: SendMessageOptions | undefined) => void,
  ): Provider {
    return {
      name,
      async sendMessage(_messages: Message[], options?: SendMessageOptions) {
        onCall(options);
        return makeResponse();
      },
    };
  }

  test("effort is preserved when passed to an OpenAI provider", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("openai", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: { effort: "high" },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("high");
  });

  test("effort is stripped for unsupported providers (e.g. ollama)", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("ollama", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: { effort: "medium" },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBeUndefined();
  });

  test("effort is preserved for fireworks provider", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("fireworks", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: { effort: "low" },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("low");
  });

  test("effort is preserved for openrouter provider", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("openrouter", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: { effort: "high" },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("high");
  });

  test("effort is preserved for anthropic provider", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("anthropic", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: { effort: "high" },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("high");
  });

  test("thinking is still stripped for OpenAI provider", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("openai", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: {
        thinking: { enabled: true, budgetTokens: 10000 },
        effort: "high",
      },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toBeUndefined();
    expect(config.effort).toBe("high");
  });

  test("thinking is preserved for openrouter provider", async () => {
    let capturedOptions: SendMessageOptions | undefined;
    const inner = makeProvider("openrouter", (opts) => {
      capturedOptions = opts;
    });
    const retry = new RetryProvider(inner);

    await retry.sendMessage(DUMMY_MESSAGES, {
      config: {
        thinking: { type: "adaptive" },
      },
    });

    const config = capturedOptions?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "adaptive" });
  });
});

// ---------------------------------------------------------------------------
// OpenRouter reasoning ↔ thinking.enabled config
// ---------------------------------------------------------------------------

describe("OpenRouterProvider reasoning", () => {
  beforeEach(() => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];
    lastCreateParams = null;
    lastCreateOptions = null;
    lastConstructorOptions = null;
    shouldThrow = null;
  });

  test("sends reasoning.enabled=true with default detailed summary when thinking config is present", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "adaptive" } },
    });

    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning).toEqual({
      enabled: true,
      summary: "detailed",
    });
  });

  test("omits reasoning when thinking is explicitly disabled", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "disabled" } },
    });

    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning).toBeUndefined();
  });

  test("disabled thinking with effort none sends the flat opt-out and no nested reasoning", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "disabled" }, effort: "none" },
    });

    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning).toBeUndefined();
    expect(lastCreateParams!.reasoning_effort).toBe("none");
  });

  test("omits reasoning when thinking config is absent", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: {},
    });

    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning).toBeUndefined();
  });

  test("omits reasoning when no options are provided", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")]);

    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning).toBeUndefined();
  });

  test("sends OpenRouter app-attribution headers on OpenAI-compatible requests", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: {
        usageAttributionHeaders: {
          "Cadet-Organization-Id": "org-123",
        },
      },
    });

    expect(lastCreateOptions?.headers).toEqual(
      expect.objectContaining({
        "HTTP-Referer": "https://mycadet.ai",
        "X-OpenRouter-Title": "Cadet",
        "X-OpenRouter-Categories": "personal-agent,cli-agent",
        "Cadet-Organization-Id": "org-123",
      }),
    );
    expect(lastCreateParams).not.toHaveProperty("HTTP-Referer");
    expect(lastCreateParams).not.toHaveProperty("X-OpenRouter-Title");
    expect(lastCreateParams).not.toHaveProperty("X-OpenRouter-Categories");
    expect(lastCreateParams).not.toHaveProperty("usageAttributionHeaders");
  });

  test("backfills placeholder content for a reasoning-only assistant turn", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "deepseek/deepseek-chat"),
    );
    await provider.sendMessage([
      userMsg("question"),
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "truncated reasoning", signature: "" },
        ],
      },
    ]);

    const sent = lastCreateParams!.messages;
    const assistantMsg = sent.find((m) => m.role === "assistant")!;
    // DeepSeek via OpenRouter rejects an assistant message with neither content
    // nor tool_calls, so the reasoning-only turn is backfilled with the sentinel
    // while the reasoning itself travels in the separate `reasoning` field.
    expect(assistantMsg.content).toBe(EMPTY_ASSISTANT_TURN_PLACEHOLDER);
    expect(assistantMsg.tool_calls).toBeUndefined();
    expect(assistantMsg.reasoning).toBe("truncated reasoning");
  });

  test("RetryProvider + OpenRouterProvider enables thinking end-to-end", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    const retry = new RetryProvider(provider);

    // thinking enabled at loop-level → config.thinking set
    await retry.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "adaptive" } },
    });
    expect(lastCreateParams!.reasoning).toEqual({
      enabled: true,
      summary: "detailed",
    });
  });

  test("RetryProvider + OpenRouterProvider omits reasoning when thinking disabled", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4"),
    );
    const retry = new RetryProvider(provider);

    await retry.sendMessage([userMsg("hi")], {
      config: { thinking: { type: "disabled" } },
    });
    expect(lastCreateParams!.reasoning).toBeUndefined();
  });

  test("nests effort under reasoning and omits top-level reasoning_effort", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "moonshotai/kimi-k2.6"),
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { thinking: { enabled: true }, effort: "max" },
    });

    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning).toEqual({
      enabled: true,
      effort: "xhigh",
      summary: "detailed",
    });
    // Critical: must NOT also send the OpenAI-native flat field — OpenRouter
    // rejects requests that carry both forms for reasoning models.
    expect(lastCreateParams).not.toHaveProperty("reasoning_effort");
  });
});

describe("OpenRouterProvider Anthropic-compatible errors", () => {
  test("retags Anthropic ProviderError instances as OpenRouter errors", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "anthropic/claude-4.5"),
    );
    const abortReason = createAbortReason(
      "user_cancel",
      "openrouter-provider-test",
    );
    const cause = new Error("upstream cause");
    const innerError = new ProviderError(
      "Anthropic API error (402): Payment Required",
      "anthropic",
      402,
      { cause, retryAfterMs: 1250, abortReason },
    );

    const { AnthropicProvider } = await import("../anthropic/client.js");
    const send = spyOn(
      AnthropicProvider.prototype,
      "sendMessage",
    ).mockRejectedValueOnce(innerError);

    try {
      await provider.sendMessage([userMsg("hi")]);
      throw new Error("expected sendMessage to throw");
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      expect(error.provider).toBe("openrouter");
      expect(error.statusCode).toBe(402);
      expect(error.retryAfterMs).toBe(1250);
      expect(error.abortReason).toBe(abortReason);
      expect(error.cause).toBe(cause);
    } finally {
      send.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// Reasoning effort → OpenAI reasoning_effort mapping
// ---------------------------------------------------------------------------

describe("OpenAIProvider reasoning_effort", () => {
  let provider: OpenAIProvider;

  beforeEach(() => {
    fakeChunks = [textChunk("OK"), usageChunk(10, 2)];
    lastCreateParams = null;
    lastCreateOptions = null;
    lastConstructorOptions = null;
    shouldThrow = null;
    provider = recordRequests(new OpenAIProvider("test-key", "gpt-5"));
  });

  test('effort: "low" maps to reasoning_effort: "low"', async () => {
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "low" },
    });
    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning_effort).toBe("low");
  });

  test('effort: "medium" maps to reasoning_effort: "medium"', async () => {
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "medium" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("medium");
  });

  test('effort: "high" maps to reasoning_effort: "high"', async () => {
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "high" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("high");
  });

  test('effort: "max" maps to reasoning_effort: "xhigh"', async () => {
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "max" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("xhigh");
  });

  test('effort: "xhigh" maps to reasoning_effort: "xhigh"', async () => {
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "xhigh" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("xhigh");
  });

  test("no effort config means no reasoning_effort in params", async () => {
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: {},
    });
    expect(lastCreateParams).toBeTruthy();
    expect(lastCreateParams!.reasoning_effort).toBeUndefined();
  });

  test('effort: "none" is sent explicitly as reasoning_effort: "none"', async () => {
    // OpenAI defaults `reasoning_effort` to "medium" when the field is
    // omitted, so the user's opt-out is only honored when we send the
    // explicit "none" value on the wire.
    await provider.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "none" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("none");
  });

  test("extraCreateParams reasoning_effort is not clobbered when no effort is set", async () => {
    const providerWithExtra = recordRequests(
      new OpenAIProvider("test-key", "gpt-5", {
        extraCreateParams: { reasoning_effort: "medium" },
      }),
    );
    await providerWithExtra.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: {},
    });
    expect(lastCreateParams!.reasoning_effort).toBe("medium");
  });

  test('maxReasoningEffort: "high" caps "xhigh"/"max" at "high"', async () => {
    const capped = recordRequests(
      new OpenAIProvider("test-key", "gpt-5", {
        maxReasoningEffort: "high",
      }),
    );
    await capped.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "xhigh" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("high");
    await capped.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "max" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("high");
    await capped.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "medium" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("medium");
  });

  test('maxReasoningEffort: "max" passes "max" through unclamped', async () => {
    const uncapped = recordRequests(
      new OpenAIProvider("test-key", "gpt-5", {
        maxReasoningEffort: "max",
      }),
    );
    await uncapped.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "max" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("max");
    await uncapped.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "xhigh" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("xhigh");
  });
});

describe("FireworksProvider reasoning_effort ceiling", () => {
  beforeEach(() => {
    fakeChunks = [];
    lastCreateParams = null;
  });

  test('DeepSeek V4.1 Flash accepts "max" unclamped', async () => {
    const fw = recordRequests(
      new FireworksProvider(
        "fw-key",
        "accounts/fireworks/models/deepseek-v4p1-flash",
      ),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "max" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("max");
  });

  test('DeepSeek V4.1 Flash accepts "xhigh" unclamped', async () => {
    const fw = recordRequests(
      new FireworksProvider(
        "fw-key",
        "accounts/fireworks/models/deepseek-v4p1-flash",
      ),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "xhigh" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("xhigh");
  });

  test('MiniMax M3 clamps "xhigh"/"max" down to "high"', async () => {
    const fw = recordRequests(
      new FireworksProvider("fw-key", "accounts/fireworks/models/minimax-m3"),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "xhigh" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("high");
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "max" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("high");
  });

  test('unknown Fireworks model falls back to "high" ceiling', async () => {
    const fw = recordRequests(
      new FireworksProvider(
        "fw-key",
        "accounts/fireworks/models/some-future-model",
      ),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "max" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("high");
  });

  test("effort below ceiling is forwarded verbatim", async () => {
    const fw = recordRequests(
      new FireworksProvider(
        "fw-key",
        "accounts/fireworks/models/deepseek-v4p1-flash",
      ),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "medium" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("medium");
  });

  test('effort: "none" passes through regardless of ceiling', async () => {
    const fw = recordRequests(
      new FireworksProvider("fw-key", "accounts/fireworks/models/minimax-m3"),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort: "none" },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("none");
  });

  test("model override picks ceiling from runtime model, not constructor model", async () => {
    const fw = recordRequests(
      new FireworksProvider("fw-key", "accounts/fireworks/models/minimax-m3"),
    );
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: {
        effort: "max",
        model: "accounts/fireworks/models/deepseek-v4p1-flash",
      },
    });
    expect(lastCreateParams!.reasoning_effort).toBe("max");
  });
});

// GLM 5.3 accepts only low|high|max and 4xxes on the in-between tiers, so
// the catalog's `supportedEfforts` snaps them down (see
// snapReasoningEffortToSupported).
describe("FireworksProvider sparse reasoning_effort support (GLM 5.3)", () => {
  beforeEach(() => {
    fakeChunks = [];
    lastCreateParams = null;
  });

  const send = async (
    model: string,
    effort: "none" | "low" | "medium" | "high" | "xhigh" | "max",
  ) => {
    const fw = recordRequests(new FireworksProvider("fw-key", model));
    await fw.sendMessage([userMsg("hi")], {
      systemPrompt: "system",
      config: { effort },
    });
    return lastCreateParams!.reasoning_effort;
  };

  test('GLM 5.3 snaps "medium" down to "low"', async () => {
    expect(await send("accounts/fireworks/models/glm-5p3", "medium")).toBe(
      "low",
    );
  });

  test('GLM 5.3 snaps "xhigh" down to "high"', async () => {
    expect(await send("accounts/fireworks/models/glm-5p3", "xhigh")).toBe(
      "high",
    );
  });

  test("GLM 5.3 forwards supported values verbatim", async () => {
    expect(await send("accounts/fireworks/models/glm-5p3", "low")).toBe("low");
    expect(await send("accounts/fireworks/models/glm-5p3", "high")).toBe(
      "high",
    );
    expect(await send("accounts/fireworks/models/glm-5p3", "max")).toBe("max");
  });

  test('GLM 5.3 Flash snaps "medium"/"xhigh" the same way', async () => {
    expect(
      await send("accounts/fireworks/models/glm-5p3-flash", "medium"),
    ).toBe("low");
    expect(await send("accounts/fireworks/models/glm-5p3-flash", "xhigh")).toBe(
      "high",
    );
  });

  test('effort: "none" is not snapped (opt-out keeps its own handling)', async () => {
    expect(await send("accounts/fireworks/models/glm-5p3", "none")).toBe(
      "none",
    );
  });

  test("models without supportedEfforts are unaffected", async () => {
    expect(
      await send("accounts/fireworks/models/deepseek-v4p1-flash", "medium"),
    ).toBe("medium");
  });
});

/**
 * Request-shape coverage for the output-token-limit wire key.
 *
 * The shared OpenAI-compatible transport defaults to `max_completion_tokens`.
 * OpenRouter's parameter router matches `max_tokens` on `require_parameters`
 * routes, except GPT-5.1/5.2 Codex and Chat which advertise only
 * `max_completion_tokens`.
 */

type MockToolCallDelta = {
  index: number;
  id?: string;
  type?: "function";
  function?: { name?: string; arguments?: string };
  extra_content?: {
    google?: { thought_signature?: string; thoughtSignature?: string };
  };
};

type ReasoningDetail = {
  type?: string;
  summary?: string | null;
  text?: string | null;
};

type MockChunkDelta = {
  content?: unknown;
  tool_calls?: MockToolCallDelta[];
  reasoning?: string | null;
  reasoning_content?: string | null;
  reasoning_details?: ReasoningDetail[] | null;
};

type MockChunk = {
  choices: Array<{ delta: MockChunkDelta; finish_reason?: string | null }>;
  model?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
    };
  };
};

const OK_CHUNKS: MockChunk[] = [
  {
    choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  },
];

function makeStream(chunks: MockChunk[]): AsyncIterable<MockChunk> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) {
        yield c;
      }
    },
  };
}

function stubCreate(provider: OpenAIChatCompletionsProvider): {
  requests: Record<string, unknown>[];
} {
  const requests: Record<string, unknown>[] = [];

  Object.assign(provider["client"].chat.completions, {
    create: async (params: Record<string, unknown>) => {
      requests.push(params);
      return makeStream(OK_CHUNKS);
    },
  });
  return { requests };
}

describe("chat-completions output-token-limit wire key", () => {
  test("default OpenAI path sends max_completion_tokens and omits max_tokens", async () => {
    const provider = recordRequests(
      new OpenAIChatCompletionsProvider("test-key", "test-model"),
    );
    const { requests } = stubCreate(provider);

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].max_completion_tokens).toBe(64000);
    expect(requests[0]).not.toHaveProperty("max_tokens");
  });

  test("OpenRouter chat-completions path sends max_tokens and omits max_completion_tokens", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "@preset/example"),
    );
    const { requests } = stubCreate(provider);

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].max_tokens).toBe(64000);
    expect(requests[0]).not.toHaveProperty("max_completion_tokens");
  });

  test("OpenRouter GPT-5.2 Codex sends max_completion_tokens and omits max_tokens", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "openai/gpt-5.2-codex"),
    );
    const { requests } = stubCreate(provider);

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { max_tokens: 64000 } },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].max_completion_tokens).toBe(64000);
    expect(requests[0]).not.toHaveProperty("max_tokens");
  });

  test("OpenRouter per-call model override uses the overridden model's wire key", async () => {
    const provider = recordRequests(
      new OpenRouterProvider("or-key", "x-ai/grok-4.20"),
    );
    const { requests } = stubCreate(provider);

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { model: "openai/gpt-5.1-codex-mini", max_tokens: 64000 } },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0].max_completion_tokens).toBe(64000);
    expect(requests[0]).not.toHaveProperty("max_tokens");
  });
});

describe("openRouterOutputTokenLimitField", () => {
  test.each([
    ["@preset/example", "max_tokens"],
    ["x-ai/grok-4.20", "max_tokens"],
    ["openai/gpt-5.2", "max_tokens"],
    ["openai/gpt-5.2-pro", "max_tokens"],
    ["openai/gpt-5.3-codex", "max_tokens"],
    ["openai/gpt-5.2-codex", "max_completion_tokens"],
    ["openai/gpt-5.2-chat", "max_completion_tokens"],
    ["openai/gpt-5.1-codex", "max_completion_tokens"],
    ["openai/gpt-5.1-codex-max", "max_completion_tokens"],
    ["openai/gpt-5.1-codex-mini", "max_completion_tokens"],
  ] as const)("%s -> %s", (model, field) => {
    expect(openRouterOutputTokenLimitField(model)).toBe(field);
  });
});

class ExtraBodyProvider extends OpenAIChatCompletionsProvider {
  protected override buildRequestExtraBody(
    _options?: SendMessageOptions,
  ): Record<string, unknown> | undefined {
    return { directions: { companion: 0.4 } };
  }
}

describe("chat-completions extraBody", () => {
  test("merges subclass extra body fields onto the SDK create params", async () => {
    const provider = recordRequests(
      new ExtraBodyProvider("test-key", "qwen/qwen3-8b"),
    );
    let seenParams: Record<string, unknown> | undefined;
    let seenOptions: Record<string, unknown> | undefined;
    Object.assign(provider["client"].chat.completions, {
      create: async (
        params: Record<string, unknown>,
        options?: Record<string, unknown>,
      ) => {
        seenParams = params;
        seenOptions = options;
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            };
          },
        };
      },
    });

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);
    expect(seenParams?.directions).toEqual({ companion: 0.4 });
    expect(seenOptions?.extraBody).toBeUndefined();
  });

  test("attaches the SDK create params as ProviderError.rawRequest on 4xx", async () => {
    const provider = recordRequests(
      new ExtraBodyProvider("test-key", "qwen/qwen3-8b", {
        providerName: "cadet",
        providerLabel: "Cadet",
      }),
    );
    Object.assign(provider["client"].chat.completions, {
      create: async () => {
        throw new OpenAI.APIError(
          400,
          { detail: "directions are not loaded" },
          undefined,
          new Headers(),
        );
      },
    });

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ]);
      throw new Error("expected ProviderError");
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      const rejected = error;
      expect(rejected.provider).toBe("cadet");
      expect(rejected.statusCode).toBe(400);
      expect(rejected.rawRequest).toEqual(
        expect.objectContaining({
          model: "qwen/qwen3-8b",
          directions: { companion: 0.4 },
        }),
      );
    }
  });

  test("attaches the SDK create params as ContextOverflowError.rawRequest", async () => {
    const provider = recordRequests(
      new ExtraBodyProvider("test-key", "qwen/qwen3-8b", {
        providerName: "cadet",
        providerLabel: "Cadet",
      }),
    );
    Object.assign(provider["client"].chat.completions, {
      create: async () => {
        throw new OpenAI.APIError(
          400,
          {
            message:
              "This model's maximum context length is 128000 tokens. However, your messages resulted in 150000 tokens.",
            type: "invalid_request_error",
            code: "context_length_exceeded",
          },
          undefined,
          new Headers(),
        );
      },
    });

    try {
      await provider.sendMessage([
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ]);
      throw new Error("expected ContextOverflowError");
    } catch (error) {
      assert(
        error instanceof ContextOverflowError,
        "Expected ContextOverflowError",
      );
      const rejected = error;
      expect(rejected.provider).toBe("cadet");
      expect(rejected.rawRequest).toEqual(
        expect.objectContaining({
          model: "qwen/qwen3-8b",
          directions: { companion: 0.4 },
        }),
      );
    }
  });
});

const capturedParamsSchema = z.object({
  messages: z.array(
    z.object({
      role: z.string(),
      content: z
        .union([z.string(), z.array(z.record(z.string(), z.unknown()))])
        .optional()
        .nullable(),
    }),
  ),
});
type CapturedParams = z.infer<typeof capturedParamsSchema>;

/** Swap `create` for a canned stream that records the request params. */
function stubCreateCapture(provider: OpenAIChatCompletionsProvider): {
  params: () => CapturedParams;
} {
  let captured: unknown;

  Object.assign(provider["client"].chat.completions, {
    create: async (params: Record<string, unknown>) => {
      captured = params;
      return makeStream(OK_CHUNKS);
    },
  });
  return { params: () => capturedParamsSchema.parse(captured) };
}

// In the catalog with `supportsAudioInput: true` (Baseten's Inkling).
const AUDIO_MODEL = "thinkingmachines/inkling";
// Not in the catalog — must keep the text-placeholder serialization.
const TEXT_MODEL = "test-model";

function makeProvider(model: string): OpenAIChatCompletionsProvider {
  return recordRequests(
    new OpenAIChatCompletionsProvider("test-key", model, {
      providerName: "baseten",
      providerLabel: "Baseten",
    }),
  );
}

function audioFileBlock(mediaType: string, data = "QUJDRA=="): ContentBlock {
  return {
    type: "file",
    source: {
      type: "base64",
      media_type: mediaType,
      data,
      filename: "clip.audio",
    },
  };
}

function userContentParts(params: CapturedParams): Record<string, unknown>[] {
  return params.messages.flatMap((m) =>
    m.role === "user" && Array.isArray(m.content) ? m.content : [],
  );
}

describe("chat-completions input_audio serialization", () => {
  test("wav file block on an audio-capable model becomes an input_audio part", async () => {
    const provider = makeProvider(AUDIO_MODEL);
    const captured = stubCreateCapture(provider);

    await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "can you hear this?" },
          audioFileBlock("audio/wav"),
        ],
      },
    ]);

    const parts = userContentParts(captured.params());
    expect(parts).toContainEqual({
      type: "input_audio",
      input_audio: { data: "QUJDRA==", format: "wav" },
    });
    expect(JSON.stringify(parts)).not.toContain("<attached_file");
  });

  test("mp3 mime maps onto the mp3 format enum", async () => {
    const provider = makeProvider(AUDIO_MODEL);
    const captured = stubCreateCapture(provider);

    await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "listen" },
          audioFileBlock("audio/mpeg"),
        ],
      },
    ]);

    const parts = userContentParts(captured.params());
    expect(parts).toContainEqual({
      type: "input_audio",
      input_audio: { data: "QUJDRA==", format: "mp3" },
    });
  });

  test("audio on a model without the capability keeps the text placeholder", async () => {
    const provider = makeProvider(TEXT_MODEL);
    const captured = stubCreateCapture(provider);

    await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "can you hear this?" },
          audioFileBlock("audio/wav"),
        ],
      },
    ]);

    const parts = userContentParts(captured.params());
    expect(JSON.stringify(parts)).not.toContain("input_audio");
    expect(parts).toContainEqual({
      type: "text",
      text: `<attached_file name="clip.audio" type="audio/wav" />\nNo extracted text available.`,
    });
  });

  test("oversize audio falls back to the text placeholder", async () => {
    const provider = makeProvider(AUDIO_MODEL);
    const captured = stubCreateCapture(provider);

    // ~12.75 MB decoded (> 12 MB inline cap) without being a real payload.
    const oversize = "A".repeat(17_000_000);
    await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "big one" },
          audioFileBlock("audio/wav", oversize),
        ],
      },
    ]);

    const parts = userContentParts(captured.params());
    expect(JSON.stringify(parts)).not.toContain("input_audio");
  });

  test("unsupported audio mime (m4a) falls back to the text placeholder", async () => {
    const provider = makeProvider(AUDIO_MODEL);
    const captured = stubCreateCapture(provider);

    await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "voice memo" },
          audioFileBlock("audio/x-m4a"),
        ],
      },
    ]);

    const parts = userContentParts(captured.params());
    expect(JSON.stringify(parts)).not.toContain("input_audio");
    expect(JSON.stringify(parts)).toContain("audio/x-m4a");
  });

  test("tool_result nested audio is hoisted into the trailing user message when capable", async () => {
    const provider = makeProvider(AUDIO_MODEL);
    const captured = stubCreateCapture(provider);

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "read the song file" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "file_read", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: "read 4 bytes",
            contentBlocks: [audioFileBlock("audio/wav")],
          },
        ],
      },
    ]);

    const params = captured.params();
    const toolMessages = params.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(1);
    expect(JSON.stringify(toolMessages)).not.toContain("input_audio");
    expect(userContentParts(params)).toContainEqual({
      type: "input_audio",
      input_audio: { data: "QUJDRA==", format: "wav" },
    });
  });

  test("tool_result nested audio stays dropped on a model without the capability", async () => {
    const provider = makeProvider(TEXT_MODEL);
    const captured = stubCreateCapture(provider);

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "read the song file" }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "file_read", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "t1",
            content: "read 4 bytes",
            contentBlocks: [audioFileBlock("audio/wav")],
          },
        ],
      },
    ]);

    const serialized = JSON.stringify(captured.params());
    expect(serialized).not.toContain("input_audio");
    expect(serialized).not.toContain("QUJDRA==");
  });
});

describe("OpenAIChatCompletionsProvider resolvedEndpoint", () => {
  test("reports the base URL observed from the live SDK client", async () => {
    // GIVEN a provider configured with an explicit base URL (as managed
    // inference / Baseten would supply)
    const provider = recordRequests(
      new OpenAIChatCompletionsProvider("test-key", "test-model", {
        baseURL: "https://inference.example.test/v1",
      }),
    );

    // AND a stubbed completion stream that leaves the real client instance intact
    const observedBaseUrl = provider["client"].baseURL;
    stubCreate(provider);

    // WHEN a message is sent through the provider
    const response = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    // THEN the response carries the endpoint read off the live client, not a
    // hardcoded or config-derived value
    expect(response.resolvedEndpoint).toBe(observedBaseUrl);

    // AND that endpoint reflects the configured host
    expect(response.resolvedEndpoint).toContain("inference.example.test");
  });
});

type CapturedRequest = Omit<
  OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
  "messages"
> & {
  reasoning?: unknown;
  messages: Array<
    OpenAI.Chat.Completions.ChatCompletionMessageParam & {
      reasoning?: string;
      reasoning_content?: string;
    }
  >;
};

function stubProvider(
  chunks: MockChunk[],
  options?: OpenAIChatCompletionsProviderOptions & { model?: string },
) {
  return stubProviderWithErrors([], chunks, options);
}

function stubProviderWithErrors(
  errors: unknown[],
  chunks: MockChunk[] = OK_CHUNKS,
  options?: OpenAIChatCompletionsProviderOptions & { model?: string },
) {
  const { model = "test-model", ...providerOptions } = options ?? {};
  const provider = recordRequests(
    new OpenAIChatCompletionsProvider("test-key", model, providerOptions),
  );
  const requests: CapturedRequest[] = [];
  const events: ProviderEvent[] = [];
  const pending = [...errors];
  Object.assign(provider["client"].chat.completions, {
    create: async (params: CapturedRequest) => {
      // Capture each attempt before the fallback mutates its request.
      requests.push(structuredClone(params));
      const error = pending.shift();
      if (error !== undefined) {
        throw error;
      }
      return makeStream(chunks);
    },
  });
  return { provider, requests, events };
}

async function runStream(
  provider: OpenAIChatCompletionsProvider,
  events: ProviderEvent[],
): Promise<{
  thinking: string;
}> {
  const response = await provider.sendMessage(
    [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    {
      onEvent: (e) => {
        events.push(e);
      },
    },
  );
  const thinkingBlock = response.content.find((b) => b.type === "thinking");
  return { thinking: thinkingBlock?.thinking ?? "" };
}

describe("OpenAIChatCompletionsProvider reasoning parsing", () => {
  test("emits flat reasoning_content once (Fireworks/DeepSeek/Together/Groq shape)", async () => {
    const { provider, events } = stubProvider([
      { choices: [{ delta: { reasoning_content: "hello " } }] },
      { choices: [{ delta: { reasoning_content: "world" } }] },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);
    const { thinking } = await runStream(provider, events);
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas.map((d) => d.thinking)).toEqual(["hello ", "world"]);
    expect(thinking).toBe("hello world");
  });

  test("emits flat reasoning once (OpenRouter non-Kimi shape)", async () => {
    const { provider, events } = stubProvider([
      { choices: [{ delta: { reasoning: "step " } }] },
      { choices: [{ delta: { reasoning: "two" } }] },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);
    const { thinking } = await runStream(provider, events);
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas.map((d) => d.thinking)).toEqual(["step ", "two"]);
    expect(thinking).toBe("step two");
  });

  test("emits reasoning_details once when only details present", async () => {
    const { provider, events } = stubProvider([
      {
        choices: [
          {
            delta: {
              reasoning_details: [{ type: "reasoning.text", text: "alpha " }],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              reasoning_details: [
                { type: "reasoning.summary", summary: "beta" },
              ],
            },
          },
        ],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);
    const { thinking } = await runStream(provider, events);
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas.map((d) => d.thinking)).toEqual(["alpha ", "beta"]);
    expect(thinking).toBe("alpha beta");
  });

  test("skips reasoning.encrypted entries entirely", async () => {
    const { provider, events } = stubProvider([
      {
        choices: [
          {
            delta: {
              reasoning_details: [
                { type: "reasoning.encrypted", text: "opaque" },
              ],
            },
          },
        ],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);
    const { thinking } = await runStream(provider, events);
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas).toEqual([]);
    expect(thinking).toBe("");
  });

  test("falls back to flat reasoning when details carry only encrypted entries", async () => {
    const { provider, events } = stubProvider([
      {
        choices: [
          {
            delta: {
              reasoning: "visible ",
              reasoning_details: [
                { type: "reasoning.encrypted", text: "opaque" },
              ],
            },
          },
        ],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);
    const { thinking } = await runStream(provider, events);
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas.map((d) => d.thinking)).toEqual(["visible "]);
    expect(thinking).toBe("visible ");
  });

  test("does NOT double-emit when Kimi K2.6 mirrors text into both fields", async () => {
    // OpenRouter Kimi K2.6 with `reasoning.summary` set sends the same token
    // in both `delta.reasoning` and `delta.reasoning_details[].text`. The
    // structured field is preferred and the flat field is skipped, so each
    // token appears exactly once in the output stream.
    const { provider, events } = stubProvider([
      {
        choices: [
          {
            delta: {
              reasoning: "it ",
              reasoning_details: [{ type: "reasoning.text", text: "it " }],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              reasoning: "worked",
              reasoning_details: [{ type: "reasoning.text", text: "worked" }],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              reasoning: "!",
              reasoning_details: [{ type: "reasoning.text", text: "!" }],
            },
          },
        ],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 3 },
      },
    ]);
    const { thinking } = await runStream(provider, events);
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas.map((d) => d.thinking)).toEqual(["it ", "worked", "!"]);
    expect(thinking).toBe("it worked!");
  });

  test("round-trips prior assistant thinking as reasoning_content when field is set", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "continued" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        },
      ],
      { assistantReasoningField: "reasoning_content" },
    );

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "first question" }] },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden chain state", signature: "" },
          { type: "text", text: "first answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "follow up" }] },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages.find((m) => m.role === "assistant");
    expect(assistantMsg).toEqual({
      role: "assistant",
      content: "first answer",
      reasoning_content: "hidden chain state",
    });
  });

  test("round-trips reasoning_content on assistant messages that carry tool_calls", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning_content" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "need the search tool",
            signature: "",
          },
          { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
        ],
      },
    ]);

    const params = requests[0];
    expect(params.messages[0]).toEqual({
      role: "assistant",
      content: null,
      reasoning_content: "need the search tool",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "search", arguments: JSON.stringify({ q: "x" }) },
        },
      ],
    });
  });

  test("uses reasoning field for OpenRouter-style round-trip", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "visible summary", signature: "" },
          { type: "text", text: "answer" },
        ],
      },
    ]);

    const params = requests[0];
    expect(params.messages[0].reasoning).toBe("visible summary");
    expect(params.messages[0].reasoning_content).toBeUndefined();
  });

  test("drops thinking blocks when assistantReasoningField is unset", async () => {
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "reply" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "should be dropped", signature: "" },
          { type: "text", text: "visible" },
        ],
      },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages[0];
    expect(assistantMsg.content).toBe("visible");
    expect(assistantMsg.reasoning).toBeUndefined();
    expect(assistantMsg.reasoning_content).toBeUndefined();
  });

  test("backfills placeholder content for a reasoning-only assistant turn", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning" },
    );

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "question" }] },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "truncated chain of thought",
            signature: "",
          },
        ],
      },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages.find((m) => m.role === "assistant")!;
    // content or tool_calls must be set; reasoning alone does not satisfy it.
    expect(assistantMsg.content).toBe(EMPTY_ASSISTANT_TURN_PLACEHOLDER);
    expect(assistantMsg.tool_calls).toBeUndefined();
    expect(assistantMsg.reasoning).toBe("truncated chain of thought");
    // The placeholder is a recognized sentinel, so it is stripped from
    // persisted/rendered history if a model echoes it back, and it carries no
    // control characters that a strict OpenAI-compatible backend might reject.
    expect(isPlaceholderSentinelText(EMPTY_ASSISTANT_TURN_PLACEHOLDER)).toBe(
      true,
    );
    expect(EMPTY_ASSISTANT_TURN_PLACEHOLDER).not.toContain("\x00");
  });

  test("backfills placeholder for a whitespace-only assistant turn", async () => {
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "question" }] },
      { role: "assistant", content: [{ type: "text", text: "  \n" }] },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages.find((m) => m.role === "assistant")!;
    // Validators that trim before checking presence treat whitespace-only
    // content as absent, so it needs the same placeholder as empty content.
    expect(assistantMsg.content).toBe(EMPTY_ASSISTANT_TURN_PLACEHOLDER);
  });

  test("backfills placeholder when thinking is dropped and no text was emitted", async () => {
    // Custom openai-compatible endpoints do not set assistantReasoningField, so
    // a Stop during thinking serializes to blank content with no tool calls
    // unless the backfill guard runs.
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "question" }] },
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "aborted mid-thought",
            signature: "",
          },
        ],
      },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages.find((m) => m.role === "assistant")!;
    expect(assistantMsg.content).toBe(EMPTY_ASSISTANT_TURN_PLACEHOLDER);
    expect(assistantMsg.tool_calls).toBeUndefined();
    expect(assistantMsg.reasoning).toBeUndefined();
    expect(assistantMsg.reasoning_content).toBeUndefined();
  });

  test("backfills placeholder for an empty aborted assistant turn", async () => {
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "question" }] },
      { role: "assistant", content: [] },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages.find((m) => m.role === "assistant")!;
    expect(assistantMsg.content).toBe(EMPTY_ASSISTANT_TURN_PLACEHOLDER);
  });

  test("does not backfill content when tool calls are present", async () => {
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
        ],
      },
    ]);

    const params = requests[0];
    // Tool-call-only assistant messages keep null content (preferred by
    // Anthropic-proxy/Bedrock backends); the placeholder is only for the
    // neither-content-nor-tool_calls case. The reasoning field stays omitted
    // when assistantReasoningField is unset.
    expect(params.messages[0].content).toBeNull();
    expect(params.messages[0].reasoning_content).toBeUndefined();
  });

  test("forwards config.top_p onto the request body", async () => {
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { top_p: 0.95 } },
    );

    const params = requests[0];
    expect(params.top_p).toBe(0.95);
  });

  test("omits top_p from the request body when not configured", async () => {
    const { provider, requests } = stubProvider([
      {
        choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    const params = requests[0];
    expect(params.top_p).toBeUndefined();
  });

  test("skips Anthropic-originated thinking blocks (with signatures)", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning_content" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "anthropic thinking",
            signature: "sig-abc",
          },
          { type: "thinking", thinking: "deepseek thinking", signature: "" },
          { type: "text", text: "answer" },
        ],
      },
    ]);

    const params = requests[0];
    expect(params.messages[0].reasoning_content).toBe("deepseek thinking");
  });

  test("omits empty reasoning_content on tool-call turns even when the field is set", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning_content" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
        ],
      },
    ]);

    const params = requests[0];
    const assistantMsg = params.messages[0];
    assert(assistantMsg.role === "assistant", "Expected an assistant message");
    expect(assistantMsg.tool_calls).toEqual([
      {
        id: "call_1",
        type: "function",
        function: { name: "search", arguments: JSON.stringify({ q: "x" }) },
      },
    ]);
    expect(assistantMsg.reasoning_content).toBeUndefined();
  });

  test("omits empty reasoning on tool-call turns for the OpenRouter-style field", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_1", name: "search", input: { q: "x" } },
        ],
      },
    ]);

    const params = requests[0];
    expect(params.messages[0].reasoning).toBeUndefined();
    expect(params.messages[0].reasoning_content).toBeUndefined();
  });

  test("omits empty reasoning_content on text-only turns even when the field is set", async () => {
    const { provider, requests } = stubProvider(
      [
        {
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        },
      ],
      { assistantReasoningField: "reasoning_content" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [{ type: "text", text: "plain reply" }],
      },
    ]);

    const params = requests[0];
    expect(params.messages[0].content).toBe("plain reply");
    expect(params.messages[0].reasoning_content).toBeUndefined();
  });
});

function rejection(message: string, status = 400): Error {
  return Object.assign(new Error(message), { status });
}

describe("reasoning opt-out rejection fallback", () => {
  beforeEach(() => {
    resetReasoningOptOutRejectersForTests();
  });

  test("remembers a rejecting model and skips the opt-out on later requests", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("reasoning_effort 'none' is not supported for this model")],
      OK_CHUNKS,
    );
    const send = () =>
      provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        { config: { effort: "none" } },
      );

    await send();
    await send();

    expect(requests).toHaveLength(3);
    expect(requests[2].reasoning_effort).toBeUndefined();
  });

  test("does not remember when success needed a further compat retry", async () => {
    // The broad /reasoning/ match misreads the reasoning_content round-trip
    // error as an opt-out rejection; the request only succeeds after the
    // backfill retry, so the opt-out itself was never proven unsupported.
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection("reasoning_content must be passed back to the API"),
        rejection("reasoning_content must be passed back to the API"),
      ],
      OK_CHUNKS,
    );
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "hi" }],
      },
      {
        role: "assistant" as const,
        content: [{ type: "text" as const, text: "hello" }],
      },
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "again" }],
      },
    ];

    await provider.sendMessage(messages, { config: { effort: "none" } });
    await provider.sendMessage(messages, { config: { effort: "none" } });

    expect(requests).toHaveLength(4);
    expect(requests[3].reasoning_effort).toBe("none");
  });

  test("retries once without reasoning params when a model rejects the explicit opt-out", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("reasoning_effort 'none' is not supported for this model")],
      OK_CHUNKS,
    );

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { effort: "none" } },
    );

    expect(requests).toHaveLength(2);
    const first = requests[0];
    const second = requests[1];
    expect(first.reasoning_effort).toBe("none");
    expect(second.reasoning_effort).toBeUndefined();
    expect(second.reasoning).toBeUndefined();
    const text = response.content.find((b) => b.type === "text");
    expect(text?.text).toBe("ok");
  });

  test("retries once for an OpenRouter-wrapped reasoning rejection (detail in metadata.raw)", async () => {
    // OpenRouter's SDK APIError.message is the generic wrapper
    // ("400 Provider returned error"); the real reason lives only in
    // error.error.metadata.raw, which normalizeOpenAIAPIError promotes into the
    // normalized message. Matching error.message alone would miss it and the
    // opt-out rejection would hard-fail instead of retrying.
    const wrapped = new OpenAI.APIError(
      400,
      {
        code: 400,
        message: "Provider returned error",
        metadata: {
          raw: "reasoning_effort 'none' is not supported for this reasoning model",
          provider_name: "deepseek",
        },
      },
      undefined,
      new Headers(),
    );
    // Guard: the wrapper message carries no reasoning signal, so the fallback
    // can only fire off the normalized upstream detail.
    expect(/reasoning/i.test(wrapped.message)).toBe(false);

    const { provider, requests } = stubProviderWithErrors([wrapped], OK_CHUNKS);

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { config: { effort: "none" } },
    );

    expect(requests).toHaveLength(2);
    const first = requests[0];
    const second = requests[1];
    expect(first.reasoning_effort).toBe("none");
    expect(second.reasoning_effort).toBeUndefined();
    expect(second.reasoning).toBeUndefined();
    const text = response.content.find((b) => b.type === "text");
    expect(text?.text).toBe("ok");
  });

  test("does not retry when the request did not opt out of reasoning", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("reasoning_effort is invalid")],
      OK_CHUNKS,
    );

    await expect(
      provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        { config: { effort: "high" } },
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not retry a 4xx that does not name reasoning", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("invalid api key")],
      OK_CHUNKS,
    );

    await expect(
      provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        { config: { effort: "none" } },
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not retry server errors", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("reasoning backend unavailable", 500)],
      OK_CHUNKS,
    );

    await expect(
      provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        { config: { effort: "none" } },
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe("thinking-mode tool_choice rejection fallback", () => {
  test("retries once without tool_choice when thinking mode rejects it", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Thinking mode does not support this tool_choice")],
      OK_CHUNKS,
    );

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      {
        tools: [
          {
            name: "bash",
            description: "Run a shell command",
            input_schema: { type: "object", properties: {} },
          },
        ],
        config: { tool_choice: { type: "none" }, effort: "high" },
      },
    );

    expect(requests).toHaveLength(2);
    const first = requests[0];
    const second = requests[1];
    expect(first.tool_choice).toBe("none");
    expect(first.reasoning_effort).toBe("high");
    expect(second.tool_choice).toBeUndefined();
    expect(second.reasoning_effort).toBe("high");
    expect(
      jsonObjectSchema.parse(response.rawRequest).tool_choice,
    ).toBeUndefined();
    const text = response.content.find((b) => b.type === "text");
    expect(text?.text).toBe("ok");
  });

  test("ProviderError.rawRequest is the post-retry params when the retried call fails", async () => {
    const { provider } = stubProviderWithErrors(
      [
        rejection("Thinking mode does not support this tool_choice"),
        Object.assign(
          new Error("Thinking mode does not support this tool_choice"),
          { status: 400 },
        ),
      ],
      OK_CHUNKS,
    );

    try {
      await provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        {
          tools: [
            {
              name: "bash",
              description: "Run a shell command",
              input_schema: { type: "object", properties: {} },
            },
          ],
          config: { tool_choice: { type: "none" }, effort: "high" },
        },
      );
      throw new Error("expected ProviderError");
    } catch (error) {
      assert(error instanceof ProviderError, "Expected ProviderError");
      const rejected = error;
      expect(
        jsonObjectSchema.parse(rejected.rawRequest).tool_choice,
      ).toBeUndefined();
      expect(jsonObjectSchema.parse(rejected.rawRequest).reasoning_effort).toBe(
        "high",
      );
    }
  });

  test("retries once when Kimi rejects a specified tool_choice in thinking mode", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "tool_choice 'specified' is incompatible with thinking enabled",
        ),
      ],
      OK_CHUNKS,
    );

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      {
        tools: [
          {
            name: "select_pages",
            description: "Pick relevant memory pages",
            input_schema: { type: "object", properties: {} },
          },
        ],
        config: {
          tool_choice: { type: "tool", name: "select_pages" },
          effort: "high",
        },
      },
    );

    expect(requests).toHaveLength(2);
    const first = requests[0];
    const second = requests[1];
    expect(first.tool_choice).toEqual({
      type: "function",
      function: { name: "select_pages" },
    });
    expect(first.reasoning_effort).toBe("high");
    expect(second.tool_choice).toBeUndefined();
    expect(second.reasoning_effort).toBe("high");
    const text = response.content.find((b) => b.type === "text");
    expect(text?.text).toBe("ok");
  });

  test("retries once for an OpenRouter-wrapped thinking-mode tool_choice rejection", async () => {
    const wrapped = new OpenAI.APIError(
      400,
      {
        code: 400,
        message: "Provider returned error",
        metadata: {
          raw: "[invalid_request_error] Thinking mode does not support this tool_choice",
          provider_name: "deepseek",
        },
      },
      undefined,
      new Headers(),
    );
    expect(/tool_choice/i.test(wrapped.message)).toBe(false);

    const { provider, requests } = stubProviderWithErrors([wrapped], OK_CHUNKS);

    await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      {
        tools: [
          {
            name: "bash",
            description: "Run a shell command",
            input_schema: { type: "object", properties: {} },
          },
        ],
        config: { tool_choice: { type: "none" }, effort: "high" },
      },
    );

    expect(requests).toHaveLength(2);
    expect(requests[0].tool_choice).toBe("none");
    expect(requests[1].tool_choice).toBeUndefined();
  });

  test("does not retry a 4xx that does not name tool_choice", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("invalid api key")],
      OK_CHUNKS,
    );

    await expect(
      provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        {
          tools: [
            {
              name: "bash",
              description: "Run a shell command",
              input_schema: { type: "object", properties: {} },
            },
          ],
          config: { tool_choice: { type: "none" }, effort: "high" },
        },
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not retry thinking-mode tool_choice 500s", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Thinking mode does not support this tool_choice", 500)],
      OK_CHUNKS,
    );

    await expect(
      provider.sendMessage(
        [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        {
          tools: [
            {
              name: "bash",
              description: "Run a shell command",
              input_schema: { type: "object", properties: {} },
            },
          ],
          config: { tool_choice: { type: "none" }, effort: "high" },
        },
      ),
    ).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe("missing reasoning_content rejection fallback", () => {
  const toolCallHistory = [
    {
      role: "assistant" as const,
      content: [
        {
          type: "tool_use" as const,
          id: "call_1",
          name: "search",
          input: { q: "x" },
        },
      ],
    },
  ];

  test("retries once with empty reasoning_content when thinking mode requires it", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "The reasoning_content in the thinking mode must be passed back to the API",
        ),
      ],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    const response = await provider.sendMessage(toolCallHistory);

    expect(requests).toHaveLength(2);
    const first = requests[0];
    const second = requests[1];
    expect(first.messages[0].reasoning_content).toBeUndefined();
    expect(second.messages[0].reasoning_content).toBe("");
    const text = response.content.find((b) => b.type === "text");
    expect(text?.text).toBe("ok");
  });

  test("retries once for an OpenRouter-wrapped missing reasoning_content rejection", async () => {
    const wrapped = new OpenAI.APIError(
      400,
      {
        code: 400,
        message: "Provider returned error",
        metadata: {
          raw: "[invalid_request_error] The reasoning_content in the thinking mode must be passed back to the API",
          provider_name: "deepseek",
        },
      },
      undefined,
      new Headers(),
    );
    expect(/reasoning_content/i.test(wrapped.message)).toBe(false);

    const { provider, requests } = stubProviderWithErrors(
      [wrapped],
      OK_CHUNKS,
      {
        assistantReasoningField: "reasoning_content",
      },
    );

    await provider.sendMessage(toolCallHistory);

    expect(requests).toHaveLength(2);
    expect(requests[0].messages[0].reasoning_content).toBeUndefined();
    expect(requests[1].messages[0].reasoning_content).toBe("");
  });

  test("does not retry a 4xx that does not require reasoning_content round-trip", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("invalid api key")],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await expect(provider.sendMessage(toolCallHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not retry missing reasoning_content 500s", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "The reasoning_content in the thinking mode must be passed back to the API",
          500,
        ),
      ],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await expect(provider.sendMessage(toolCallHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe("unknown assistant reasoning field rejection fallback", () => {
  const thinkingHistory = [
    {
      role: "assistant" as const,
      content: [
        { type: "thinking" as const, thinking: "hidden chain", signature: "" },
        { type: "text" as const, text: "answer" },
      ],
    },
  ];

  test.each([
    [
      "a strict schema",
      "Additional properties are not allowed ('reasoning_content' was unexpected)",
    ],
    ["Groq", "property 'reasoning_content' is unsupported"],
  ])(
    "retries once without reasoning_content when %s rejects it",
    async (_upstream, message) => {
      const { provider, requests } = stubProviderWithErrors(
        [rejection(message)],
        OK_CHUNKS,
        { assistantReasoningField: "reasoning_content" },
      );

      const response = await provider.sendMessage(thinkingHistory);

      expect(requests).toHaveLength(2);
      const first = requests[0];
      const second = requests[1];
      expect(first.messages[0].reasoning_content).toBe("hidden chain");
      expect(second.messages[0].reasoning_content).toBeUndefined();
      expect(second.messages[0].content).toBe("answer");
      const text = response.content.find((b) => b.type === "text");
      expect(text?.text).toBe("ok");
    },
  );

  test("preserves assistant tool calls when stripping an unsupported reasoning_content", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("property 'reasoning_content' is unsupported")],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await provider.sendMessage([
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden chain", signature: "" },
          {
            type: "tool_use",
            id: "call_1",
            name: "lookup",
            input: { q: "x" },
          },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "found" },
        ],
      },
    ]);

    expect(requests).toHaveLength(2);
    const second = requests[1];
    const assistant = second.messages.find((m) => m.role === "assistant");
    expect(assistant?.reasoning_content).toBeUndefined();
    expect(assistant?.tool_calls?.[0]?.id).toBe("call_1");
    const toolCall = assistant?.tool_calls?.[0];
    assert(toolCall?.type === "function", "Expected a function tool call");
    expect(toolCall.function.name).toBe("lookup");
  });

  test("does not strip reasoning_content on a must-be-passed-back error", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "The reasoning_content in the thinking mode must be passed back to the API",
        ),
      ],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await expect(provider.sendMessage(thinkingHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(requests[0].messages[0].reasoning_content).toBe("hidden chain");
  });

  test("does not strip reasoning_content on a 429 output-token limit", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "Rate limit reached for model `qwen/qwen3-32b` in organization `org_x` on tokens per minute (TPM): Limit 1000, Requested 4000.",
          429,
        ),
      ],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await expect(provider.sendMessage(thinkingHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not strip reasoning_content on a 413 input-token limit", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "Request too large for model `qwen/qwen3-32b` in organization `org_x` on tokens per minute (TPM): Limit 7000, Requested 24936.",
          413,
        ),
      ],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await expect(provider.sendMessage(thinkingHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not retry unknown-field 500s", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "Additional properties are not allowed ('reasoning_content' was unexpected)",
          500,
        ),
      ],
      OK_CHUNKS,
      { assistantReasoningField: "reasoning_content" },
    );

    await expect(provider.sendMessage(thinkingHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe("OpenAIChatCompletionsProvider cache usage parsing", () => {
  test("maps prompt_tokens_details cache fields into usage", async () => {
    // prompt_tokens is the inclusive total; the cached subset surfaces as
    // cacheReadInputTokens and the written subset (GPT-5.6+
    // cache_write_tokens, billed at 1.25x input) as cacheCreationInputTokens.
    const { provider } = stubProvider([
      { choices: [{ delta: { content: "ok" } }] },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 2_006,
          completion_tokens: 300,
          prompt_tokens_details: {
            cached_tokens: 1_920,
            cache_write_tokens: 64,
          },
        },
      },
    ]);

    const response = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    expect(response.usage).toEqual({
      inputTokens: 2_006,
      outputTokens: 300,
      cacheReadInputTokens: 1_920,
      cacheCreationInputTokens: 64,
    });
  });

  test("omits cache fields when prompt_tokens_details is absent", async () => {
    const { provider } = stubProvider([
      { choices: [{ delta: { content: "ok" } }] },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      },
    ]);

    const response = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    expect(response.usage).not.toHaveProperty("cacheReadInputTokens");
    expect(response.usage).not.toHaveProperty("cacheCreationInputTokens");
  });
});

describe("OpenAIChatCompletionsProvider response model", () => {
  test("reports the model echoed back by the provider chunks", async () => {
    const { provider } = stubProvider([
      { choices: [{ delta: { content: "ok" } }], model: "server-model-xyz" },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
        model: "server-model-xyz",
      },
    ]);

    const response = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    expect(response.model).toBe("server-model-xyz");
  });

  test("falls back to the configured model when chunks omit `model`", async () => {
    // opencode/OpenRouter can stream a usage report with no `model` field.
    // The response must carry the configured model rather than an undefined
    // that crashes the downstream calibrator and violates the usage-event
    // NOT NULL constraint on `model`.
    const { provider } = stubProvider([
      { choices: [{ delta: { content: "ok" } }] },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      },
    ]);

    const response = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    expect(response.model).toBe("test-model");
  });
});

const capturedRequestSchema = z.object({
  messages: z.array(
    z.object({
      role: z.string(),
      tool_calls: z
        .array(
          z.looseObject({
            id: z.string(),
            extra_content: z
              .looseObject({
                google: z
                  .looseObject({ thought_signature: z.string().optional() })
                  .optional(),
              })
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
});

const unsignedToolHistory = [
  {
    role: "assistant" as const,
    content: [
      {
        type: "tool_use" as const,
        id: "call_1",
        name: "search",
        input: { q: "x" },
      },
    ],
  },
];

const signedToolHistory = [
  {
    role: "assistant" as const,
    content: [
      {
        type: "tool_use" as const,
        id: "call_1",
        name: "search",
        input: { q: "x" },
        providerMetadata: {
          gemini: { thoughtSignature: "signed-thought-1" },
        },
      },
    ],
  },
];

describe("OpenAIChatCompletionsProvider Gemini thought signature capture", () => {
  test("captures extra_content.google.thought_signature onto tool_use providerMetadata", async () => {
    const { provider } = stubProvider([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_signed",
                  type: "function",
                  function: { name: "file_read" },
                  extra_content: {
                    google: { thought_signature: "signed-thought-1" },
                  },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  function: { arguments: '{"path":"/tmp/test"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 8 },
      },
    ]);

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /tmp/test" }] },
    ]);

    expect(result.content).toEqual([
      {
        type: "tool_use",
        id: "call_signed",
        name: "file_read",
        input: { path: "/tmp/test" },
        providerMetadata: {
          gemini: { thoughtSignature: "signed-thought-1" },
        },
      },
    ]);
  });

  test("captures a thought signature that arrives after the tool call id", async () => {
    const { provider } = stubProvider([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_signed",
                  type: "function",
                  function: { name: "file_read", arguments: '{"path":"/a"}' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  extra_content: {
                    google: { thought_signature: "signed-thought-1" },
                  },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 3 },
      },
    ]);

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /a" }] },
    ]);

    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_signed",
      name: "file_read",
      input: { path: "/a" },
      providerMetadata: {
        gemini: { thoughtSignature: "signed-thought-1" },
      },
    });
  });

  test("does not attach providerMetadata when extra_content is absent", async () => {
    const { provider } = stubProvider([
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "search", arguments: '{"q":"x"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);

    const result = await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "search" }] },
    ]);

    expect(result.content[0]).toEqual({
      type: "tool_use",
      id: "call_1",
      name: "search",
      input: { q: "x" },
    });
  });
});

describe("OpenAIChatCompletionsProvider Gemini thought signature replay", () => {
  test("replays captured thought signatures as extra_content on Gemini 3 models", async () => {
    const { provider, requests } = stubProvider(OK_CHUNKS, {
      model: "gemini-3.7-flash",
    });

    await provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "Read /tmp/test" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_signed",
            name: "file_read",
            input: { path: "/tmp/test" },
            providerMetadata: {
              gemini: { thoughtSignature: "signed-thought-1" },
            },
          },
          {
            type: "tool_use",
            id: "call_unsigned",
            name: "file_read",
            input: { path: "/tmp/other" },
          },
        ],
      },
    ]);

    const params = capturedRequestSchema.parse(requests[0]);
    expect(params.messages[1].tool_calls).toEqual([
      {
        id: "call_signed",
        type: "function",
        function: {
          name: "file_read",
          arguments: JSON.stringify({ path: "/tmp/test" }),
        },
        extra_content: {
          google: { thought_signature: "signed-thought-1" },
        },
      },
      {
        id: "call_unsigned",
        type: "function",
        function: {
          name: "file_read",
          arguments: JSON.stringify({ path: "/tmp/other" }),
        },
      },
    ]);
  });

  test("adds Gemini 3 fallback thought signature to unsigned tool_use history", async () => {
    const { provider, requests } = stubProvider(OK_CHUNKS, {
      model: "gemini-3.7-flash",
    });

    await provider.sendMessage(unsignedToolHistory);

    const params = capturedRequestSchema.parse(requests[0]);
    expect(params.messages[0].tool_calls?.[0].extra_content).toEqual({
      google: {
        thought_signature: GEMINI_3_UNSIGNED_TOOL_CALL_THOUGHT_SIGNATURE,
      },
    });
  });

  test("does not add extra_content for unsigned history on non-Gemini-3 models", async () => {
    const { provider, requests } = stubProvider(OK_CHUNKS);

    await provider.sendMessage(unsignedToolHistory);

    const params = capturedRequestSchema.parse(requests[0]);
    expect(params.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
  });

  test("does not replay captured thought signatures onto non-Gemini OpenAI requests", async () => {
    const { provider, requests } = stubProvider(OK_CHUNKS, {
      model: "gpt-5.2",
    });

    await provider.sendMessage(signedToolHistory);

    const params = capturedRequestSchema.parse(requests[0]);
    expect(params.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
  });
});

describe("missing thought signature rejection fallback", () => {
  test("retries once with a dummy thought signature on unsigned tool_calls", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Invalid thought signature")],
      OK_CHUNKS,
    );

    const response = await provider.sendMessage(unsignedToolHistory);

    expect(requests).toHaveLength(2);
    const first = capturedRequestSchema.parse(requests[0]);
    const second = capturedRequestSchema.parse(requests[1]);
    expect(first.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
    expect(second.messages[0].tool_calls?.[0].extra_content).toEqual({
      google: {
        thought_signature: GEMINI_3_UNSIGNED_TOOL_CALL_THOUGHT_SIGNATURE,
      },
    });
    expect(response.content.find((b) => b.type === "text")).toEqual({
      type: "text",
      text: "ok",
    });
  });

  test("retries once for an OpenRouter-wrapped missing thought signature rejection", async () => {
    const wrapped = new OpenAI.APIError(
      400,
      {
        code: 400,
        message: "Provider returned error",
        metadata: {
          raw: "[invalid_request_error] Function call search in the 1. content block is missing a thought_signature",
          provider_name: "google",
        },
      },
      undefined,
      new Headers(),
    );
    expect(/thought_signature/i.test(wrapped.message)).toBe(false);

    const { provider, requests } = stubProviderWithErrors([wrapped], OK_CHUNKS);

    await provider.sendMessage(unsignedToolHistory);

    expect(requests).toHaveLength(2);
    expect(
      capturedRequestSchema.parse(requests[1]).messages[0].tool_calls?.[0]
        .extra_content?.google?.thought_signature,
    ).toBe(GEMINI_3_UNSIGNED_TOOL_CALL_THOUGHT_SIGNATURE);
  });

  test("retries a remapped model with the captured signature, not the dummy", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Invalid thought signature")],
      OK_CHUNKS,
      { model: "vertex-flash" },
    );

    await provider.sendMessage(signedToolHistory);

    expect(requests).toHaveLength(2);
    const first = capturedRequestSchema.parse(requests[0]);
    const second = capturedRequestSchema.parse(requests[1]);
    expect(first.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
    expect(second.messages[0].tool_calls?.[0].extra_content).toEqual({
      google: { thought_signature: "signed-thought-1" },
    });
  });

  test("does not retry when Gemini 3 tool_calls already carry a thought signature", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Invalid thought signature")],
      OK_CHUNKS,
      { model: "gemini-3.7-flash" },
    );

    await expect(provider.sendMessage(signedToolHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  test("does not retry thought-signature 500s", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Invalid thought signature", 500)],
      OK_CHUNKS,
    );

    await expect(provider.sendMessage(unsignedToolHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });
});

describe("unknown extra_content rejection fallback", () => {
  test("retries once without extra_content when a strict schema rejects it", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection(
          "Additional properties are not allowed ('extra_content' was unexpected)",
        ),
      ],
      OK_CHUNKS,
      { model: "gemini-3.7-flash" },
    );

    await provider.sendMessage(signedToolHistory);

    expect(requests).toHaveLength(2);
    const first = capturedRequestSchema.parse(requests[0]);
    const second = capturedRequestSchema.parse(requests[1]);
    expect(first.messages[0].tool_calls?.[0].extra_content).toEqual({
      google: { thought_signature: "signed-thought-1" },
    });
    expect(second.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
  });

  test("does not strip extra_content on a missing thought signature error", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [rejection("Invalid thought signature")],
      OK_CHUNKS,
      { model: "gemini-3.7-flash" },
    );

    await expect(provider.sendMessage(signedToolHistory)).rejects.toThrow();
    expect(requests).toHaveLength(1);
    expect(
      capturedRequestSchema.parse(requests[0]).messages[0].tool_calls?.[0]
        .extra_content,
    ).toEqual({
      google: { thought_signature: "signed-thought-1" },
    });
  });
});

describe("stacked openai-compatible fallback retries", () => {
  test("applies thought-signature backfill then extra_content strip when both 4xx", async () => {
    const { provider, requests } = stubProviderWithErrors(
      [
        rejection("Invalid thought signature"),
        rejection(
          "Additional properties are not allowed ('extra_content' was unexpected)",
        ),
      ],
      OK_CHUNKS,
    );

    const response = await provider.sendMessage(unsignedToolHistory);

    expect(requests).toHaveLength(3);
    const first = capturedRequestSchema.parse(requests[0]);
    const second = capturedRequestSchema.parse(requests[1]);
    const third = capturedRequestSchema.parse(requests[2]);
    expect(first.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
    expect(second.messages[0].tool_calls?.[0].extra_content).toEqual({
      google: {
        thought_signature: GEMINI_3_UNSIGNED_TOOL_CALL_THOUGHT_SIGNATURE,
      },
    });
    expect(third.messages[0].tool_calls?.[0].extra_content).toBeUndefined();
    expect(response.content.find((b) => b.type === "text")).toEqual({
      type: "text",
      text: "ok",
    });
  });
});

const BASH_TOOL = {
  name: "bash",
  description: "Run a shell command",
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string" },
      activity: { type: "string" },
      timeout_seconds: { type: "number" },
    },
  },
};

const INVOKE_XML = `<invoke name="bash">
<parameter name="command">cd /workspace/example && git status</parameter>
<parameter name="activity">Checking live repo state</parameter>
<parameter name="timeout_seconds">60</parameter>
</invoke>`;

function contentChunks(parts: string[], finishReason = "stop"): MockChunk[] {
  return [
    ...parts.map((content) => ({
      choices: [{ delta: { content } }],
    })),
    {
      choices: [{ delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    },
  ];
}

describe("OpenAIChatCompletionsProvider XML tool-call salvage", () => {
  test("converts streamed invoke XML into a tool_use block and holds it back from text_delta", async () => {
    const { provider, events } = stubProvider(
      contentChunks([
        "Let me actually run the check.\n\n",
        "<inv",
        `oke name="bash">\n`,
        `<parameter name="command">cd /workspace/example && git status</parameter>\n`,
        `<parameter name="activity">Checking live repo state</parameter>\n`,
        `<parameter name="timeout_seconds">60</parameter>\n`,
        "</invoke>",
      ]),
      { salvageXmlToolCalls: true },
    );

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "check the repo" }] }],
      {
        tools: [BASH_TOOL],
        onEvent: (e) => {
          events.push(e);
        },
      },
    );

    const textDeltas = events
      .filter((e) => e.type === "text_delta")
      .map((e) => e.text ?? "")
      .join("");
    expect(textDeltas).toBe("Let me actually run the check.\n\n");
    expect(textDeltas).not.toContain("<invoke");
    expect(textDeltas).not.toContain("<inv");

    const textBlock: { type: "text"; text: string } | undefined =
      response.content.find((b) => b.type === "text");
    expect(textBlock?.text).toBe("Let me actually run the check.");

    const toolUse = response.content.filter((b) => b.type === "tool_use");
    expect(toolUse).toEqual([
      {
        type: "tool_use",
        id: expect.stringMatching(/^call_/),
        name: "bash",
        input: {
          command: "cd /workspace/example && git status",
          activity: "Checking live repo state",
          timeout_seconds: 60,
        },
      },
    ]);
    expect(response.stopReason).toBe("tool_calls");
  });

  test("salvages invoke XML when parseThinkTags is enabled", async () => {
    const { provider } = stubProvider(contentChunks([`Okay.\n${INVOKE_XML}`]), {
      parseThinkTags: true,
      salvageXmlToolCalls: true,
    });

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { tools: [BASH_TOOL] },
    );

    expect(response.content.some((b) => b.type === "tool_use")).toBe(true);
    const textBlock: { type: "text"; text: string } | undefined =
      response.content.find((b) => b.type === "text");
    expect(textBlock?.text).toBe("Okay.");
  });

  test("leaves XML as text when native tool_calls are already present", async () => {
    const { provider } = stubProvider(
      [
        { choices: [{ delta: { content: `${INVOKE_XML}\n` } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_native",
                    function: {
                      name: "bash",
                      arguments: '{"command":"pwd"}',
                    },
                  },
                ],
              },
            },
          ],
        },
        {
          choices: [{ delta: {}, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        },
      ],
      { salvageXmlToolCalls: true },
    );

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { tools: [BASH_TOOL] },
    );

    const toolUse = response.content.filter((b) => b.type === "tool_use");
    expect(toolUse).toHaveLength(1);
    expect(toolUse[0]).toMatchObject({
      id: "call_native",
      name: "bash",
      input: { command: "pwd" },
    });
    const textBlock: { type: "text"; text: string } | undefined =
      response.content.find((b) => b.type === "text");
    expect(textBlock?.text).toContain("<invoke");
  });

  test("leaves XML as text when no tools were offered", async () => {
    const { provider, events } = stubProvider(contentChunks([INVOKE_XML]));

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      {
        onEvent: (e) => {
          events.push(e);
        },
      },
    );

    expect(response.content.some((b) => b.type === "tool_use")).toBe(false);
    expect(
      events
        .filter((e) => e.type === "text_delta")
        .map((e) => e.text ?? "")
        .join(""),
    ).toContain("<invoke");
  });

  test("leaves XML as text when tool_choice is none", async () => {
    const { provider } = stubProvider(contentChunks([INVOKE_XML]), {
      salvageXmlToolCalls: true,
    });

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      {
        tools: [BASH_TOOL],
        config: { tool_choice: { type: "none" } },
      },
    );

    expect(response.content.some((b) => b.type === "tool_use")).toBe(false);
    const textBlock: { type: "text"; text: string } | undefined =
      response.content.find((b) => b.type === "text");
    expect(textBlock?.text).toContain("<invoke");
  });

  test("leaves XML as text on non-DeepSeek models unless salvage is opted in", async () => {
    const { provider } = stubProvider(contentChunks([INVOKE_XML]));

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { tools: [BASH_TOOL] },
    );

    expect(response.content.some((b) => b.type === "tool_use")).toBe(false);
    const textBlock: { type: "text"; text: string } | undefined =
      response.content.find((b) => b.type === "text");
    expect(textBlock?.text).toContain("<invoke");
  });

  test("salvages by default when the model id is DeepSeek", async () => {
    const { provider } = stubProvider(contentChunks([INVOKE_XML]), {
      model: "accounts/fireworks/models/deepseek-v4-flash-0731",
    });

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { tools: [BASH_TOOL] },
    );

    expect(response.content.some((b) => b.type === "tool_use")).toBe(true);
  });

  test("does not salvage DeepSeek when salvageXmlToolCalls is false", async () => {
    const { provider } = stubProvider(contentChunks([INVOKE_XML]), {
      salvageXmlToolCalls: false,
      model: "accounts/fireworks/models/deepseek-v4-flash-0731",
    });

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { tools: [BASH_TOOL] },
    );

    expect(response.content.some((b) => b.type === "tool_use")).toBe(false);
    const textBlock: { type: "text"; text: string } | undefined =
      response.content.find((b) => b.type === "text");
    expect(textBlock?.text).toContain("<invoke");
  });
});

describe("OpenAIChatCompletionsProvider typed response content", () => {
  test("newer Mistral typed-block deltas join into text, not [object Object]", async () => {
    // Newer Mistral models stream `delta.content` as OpenAI content parts
    // where the spec says a string. The old path concatenated the array onto
    // the running text and every response read "[object Object]".
    const { provider, events } = stubProvider([
      {
        choices: [
          {
            delta: {
              content: [
                { type: "text", text: "hello " },
                { type: "text", text: "world" },
              ],
            },
          },
        ],
      },
      {
        choices: [{ delta: { content: [{ type: "text", text: "!" }] } }],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { onEvent: (e) => events.push(e) },
    );

    const deltas = events.filter((e) => e.type === "text_delta");
    expect(deltas.map((d) => d.text)).toEqual(["hello world", "!"]);
    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    expect(text).toBe("hello world!");
  });

  test("a string delta is passed through untouched and mixed shapes compose", async () => {
    const { provider, events } = stubProvider([
      { choices: [{ delta: { content: "plain " } }] },
      {
        choices: [{ delta: { content: [{ type: "text", text: "typed" }] } }],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { onEvent: (e) => events.push(e) },
    );

    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    expect(text).toBe("plain typed");
  });

  test("a typed block with no text contributes nothing, not its JSON", async () => {
    const { provider, events } = stubProvider([
      {
        choices: [
          {
            delta: {
              content: [
                { type: "other_kind", payload: { nested: true } },
                { type: "text", text: "visible" },
              ],
            },
          },
        ],
      },
      {
        choices: [{ delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
    ]);

    const response = await provider.sendMessage(
      [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      { onEvent: (e) => events.push(e) },
    );

    const text = response.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    expect(text).toBe("visible");
    expect(text).not.toContain("object");
  });
});

// Together's server-side renderer error for MiniMax M3, verbatim.
const CHAT_TEMPLATE_400 =
  "Failed to apply chat template: invalid operation: object is not callable (in chat:22)";

// Fireworks' renderer error for DeepSeek, verbatim.
const FIREWORKS_STR_JOIN_400 =
  "sequence item 0: expected str instance, list found";

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("chat-template rejection flatten fallback", () => {
  test("retries once with flattened string content when the chat template rejects a text-only content-parts array", async () => {
    // GIVEN an endpoint whose chat template 400s on structured message content
    const { provider, requests } = stubProviderWithErrors([
      rejection(CHAT_TEMPLATE_400),
    ]);

    // WHEN a multi-block user message of purely textual parts is sent
    const response = await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "first paragraph" },
          { type: "text", text: "second paragraph" },
        ],
      },
    ]);

    // THEN the first request carried a content-parts array
    expect(requests).toHaveLength(2);
    const first = z
      .looseObject({
        messages: z.array(z.looseObject({ content: z.unknown() })),
      })
      .parse(requests[0]);
    expect(Array.isArray(first.messages[0].content)).toBe(true);

    // AND the retry flattened it to a plain string keeping all the text
    const second = z
      .looseObject({
        messages: z.array(z.looseObject({ content: z.unknown() })),
      })
      .parse(requests[1]);
    const flattened = second.messages[0].content;
    expect(flattened).toBe("first paragraph\n\nsecond paragraph");

    // AND the retry succeeded
    const text = z
      .looseObject({ type: z.literal("text"), text: z.string() })
      .optional()
      .parse(response.content.find((b) => b.type === "text"));
    expect(text?.text).toBe("ok");
  });

  test("retries with flattened content on Fireworks' str-join template error", async () => {
    const { provider, requests } = stubProviderWithErrors([
      rejection(FIREWORKS_STR_JOIN_400),
    ]);

    await provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "[Image: a cat]" },
          { type: "text", text: "what is this?" },
        ],
      },
    ]);

    expect(requests).toHaveLength(2);
    const retry = z
      .looseObject({
        messages: z.array(z.looseObject({ content: z.unknown() })),
      })
      .parse(requests[1]);
    expect(retry.messages[0].content).toBe("[Image: a cat]\n\nwhat is this?");
  });

  test("does not retry when a content-parts array carries media (never silently drop an image)", async () => {
    // GIVEN an endpoint whose chat template 400s on structured message content
    const { provider, requests } = stubProviderWithErrors([
      rejection(CHAT_TEMPLATE_400),
    ]);

    // WHEN a multi-block user message with an image part is sent
    const promise = provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "what is in this image?" },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: TINY_PNG,
            },
          },
        ],
      },
    ]);

    // THEN the error propagates with no retry, so downstream classification
    // can surface the capability mismatch instead of answering without the image
    await expect(promise).rejects.toBeInstanceOf(ProviderError);
    expect(requests).toHaveLength(1);
  });

  test("does not retry when the messages are already plain strings", async () => {
    // GIVEN a chat-template 400 on a request whose content is already a
    // plain string (flattening would change nothing, so retrying is futile)
    const { provider, requests } = stubProviderWithErrors([
      rejection(CHAT_TEMPLATE_400),
    ]);

    // WHEN a single-text-block user message is sent
    const promise = provider.sendMessage([
      { role: "user", content: [{ type: "text", text: "hi" }] },
    ]);

    // THEN the error propagates as a ProviderError with no retry attempt
    await expect(promise).rejects.toBeInstanceOf(ProviderError);
    expect(requests).toHaveLength(1);
  });

  test("does not retry on 5xx even when the message mentions the chat template", async () => {
    // GIVEN a 500 whose body happens to mention the chat template (a server
    // fault, not a request-shape rejection)
    const { provider, requests } = stubProviderWithErrors([
      rejection(CHAT_TEMPLATE_400, 500),
    ]);

    // WHEN a multi-block user message is sent
    const promise = provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    ]);

    // THEN the error propagates with no retry attempt
    await expect(promise).rejects.toBeInstanceOf(ProviderError);
    expect(requests).toHaveLength(1);
  });

  test("surfaces the retry's error when the flattened request also fails", async () => {
    // GIVEN an endpoint that rejects both the structured and the flattened shape
    const { provider, requests } = stubProviderWithErrors([
      rejection(CHAT_TEMPLATE_400),
      rejection(CHAT_TEMPLATE_400),
    ]);

    // WHEN a multi-block user message is sent
    const promise = provider.sendMessage([
      {
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      },
    ]);

    // THEN the failure propagates after exactly one retry
    await expect(promise).rejects.toBeInstanceOf(ProviderError);
    expect(requests).toHaveLength(2);
  });
});

function providerThatThrows(error: unknown): OpenAIChatCompletionsProvider {
  const provider = recordRequests(
    new OpenAIChatCompletionsProvider("test-key", "test-model", {
      baseURL: "http://127.0.0.1:1/v1",
      providerName: "openai-compatible",
      providerLabel: "OpenAI-compatible",
    }),
  );
  Object.assign(provider["client"].chat.completions, {
    create: async () => {
      throw error;
    },
  });
  return provider;
}

describe("connection-error wrapping", () => {
  test("wraps APIConnectionError with reason network_error and the original as cause", async () => {
    const cause = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const sdkError = new OpenAI.APIConnectionError({ cause });
    const thrown = await providerThatThrows(sdkError)
      .sendMessage([{ role: "user", content: [{ type: "text", text: "hi" }] }])
      .then(
        () => null,
        (e: unknown) => e,
      );
    assert(thrown instanceof ProviderError, "Expected ProviderError");
    const providerError = thrown;
    expect(providerError.reason).toBe("network_error");
    expect(providerError.statusCode).toBeUndefined();
    expect(providerError.cause).toBe(sdkError);
  });
});

function buildApiError(
  status: number,
  body: Record<string, unknown>,
): InstanceType<typeof OpenAI.APIError> {
  return new OpenAI.APIError(status, body, undefined, new Headers());
}

describe("detectVisionNotSupported", () => {
  test("detects OpenRouter 'No endpoints found that support image input'", () => {
    const err = buildApiError(404, {
      error: {
        message: "No endpoints found that support image input",
        code: 404,
      },
    });
    expect(detectVisionNotSupported(err)).toBe(true);
  });

  test("detects 'does not support image' phrasing", () => {
    const err = buildApiError(400, {
      error: {
        message: "This model does not support image input",
      },
    });
    expect(detectVisionNotSupported(err)).toBe(true);
  });

  test("detects 'image input is not supported'", () => {
    const err = buildApiError(400, {
      error: {
        message: "image input is not supported for this model",
      },
    });
    expect(detectVisionNotSupported(err)).toBe(true);
  });

  test("detects 'vision is not supported'", () => {
    const err = buildApiError(400, {
      error: {
        message: "Vision is not supported by this model",
      },
    });
    expect(detectVisionNotSupported(err)).toBe(true);
  });

  test("returns false for unrelated errors", () => {
    const err = buildApiError(429, {
      error: {
        message: "Rate limit exceeded",
      },
    });
    expect(detectVisionNotSupported(err)).toBe(false);
  });

  test("returns false for context overflow", () => {
    const err = buildApiError(400, {
      error: {
        code: "context_length_exceeded",
        message: "This model's maximum context length is 128000 tokens",
      },
    });
    expect(detectVisionNotSupported(err)).toBe(false);
  });
});

const TOOLS: ToolDefinition[] = [
  {
    name: "bash",
    description: "Run a shell command",
    input_schema: { type: "object", properties: {} },
  },
];

const USER_MESSAGE: Message[] = [
  { role: "user", content: [{ type: "text", text: "hi" }] },
];

function stubChatProvider(
  options?: OpenAIChatCompletionsProviderOptions,
  model = "test-model",
) {
  const provider = recordRequests(
    new OpenAIChatCompletionsProvider("test-key", model, options),
  );
  return { provider, ...stubCreate(provider) };
}
describe("isThinkingEnabledOnWire", () => {
  test("detects flat reasoning_effort and nested reasoning flags", () => {
    expect(isThinkingEnabledOnWire({})).toBe(false);
    expect(isThinkingEnabledOnWire({ reasoning_effort: "none" })).toBe(false);
    expect(isThinkingEnabledOnWire({ reasoning_effort: "high" })).toBe(true);
    expect(isThinkingEnabledOnWire({ reasoning: { effort: "none" } })).toBe(
      false,
    );
    expect(isThinkingEnabledOnWire({ reasoning: { effort: "medium" } })).toBe(
      true,
    );
    expect(isThinkingEnabledOnWire({ reasoning: { enabled: true } })).toBe(
      true,
    );
  });
});

describe("mapNeutralToolChoice (chat-completions wire format)", () => {
  // Each neutral tool_choice variant maps to its OpenAI-compatible form.
  test("maps the Anthropic-shaped union to OpenAI's tool_choice values", () => {
    // GIVEN the neutral (Anthropic-shaped) tool_choice union
    // WHEN each variant is mapped to the chat-completions wire format
    // THEN it produces the OpenAI-compatible value
    expect(mapNeutralToolChoice({ type: "auto" })).toBe("auto");
    expect(mapNeutralToolChoice({ type: "any" })).toBe("required");
    expect(mapNeutralToolChoice({ type: "none" })).toBe("none");
    expect(mapNeutralToolChoice({ type: "tool", name: "bash" })).toEqual({
      type: "function",
      function: { name: "bash" },
    });
  });

  // Unmappable input yields undefined so the request omits tool_choice.
  test("returns undefined for absent or unrecognized values", () => {
    // GIVEN values that don't describe a valid tool_choice
    // WHEN they are mapped
    // THEN the mapper returns undefined (request falls back to the API default)
    expect(mapNeutralToolChoice(undefined)).toBeUndefined();
    expect(mapNeutralToolChoice(null)).toBeUndefined();
    expect(mapNeutralToolChoice("none")).toBeUndefined();
    expect(mapNeutralToolChoice({ type: "bogus" })).toBeUndefined();
    // AND a forced tool with no name can't be expressed
    expect(mapNeutralToolChoice({ type: "tool" })).toBeUndefined();
  });
});

describe("OpenAIChatCompletionsProvider tool_choice wiring", () => {
  // A `{ type: "none" }` config forces a text-only answer on the wire.
  test("forwards config.tool_choice on the wire when tools are present", async () => {
    // GIVEN a provider with a stubbed SDK client
    const { provider, requests } = stubChatProvider();

    // WHEN sendMessage is called with tools and tool_choice `{ type: "none" }`
    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "none" } },
    });

    // THEN the outgoing request carries `tool_choice: "none"`
    expect(requests).toHaveLength(1);
    expect(requests[0].tool_choice).toBe("none");
    expect(requests[0].tools).toBeDefined();
  });

  // A `{ type: "tool", name }` config forces that specific tool call.
  test("maps a forced tool choice to the named-function wire shape", async () => {
    // GIVEN a provider with a stubbed SDK client
    const { provider, requests } = stubChatProvider();

    // WHEN sendMessage is called with a forced tool choice
    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "tool", name: "bash" } },
    });

    // THEN the request carries the OpenAI named-function shape
    expect(requests[0].tool_choice).toEqual({
      type: "function",
      function: { name: "bash" },
    });
  });

  // tool_choice is only meaningful alongside tools, so it is dropped.
  test("omits tool_choice when no tools are supplied", async () => {
    // GIVEN a provider with a stubbed SDK client
    const { provider, requests } = stubChatProvider();

    // WHEN sendMessage is called with a tool_choice but no tools
    await provider.sendMessage(USER_MESSAGE, {
      config: { tool_choice: { type: "none" } },
    });

    // THEN the request omits both tools and tool_choice
    expect(requests[0].tools).toBeUndefined();
    expect(requests[0].tool_choice).toBeUndefined();
  });

  // `"auto"` is the chat-completions default when tools are present. Sending it
  // alongside reasoning_effort 400s DeepSeek thinking mode, so it is omitted.
  test("omits redundant tool_choice auto when thinking is on the wire", async () => {
    const { provider, requests } = stubChatProvider();

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "auto" }, effort: "high" },
    });

    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[0].tool_choice).toBeUndefined();
    expect(requests[0].tools).toBeDefined();
  });

  test("omits redundant tool_choice auto when nested reasoning.enabled is set", async () => {
    const { provider, requests } = stubChatProvider({
      extraCreateParams: { reasoning: { enabled: true } },
    });

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "auto" } },
    });

    expect(requests[0].tool_choice).toBeUndefined();
  });

  test("forwards tool_choice auto when thinking is off", async () => {
    const { provider, requests } = stubChatProvider();

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "auto" } },
    });

    expect(requests[0].tool_choice).toBe("auto");
  });

  // Catalog providers (Fireworks, Together) honor `none` with thinking.
  test("forwards tool_choice none with thinking when omitToolChoiceWhenReasoning is off", async () => {
    const { provider, requests } = stubChatProvider();

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "none" }, effort: "high" },
    });

    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[0].tool_choice).toBe("none");
  });

  test("forwards a forced tool_choice with thinking when omitToolChoiceWhenReasoning is off", async () => {
    const { provider, requests } = stubChatProvider();

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "tool", name: "bash" }, effort: "high" },
    });

    expect(requests[0].tool_choice).toEqual({
      type: "function",
      function: { name: "bash" },
    });
  });

  test("omits a forced tool choice for OpenRouter Kimi K2.6 with thinking", async () => {
    const { provider, requests } = stubChatProvider(
      { providerName: "openrouter" },
      "moonshotai/kimi-k2.6-20260420",
    );

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "tool", name: "bash" }, effort: "high" },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[0].tool_choice).toBeUndefined();
  });

  test("omits required for OpenRouter Kimi K2.6 with thinking", async () => {
    const { provider, requests } = stubChatProvider(
      { providerName: "openrouter" },
      "moonshotai/kimi-k2.6-20260420",
    );

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "any" }, effort: "high" },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[0].tool_choice).toBeUndefined();
  });

  test("keeps tool_choice none for OpenRouter Kimi K2.6 with thinking", async () => {
    const { provider, requests } = stubChatProvider(
      { providerName: "openrouter" },
      "moonshotai/kimi-k2.6-20260420",
    );

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "none" }, effort: "high" },
    });

    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[0].tool_choice).toBe("none");
  });

  test("keeps a forced tool choice for OpenRouter Kimi K2.6 when thinking is off", async () => {
    const { provider, requests } = stubChatProvider(
      { providerName: "openrouter" },
      "moonshotai/kimi-k2.6-20260420",
    );

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "tool", name: "bash" } },
    });

    expect(requests[0].tool_choice).toEqual({
      type: "function",
      function: { name: "bash" },
    });
  });

  test("keeps a forced tool choice for Vercel Kimi K2.6 with thinking", async () => {
    const { provider, requests } = stubChatProvider(
      { providerName: "vercel-ai-gateway" },
      "moonshotai/kimi-k2.6",
    );

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "tool", name: "bash" }, effort: "high" },
    });

    expect(requests[0].tool_choice).toEqual({
      type: "function",
      function: { name: "bash" },
    });
  });

  test("omits every tool_choice in thinking mode when omitToolChoiceWhenReasoning is on", async () => {
    const { provider, requests } = stubChatProvider({
      omitToolChoiceWhenReasoning: true,
    });

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "none" }, effort: "high" },
    });
    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "tool", name: "bash" }, effort: "high" },
    });

    expect(requests[0].reasoning_effort).toBe("high");
    expect(requests[0].tool_choice).toBeUndefined();
    expect(requests[1].tool_choice).toBeUndefined();
  });

  test("still forwards tool_choice when omitToolChoiceWhenReasoning is on but thinking is off", async () => {
    const { provider, requests } = stubChatProvider({
      omitToolChoiceWhenReasoning: true,
    });

    await provider.sendMessage(USER_MESSAGE, {
      tools: TOOLS,
      config: { tool_choice: { type: "none" } },
    });

    expect(requests[0].reasoning_effort).toBeUndefined();
    expect(requests[0].tool_choice).toBe("none");
  });
});
