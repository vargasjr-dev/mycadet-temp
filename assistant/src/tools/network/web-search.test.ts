import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import pino from "pino";
import { z } from "zod";

import { fetchMock } from "../../__tests__/helpers/fetch-mock.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import { FireworksProvider } from "../../providers/fireworks/client.js";
import { GeminiProvider } from "../../providers/gemini/client.js";
import { OpenAIChatCompletionsProvider } from "../../providers/openai/chat-completions-provider.js";
import { OpenAIResponsesProvider } from "../../providers/openai/responses-provider.js";
import type { ContentBlock, Message } from "../../providers/types.js";
import { credentialKey } from "../../security/credential-key.js";
import { isPlainObject } from "../../util/object.js";
import { ToolDefinition } from "../tool-types.js";
import { WEB_SEARCH_BACKEND_FAILURE_MESSAGE } from "./web-search-error.js";

// The REAL secure-keys module pinned to a live memory backend; tests seed the
// credential key for whichever provider they exercise.
const secureKeys = useMemorySecureKeyMap();
function setKey(provider: string, value: string | undefined): void {
  if (value === undefined) {
    secureKeys.delete(credentialKey(provider, "api_key"));
  } else {
    secureKeys.set(credentialKey(provider, "api_key"), value);
  }
}
/**
 * Seed the web-search service into the workspace config. Pass `undefined`
 * for mode to write a post-migration-132 config carrying only `provider`.
 */
function seedWebSearch(
  mode: string | undefined,
  provider: string,
  apiBase?: string,
): void {
  const entry: Record<string, string> =
    mode === undefined ? { provider } : { mode, provider };
  if (apiBase !== undefined) {
    entry.apiBase = apiBase;
  }
  setConfig("services", {
    "web-search": entry,
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

/** A conversation with web search blocks in history (as Anthropic would produce). */
function webSearchConversation(): Message[] {
  return [
    userMsg("Search for something"),
    {
      role: "assistant",
      content: [
        {
          type: "server_tool_use",
          id: "stu_abc123",
          name: "web_search",
          input: { query: "test query" },
        } satisfies ContentBlock,
        {
          type: "text",
          text: "Here are the results.",
        } satisfies ContentBlock,
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "web_search_tool_result",
          tool_use_id: "stu_abc123",
          content: [
            {
              type: "web_search_result",
              url: "https://example.com",
              title: "Example",
              encrypted_content: "enc_abc",
            },
          ],
        } satisfies ContentBlock,
      ],
    },
    userMsg("Thanks, now do something else"),
  ];
}

/** A message containing only a web_search_tool_result block (edge case). */
function webSearchResultOnlyMessage(): Message[] {
  return [
    userMsg("Search for something"),
    {
      role: "assistant",
      content: [
        {
          type: "server_tool_use",
          id: "stu_only",
          name: "web_search",
          input: { query: "lonely query" },
        } satisfies ContentBlock,
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "web_search_tool_result",
          tool_use_id: "stu_only",
          content: [
            {
              type: "web_search_result",
              url: "https://example.com",
              title: "Example",
              encrypted_content: "enc_xyz",
            },
          ],
        } satisfies ContentBlock,
      ],
    },
  ];
}

const sampleTools: ToolDefinition[] = [
  {
    name: "file_read",
    description: "Read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    name: "web_search",
    description: "Search the web",
    input_schema: {
      type: "object",
      properties: { query: { type: "string" } },
    },
  },
];

// ---------------------------------------------------------------------------
// Mock OpenAI SDK
// ---------------------------------------------------------------------------

interface TextPart {
  type: string;
  text?: string;
}
interface CapturedResponsesParams {
  input: Array<{ type: string; role?: string; content?: TextPart[] }>;
  tools?: Record<string, unknown>[];
}
interface CapturedChatParams {
  messages: Array<{
    role: string;
    content?: string | TextPart[] | null;
    tool_calls?: unknown[];
  }>;
  tools?: Array<{
    type: string;
    function: { name: string; description?: string };
  }>;
}

let lastOpenAIResponsesParams: CapturedResponsesParams | null = null;
let lastOpenAIChatParams: CapturedChatParams | null = null;

mock.module("openai", () => {
  class FakeAPIError extends Error {
    status: number;
    headers: Record<string, string>;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.headers = {};
      this.name = "APIError";
    }
  }

  return {
    default: class MockOpenAI {
      static APIError = FakeAPIError;
      constructor(_args: Record<string, unknown>) {}
      chat = {
        completions: {
          create: (params: CapturedChatParams) => {
            lastOpenAIChatParams = JSON.parse(JSON.stringify(params));
            return (async function* () {
              yield {
                choices: [
                  {
                    delta: { content: "OK" },
                    finish_reason: "stop",
                  },
                ],
                usage: { prompt_tokens: 10, completion_tokens: 5 },
                model: "gpt-4o",
              };
            })();
          },
        },
      };
      responses = {
        create: async (params: CapturedResponsesParams) => {
          lastOpenAIResponsesParams = JSON.parse(JSON.stringify(params));
          return (async function* () {
            yield {
              type: "response.output_text.delta",
              delta: "OK",
            };
            yield {
              type: "response.completed",
              response: {
                model: "gpt-4o",
                status: "completed",
                usage: {
                  input_tokens: 10,
                  output_tokens: 5,
                },
              },
            };
          })();
        },
      };
    },
  };
});

// ---------------------------------------------------------------------------
// Mock Gemini SDK
// ---------------------------------------------------------------------------

interface CapturedGeminiParams {
  contents: Array<{
    role: string;
    parts: Array<{ text?: string; functionCall?: unknown }>;
  }>;
}

let lastGeminiParams: CapturedGeminiParams | null = null;

mock.module("@google/genai", () => {
  class FakeApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = "ApiError";
    }
  }

  return {
    ApiError: FakeApiError,
    GoogleGenAI: class MockGoogleGenAI {
      constructor(_args: Record<string, unknown>) {}
      models = {
        generateContentStream: (params: CapturedGeminiParams) => {
          lastGeminiParams = JSON.parse(JSON.stringify(params));
          return (async function* () {
            yield {
              text: "OK",
              candidates: [{ finishReason: "STOP" }],
              usageMetadata: {
                promptTokenCount: 10,
                candidatesTokenCount: 5,
              },
              modelVersion: "gemini-2.0-flash",
            };
          })();
        },
      };
    },
  };
});

const capturedWarnLogs: Record<string, unknown>[] = [];

// Capture structured backend warnings only from the web search logger.
const logger = await import("../../util/logger.js");
const getLogger = logger.getLogger;
const searchLogger = pino({ enabled: false });
searchLogger.warn = (fields: unknown) => {
  if (isPlainObject(fields)) {
    capturedWarnLogs.push(fields);
  }
};
const loggerSpy = spyOn(logger, "getLogger").mockImplementation((name) =>
  name === "web-search" ? searchLogger : getLogger(name),
);
const { webSearchTool } = await import("./web-search.js");
loggerSpy.mockRestore();

describe("web_search tool", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    seedWebSearch("your-own", "perplexity");
    setKey("brave", undefined);
    setKey("perplexity", undefined);
    setKey("tavily", undefined);
    setKey("firecrawl", undefined);
    setKey("keenable", undefined);
    setKey("fastcrw", undefined);
    setKey("searxng", undefined);
    setKey("tinyfish", undefined);
    setKey("exa", undefined);
    setKey("serply", undefined);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // Return type is `any` so assertions can poke at provider-specific
  // metadata shapes without narrowing at every site.
  function execute(input: Record<string, unknown>, context: any = {}): any {
    return webSearchTool.execute(input, context);
  }

  // ---- Input validation ---------------------------------------------------

  test("rejects missing query", async () => {
    const result = await execute({});
    expect(result.isError).toBe(true);
    expect(result.content).toContain("query is required");
  });

  test("rejects non-string query", async () => {
    const result = await execute({ query: 42 });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("query is required");
  });

  // ---- No API key configured ----------------------------------------------

  test("returns error when no API key is available", async () => {
    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No web search API key configured");
  });

  test("provider native with a BYOK key uses the key", async () => {
    seedWebSearch(undefined, "inference-provider-native");
    setKey("perplexity", "pplx-test-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "BYOK answer" } }],
            citations: ["https://example.com"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "native fallback query" });

    expect(result.isError).toBe(false);
    expect(result.content).toContain("BYOK answer");
  });

  test("provider native with no keys reports the no-key error", async () => {
    seedWebSearch(undefined, "inference-provider-native");

    const result = await execute({ query: "no key native query" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("No web search API key configured");
  });

  // ---- Perplexity provider ------------------------------------------------

  test("executes Perplexity search successfully", async () => {
    setKey("perplexity", "pplx-test-key");
    globalThis.fetch = fetchMock(
      async (_input: RequestInfo | URL, _init?: RequestInit) => {
        return new Response(
          JSON.stringify({
            choices: [
              { message: { content: "Perplexity answer about TypeScript" } },
            ],
            citations: ["https://typescriptlang.org", "https://example.com/ts"],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({ query: "what is TypeScript" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Perplexity answer about TypeScript");
    expect(result.content).toContain("Sources:");
    expect(result.content).toContain("typescriptlang.org");
  });

  test("Perplexity sends correct request format", async () => {
    setKey("perplexity", "pplx-test-key");
    let capturedUrl = "";
    let capturedBody: any = null;
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body));
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: "answer" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    await execute({ query: "test query" });
    expect(capturedUrl).toContain("perplexity.ai");
    expect(capturedBody.model).toBe("sonar");
    expect(capturedBody.messages[0].content).toBe("test query");
    expect(capturedHeaders.get("authorization")).toBe("Bearer pplx-test-key");
  });

  test("Perplexity returns no results message when response is empty", async () => {
    setKey("perplexity", "pplx-test-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(JSON.stringify({ choices: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await execute({ query: "obscure query" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("No results found");
  });

  test("Perplexity handles 401/403 auth errors", async () => {
    setKey("perplexity", "bad-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response("Unauthorized", { status: 401 });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Invalid or expired Perplexity API key");
  });

  test("Perplexity handles 429 rate limit after max retries", async () => {
    setKey("perplexity", "pplx-key");
    let callCount = 0;
    globalThis.fetch = fetchMock(async () => {
      callCount++;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "retry-after": "0.01" },
      });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    // Post-retry rate limits surface the friendly recoverable copy (ATL-727).
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    // 1 initial + 3 retries = 4 calls
    expect(callCount).toBe(4);
  });

  test("Perplexity handles generic server error", async () => {
    setKey("perplexity", "pplx-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response("Internal Server Error", { status: 500 });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    // 5xx is a backend failure -> friendly recoverable copy, no raw status.
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(result.content).not.toContain("500");
  });

  // ---- Brave provider -----------------------------------------------------

  test("executes Brave search successfully", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-test-key");
    globalThis.fetch = fetchMock(async (_input: RequestInfo | URL) => {
      return new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "Result 1",
                url: "https://example.com/1",
                description: "First result",
                age: "2 days ago",
              },
              {
                title: "Result 2",
                url: "https://example.com/2",
                description: "Second result",
                extra_snippets: ["Extra info"],
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test search" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Result 1");
    expect(result.content).toContain("https://example.com/1");
    expect(result.content).toContain("2 days ago");
    expect(result.content).toContain("Result 2");
    expect(result.content).toContain("Extra info");
  });

  test("Brave sends correct query parameters", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ web: { results: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await execute({
      query: "test query",
      count: 5,
      offset: 2,
      freshness: "pw",
    });
    const parsed = new URL(capturedUrl);
    expect(parsed.searchParams.get("q")).toBe("test query");
    expect(parsed.searchParams.get("count")).toBe("5");
    expect(parsed.searchParams.get("offset")).toBe("2");
    expect(parsed.searchParams.get("freshness")).toBe("pw");
  });

  test("Brave clamps count and offset", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ web: { results: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await execute({ query: "test", count: 100, offset: 50 });
    const parsed = new URL(capturedUrl);
    expect(parsed.searchParams.get("count")).toBe("20");
    expect(parsed.searchParams.get("offset")).toBe("9");
  });

  test("Brave skips invalid freshness values", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ web: { results: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await execute({ query: "test", freshness: "invalid" });
    const parsed = new URL(capturedUrl);
    expect(parsed.searchParams.has("freshness")).toBe(false);
  });

  test("Brave handles empty results", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(JSON.stringify({ web: { results: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await execute({ query: "no results for this" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("No results found");
  });

  test("Brave handles 401 auth error", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "bad-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response("Forbidden", { status: 403 });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Invalid or expired Brave Search API key");
  });

  test("Brave handles 429 rate limit with Retry-After header", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-key");
    let callCount = 0;
    globalThis.fetch = fetchMock(async () => {
      callCount++;
      if (callCount <= 3) {
        return new Response("Rate Limited", {
          status: 429,
          headers: { "retry-after": "0.01" },
        });
      }
      return new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: "Success",
                url: "https://example.com",
                description: "Got it",
              },
            ],
          },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Success");
    expect(callCount).toBe(4);
  });

  test("your-own mode keeps direct Brave BYOK behavior unchanged", async () => {
    seedWebSearch("your-own", "brave");
    setKey("brave", "brave-direct-key");
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = fetchMock(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ web: { results: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const result = await execute({ query: "direct query" });

    expect(result.isError).toBe(false);
    expect(capturedHeaders!.get("X-Subscription-Token")).toBe(
      "brave-direct-key",
    );
  });

  // ---- Tavily provider ----------------------------------------------------

  test("executes Tavily search successfully", async () => {
    seedWebSearch("your-own", "tavily");
    setKey("tavily", "tvly-test-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Tavily Result 1",
              url: "https://example.com/tavily-1",
              content: "First Tavily result",
              score: 0.91,
            },
            {
              title: "Tavily Result 2",
              url: "https://example.com/tavily-2",
              content: "Second Tavily result",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "what is TypeScript" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Tavily Result 1");
    expect(result.content).toContain("https://example.com/tavily-1");
    expect(result.content).toContain("Score: 0.910");
  });

  test("Tavily sends correct request format", async () => {
    seedWebSearch("your-own", "tavily");
    setKey("tavily", "tvly-test-key");
    let capturedUrl = "";
    let capturedBody: any = null;
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body));
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    await execute({ query: "test query", count: 50, freshness: "pm" });
    expect(capturedUrl).toContain("api.tavily.com/search");
    expect(capturedBody.query).toBe("test query");
    expect(capturedBody.search_depth).toBe("advanced");
    expect(capturedBody.max_results).toBe(20);
    expect(capturedBody.time_range).toBe("month");
    expect(capturedHeaders.get("authorization")).toBe("Bearer tvly-test-key");
  });

  test("Tavily skips invalid freshness values", async () => {
    seedWebSearch("your-own", "tavily");
    setKey("tavily", "tvly-key");
    let capturedBody: any = null;
    globalThis.fetch = fetchMock(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    await execute({ query: "test", freshness: "invalid" });
    expect(capturedBody.time_range).toBeUndefined();
  });

  test("Tavily returns no results message when response is empty", async () => {
    seedWebSearch("your-own", "tavily");
    setKey("tavily", "tvly-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await execute({ query: "obscure query" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("No results found");
  });

  test.each([401, 403])("Tavily handles %d auth error", async (status) => {
    seedWebSearch("your-own", "tavily");
    setKey("tavily", "bad-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response("Auth error", { status });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Invalid or expired Tavily API key");
  });

  test("Tavily handles 429 rate limit after max retries", async () => {
    seedWebSearch("your-own", "tavily");
    setKey("tavily", "tvly-key");
    let callCount = 0;
    globalThis.fetch = fetchMock(async () => {
      callCount++;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "retry-after": "0.01" },
      });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    // Post-retry rate limits surface the friendly recoverable copy (ATL-727).
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(callCount).toBe(4);
  });

  // ---- Keenable provider (keyless by default) -----------------------------

  test("executes Keenable search keyless (no key configured)", async () => {
    seedWebSearch("your-own", "keenable");
    // No key set — keyless must still run instead of erroring on a missing key.
    let capturedUrl = "";
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Keenable Result 1",
                url: "https://example.com/keenable-1",
                description: "",
                snippet: "First Keenable result",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({ query: "what is RAG" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("api.keenable.ai/v1/search/public");
    expect(capturedHeaders.get("x-api-key")).toBeNull();
    expect(capturedHeaders.get("x-keenable-title")).toBe("Cadet");
    expect(result.content).toContain("Keenable Result 1");
    expect(result.content).toContain("https://example.com/keenable-1");
  });

  test("Keenable reads the page text from snippet, capped", async () => {
    seedWebSearch("your-own", "keenable");
    globalThis.fetch = fetchMock(async () => {
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Wrapped",
              url: "https://example.com/wrapped",
              description: "",
              snippet: "line one\n\nline two",
            },
            {
              title: "Long",
              url: "https://example.com/long",
              description: "",
              snippet: "word ".repeat(400),
            },
            {
              title: "Meta only",
              url: "https://example.com/meta",
              description: "only a meta description",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test" });
    expect(result.content).toContain("line one line two");
    expect(result.content).toContain("only a meta description");
    const longLine = String(result.content)
      .split("\n")
      .find((line) => line.trim().startsWith("word"));
    expect(longLine?.trim().length).toBeLessThanOrEqual(500);
    expect(longLine?.trim().length).toBeGreaterThan(490);
  });

  test("Keenable uses the authenticated endpoint when a key is set", async () => {
    seedWebSearch("your-own", "keenable");
    setKey("keenable", "keen_test");
    let capturedUrl = "";
    let capturedBody: any = null;
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body));
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    await execute({ query: "test query", count: 3, freshness: "pm" });
    expect(capturedUrl).toContain("api.keenable.ai/v1/search");
    expect(capturedUrl).not.toContain("/search/public");
    expect(capturedHeaders.get("x-api-key")).toBe("keen_test");
    expect(capturedBody.query).toBe("test query");
    expect(capturedBody.mode).toBe("pro");
    expect(typeof capturedBody.published_after).toBe("string");
  });

  test("Keenable trims results to the requested count", async () => {
    seedWebSearch("your-own", "keenable");
    globalThis.fetch = fetchMock(async () => {
      return new Response(
        JSON.stringify({
          results: [
            { title: "A", url: "https://a.com", description: "a" },
            { title: "B", url: "https://b.com", description: "b" },
            { title: "C", url: "https://c.com", description: "c" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test", count: 2 });
    expect(result.content).toContain("A");
    expect(result.content).toContain("B");
    expect(result.content).not.toContain("https://c.com");
  });

  test.each([401, 403])("Keenable handles %d auth error", async (status) => {
    seedWebSearch("your-own", "keenable");
    setKey("keenable", "bad-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(JSON.stringify({ message: "unauthorized" }), {
        status,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Invalid or expired Keenable API key");
  });

  // ---- Firecrawl provider -------------------------------------------------

  test("executes Firecrawl search successfully", async () => {
    seedWebSearch("your-own", "firecrawl");
    setKey("firecrawl", "fc-test-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                title: "Firecrawl Result 1",
                url: "https://example.com/fc-1",
                description: "First Firecrawl result",
              },
              {
                title: "Firecrawl Result 2",
                url: "https://example.com/fc-2",
                description: "Second Firecrawl result",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "what is TypeScript" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Firecrawl Result 1");
    expect(result.content).toContain("https://example.com/fc-1");
    expect(result.content).toContain("First Firecrawl result");
  });

  test("Firecrawl sends correct request format", async () => {
    seedWebSearch("your-own", "firecrawl");
    setKey("firecrawl", "fc-test-key");
    let capturedUrl = "";
    let capturedBody: any = null;
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedBody = JSON.parse(String(init?.body));
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({ success: true, data: { web: [] } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    await execute({ query: "test query", count: 50, freshness: "pm" });
    expect(capturedUrl).toContain("api.firecrawl.dev/v2/search");
    expect(capturedBody.query).toBe("test query");
    expect(capturedBody.limit).toBe(20);
    expect(capturedBody.sources).toEqual(["web"]);
    expect(capturedBody.tbs).toBe("qdr:m");
    expect(capturedHeaders.get("authorization")).toBe("Bearer fc-test-key");
    expect(capturedHeaders.get("x-client-source")).toBe("mycadet");
  });

  test("Firecrawl skips invalid freshness values", async () => {
    seedWebSearch("your-own", "firecrawl");
    setKey("firecrawl", "fc-key");
    let capturedBody: any = null;
    globalThis.fetch = fetchMock(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({ success: true, data: { web: [] } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    );

    await execute({ query: "test", freshness: "invalid" });
    expect(capturedBody.tbs).toBeUndefined();
  });

  test("Firecrawl returns no results message when response is empty", async () => {
    seedWebSearch("your-own", "firecrawl");
    setKey("firecrawl", "fc-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response(
        JSON.stringify({ success: true, data: { web: [] } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const result = await execute({ query: "obscure query" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("No results found");
  });

  test.each([401, 403])("Firecrawl handles %d auth error", async (status) => {
    seedWebSearch("your-own", "firecrawl");
    setKey("firecrawl", "bad-key");
    globalThis.fetch = fetchMock(async () => {
      return new Response("Auth error", { status });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Invalid or expired Firecrawl API key");
  });

  test("Firecrawl handles 429 rate limit after max retries", async () => {
    seedWebSearch("your-own", "firecrawl");
    setKey("firecrawl", "fc-key");
    let callCount = 0;
    globalThis.fetch = fetchMock(async () => {
      callCount++;
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "retry-after": "0.01" },
      });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    // Post-retry rate limits surface the friendly recoverable copy (ATL-727).
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(callCount).toBe(4);
  });

  // ---- fastCRW provider ---------------------------------------------------

  test("executes fastCRW search against the cloud default base", async () => {
    seedWebSearch("your-own", "fastcrw");
    setKey("fastcrw", "crw_live_test");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          success: true,
          data: {
            web: [
              {
                title: "fastCRW Result",
                url: "https://example.com/crw",
                description: "From fastCRW",
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "rust scraper" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toBe("https://api.fastcrw.com/v1/search");
    expect(result.content).toContain("fastCRW Result");
    expect(result.activityMetadata?.webSearch?.provider).toBe("fastcrw");
  });

  test("fastCRW uses a custom API base and accepts flat data arrays", async () => {
    seedWebSearch("your-own", "fastcrw", "http://localhost:3000/");
    setKey("fastcrw", "crw_live_test");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          success: true,
          data: [
            {
              title: "Flat Result",
              url: "https://example.com/flat",
              snippet: "Portable flat shape",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "flat" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toBe("http://localhost:3000/v1/search");
    expect(result.content).toContain("Flat Result");
    expect(result.content).toContain("Portable flat shape");
  });

  test("fastCRW self-host with custom base runs without an API key", async () => {
    seedWebSearch("your-own", "fastcrw", "http://127.0.0.1:3000");
    setKey("fastcrw", undefined);
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            success: true,
            data: { results: [{ title: "Local", url: "https://local.test" }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({ query: "local" });
    expect(result.isError).toBe(false);
    expect(result.content).toContain("Local");
    expect(capturedHeaders?.get("authorization")).toBeNull();
  });

  // ---- SearXNG provider (keyless, instance URL required) ------------------

  test("SearXNG errors when API Base is missing and does not fetch", async () => {
    seedWebSearch("your-own", "searxng");
    let fetchCalls = 0;
    globalThis.fetch = fetchMock(async () => {
      fetchCalls += 1;
      return new Response("{}", { status: 200 });
    });

    const result = await execute({ query: "local search" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("SearXNG needs an instance URL");
    expect(result.activityMetadata?.webSearch?.provider).toBe("searxng");
    expect(fetchCalls).toBe(0);
  });

  test("executes SearXNG search against the instance URL without a key", async () => {
    seedWebSearch("your-own", "searxng", "http://127.0.0.1:8888/");
    let capturedUrl = "";
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "SearXNG Result",
                url: "https://example.com/searx",
                content: "From a local instance",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({ query: "open source search" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toBe(
      "http://127.0.0.1:8888/search?q=open+source+search&format=json",
    );
    expect(capturedHeaders?.get("authorization")).toBeNull();
    expect(result.content).toContain("SearXNG Result");
    expect(result.content).toContain("https://example.com/searx");
    expect(result.activityMetadata?.webSearch?.provider).toBe("searxng");
  });

  test("SearXNG maps freshness and sends an optional bearer token", async () => {
    seedWebSearch("your-own", "searxng", "http://searx.example.com");
    setKey("searxng", "searx-token");
    let capturedUrl = "";
    let capturedHeaders: any = null;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    await execute({ query: "fresh news", freshness: "pd" });
    expect(capturedUrl).toContain("time_range=day");
    expect(capturedHeaders?.get("authorization")).toBe("Bearer searx-token");

    await execute({ query: "fresh news", freshness: "pw" });
    expect(capturedUrl).not.toContain("time_range=");
  });

  test("SearXNG trims results to the requested count", async () => {
    seedWebSearch("your-own", "searxng", "http://127.0.0.1:8888");
    globalThis.fetch = fetchMock(async () => {
      return new Response(
        JSON.stringify({
          results: [
            { title: "A", url: "https://a.example.com", content: "a" },
            { title: "B", url: "https://b.example.com", content: "b" },
            { title: "C", url: "https://c.example.com", content: "c" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test", count: 2 });
    expect(result.content).toContain("A");
    expect(result.content).toContain("B");
    expect(result.content).not.toContain("https://c.example.com");
  });

  test("SearXNG errors when the instance returns HTML instead of JSON", async () => {
    seedWebSearch("your-own", "searxng", "http://127.0.0.1:8888");
    globalThis.fetch = fetchMock(async () => {
      return new Response("<!DOCTYPE html><html><body>search</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("did not return JSON");
  });

  // ---- TinyFish provider --------------------------------------------------

  test("executes TinyFish search with X-API-Key and freshness", async () => {
    seedWebSearch("your-own", "tinyfish");
    setKey("tinyfish", "tf_test");
    let capturedUrl = "";
    let capturedApiKey = "";
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedApiKey = new Headers(init?.headers).get("x-api-key") ?? "";
        return new Response(
          JSON.stringify({
            query: "fresh tools",
            results: [
              {
                position: 1,
                site_name: "example.com",
                title: "TinyFish Result",
                snippet: "Fresh from TinyFish",
                url: "https://example.com/tinyfish",
                date: "2026-09-18",
              },
            ],
            total_results: 1,
            page: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({ query: "fresh tools", freshness: "pw" });

    expect(result.isError).toBe(false);
    const url = new URL(capturedUrl);
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://api.search.tinyfish.ai/",
    );
    expect(url.searchParams.get("query")).toBe("fresh tools");
    expect(url.searchParams.get("recency_minutes")).toBe("10080");
    expect(capturedApiKey).toBe("tf_test");
    expect(result.content).toContain("TinyFish Result");
    expect(result.content).toContain("Fresh from TinyFish");
    expect(result.activityMetadata?.webSearch?.provider).toBe("tinyfish");
  });

  test("TinyFish uses a custom API base and trims to count", async () => {
    seedWebSearch("your-own", "tinyfish", "https://search.example.com/api/");
    setKey("tinyfish", "tf_test");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          results: [
            { title: "A", url: "https://a.example.com", snippet: "a" },
            { title: "B", url: "https://b.example.com", snippet: "b" },
            { title: "C", url: "https://c.example.com", snippet: "c" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test", count: 2 });

    expect(capturedUrl).toContain("https://search.example.com/api/");
    expect(result.content).toContain("A");
    expect(result.content).toContain("B");
    expect(result.content).not.toContain("https://c.example.com");
    expect(result.activityMetadata?.webSearch?.resultCount).toBe(2);
  });

  test.each([401, 402, 403])(
    "TinyFish handles %d access error",
    async (status) => {
      seedWebSearch("your-own", "tinyfish");
      setKey("tinyfish", "tf_test");
      globalThis.fetch = fetchMock(
        async () =>
          new Response(JSON.stringify({ error: "denied" }), { status }),
      );

      const result = await execute({ query: "test" });

      expect(result.isError).toBe(true);
      expect(result.activityMetadata?.webSearch?.provider).toBe("tinyfish");
    },
  );

  // ---- Exa provider ------------------------------------------------------

  test("Exa search posts the recommended request and maps freshness", async () => {
    seedWebSearch("your-own", "exa");
    setKey("exa", "exa_test");
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            requestId: "r1",
            results: [
              {
                title: "Exa Result",
                url: "https://example.com/exa",
                publishedDate: "2026-09-18T00:00:00.000Z",
                highlights: ["Fresh from Exa"],
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({
      query: "fresh tools",
      freshness: "pw",
      count: 5,
    });

    expect(result.isError).toBe(false);
    expect(capturedUrl).toBe("https://api.exa.ai/search");
    expect(capturedInit?.method).toBe("POST");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("x-api-key")).toBe("exa_test");
    const body = JSON.parse(String(capturedInit?.body));
    expect(body.query).toBe("fresh tools");
    expect(body.type).toBe("auto");
    expect(body.numResults).toBe(5);
    expect(body.contents.highlights).toBe(true);
    expect(typeof body.startPublishedDate).toBe("string");
    const delta = Date.now() - Date.parse(body.startPublishedDate);
    expect(delta).toBeGreaterThan(7 * 24 * 60 * 60 * 1000 - 60_000);
    expect(delta).toBeLessThan(7 * 24 * 60 * 60 * 1000 + 60_000);
    expect(result.content).toContain("Exa Result");
    expect(result.content).toContain("Fresh from Exa");
    expect(result.activityMetadata?.webSearch?.provider).toBe("exa");
  });

  test("Exa omits the date filter without freshness and trims to count", async () => {
    seedWebSearch("your-own", "exa");
    setKey("exa", "exa_test");
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = fetchMock(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedInit = init;
        return new Response(
          JSON.stringify({
            results: [
              { title: "A", url: "https://a.example.com", highlights: ["a"] },
              { title: "B", url: "https://b.example.com", highlights: ["b"] },
              { title: "C", url: "https://c.example.com", highlights: ["c"] },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({ query: "test", count: 2 });

    const body = JSON.parse(String(capturedInit?.body));
    expect(body.startPublishedDate).toBeUndefined();
    expect(result.content).toContain("A");
    expect(result.content).toContain("B");
    expect(result.content).not.toContain("https://c.example.com");
    expect(result.activityMetadata?.webSearch?.resultCount).toBe(2);
  });

  test.each([401, 402, 403])("Exa handles %d access error", async (status) => {
    seedWebSearch("your-own", "exa");
    setKey("exa", "exa_test");
    globalThis.fetch = fetchMock(
      async () => new Response(JSON.stringify({ error: "denied" }), { status }),
    );

    const result = await execute({ query: "test" });

    expect(result.isError).toBe(true);
    expect(result.activityMetadata?.webSearch?.provider).toBe("exa");
  });

  // ---- Serply provider ---------------------------------------------------

  test("Serply search sends the query form request and maps freshness", async () => {
    seedWebSearch("your-own", "serply");
    setKey("serply", "serply_test");
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = fetchMock(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedInit = init;
        return new Response(
          JSON.stringify({
            query: "fresh tools",
            total: 1,
            results: [
              {
                title: "Serply Result",
                link: "https://example.com/serply",
                description: "Fresh from Serply",
                position: 1,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const result = await execute({
      query: "fresh tools",
      freshness: "pw",
      count: 5,
    });

    expect(result.isError).toBe(false);
    const parsed = new URL(capturedUrl);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://api.serply.io/v1/search",
    );
    expect(parsed.searchParams.get("q")).toBe("fresh tools");
    expect(parsed.searchParams.get("num")).toBe("5");
    expect(parsed.searchParams.get("tbs")).toBe("qdr:w");
    expect(capturedInit?.method).toBe("GET");
    const headers = new Headers(capturedInit?.headers);
    expect(headers.get("x-api-key")).toBe("serply_test");
    expect(headers.get("user-agent")).toBe("mycadet");
    expect(result.content).toContain("Serply Result");
    expect(result.content).toContain("Fresh from Serply");
    expect(result.activityMetadata?.webSearch?.provider).toBe("serply");
  });

  test("Serply omits tbs without freshness, clamps num, and trims to count", async () => {
    seedWebSearch("your-own", "serply");
    setKey("serply", "serply_test");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          results: [
            { title: "A", link: "https://a.example.com", description: "a" },
            { title: "B", link: "https://b.example.com", description: "b" },
            { title: "C", link: "https://c.example.com", description: "c" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test", count: 2 });

    const parsed = new URL(capturedUrl);
    expect(parsed.searchParams.get("tbs")).toBeNull();
    expect(parsed.searchParams.get("num")).toBe("2");
    expect(result.content).toContain("A");
    expect(result.content).toContain("B");
    expect(result.content).not.toContain("https://c.example.com");
    expect(result.activityMetadata?.webSearch?.resultCount).toBe(2);

    const clamped = await execute({ query: "test", count: 20 });
    expect(new URL(capturedUrl).searchParams.get("num")).toBe("10");
    expect(clamped.isError).toBe(false);
  });

  test.each([401, 402, 403])(
    "Serply handles %d access error",
    async (status) => {
      seedWebSearch("your-own", "serply");
      setKey("serply", "serply_test");
      globalThis.fetch = fetchMock(
        async () =>
          new Response(JSON.stringify({ detail: "Invalid API key" }), {
            status,
          }),
      );

      const result = await execute({ query: "test" });

      expect(result.isError).toBe(true);
      expect(result.activityMetadata?.webSearch?.provider).toBe("serply");
    },
  );

  // ---- Provider fallback --------------------------------------------------

  test("falls back from perplexity to brave when perplexity has no key", async () => {
    seedWebSearch("your-own", "perplexity");
    setKey("brave", "brave-fallback-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ web: { results: [] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await execute({ query: "fallback test" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("brave");
  });

  test("falls back from brave to perplexity when brave has no key", async () => {
    seedWebSearch("your-own", "brave");
    setKey("perplexity", "pplx-fallback-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "fallback result" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "fallback test" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("perplexity");
  });

  test("falls back to tavily when earlier providers have no key", async () => {
    seedWebSearch("your-own", "perplexity");
    setKey("tavily", "tvly-fallback-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const result = await execute({ query: "fallback test" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("tavily");
  });

  test("falls back to firecrawl when all earlier providers have no key", async () => {
    seedWebSearch("your-own", "perplexity");
    setKey("firecrawl", "fc-fallback-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({ success: true, data: { web: [] } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const result = await execute({ query: "fallback test" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("firecrawl");
  });

  test("falls back from tavily to perplexity when tavily has no key", async () => {
    seedWebSearch("your-own", "tavily");
    setKey("perplexity", "pplx-fallback-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({ choices: [{ message: { content: "fallback" } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "fallback test" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("perplexity");
  });

  test("maps inference-provider-native to perplexity", async () => {
    seedWebSearch("your-own", "inference-provider-native");
    setKey("perplexity", "pplx-key");
    let capturedUrl = "";
    globalThis.fetch = fetchMock(async (input: RequestInfo | URL) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "result" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(false);
    expect(capturedUrl).toContain("perplexity");
  });

  // ---- Network errors -----------------------------------------------------

  test("handles fetch exceptions", async () => {
    setKey("perplexity", "pplx-key");
    globalThis.fetch = fetchMock(async () => {
      throw new Error("Network error: connection refused");
    });

    const result = await execute({ query: "test" });
    expect(result.isError).toBe(true);
    expect(result.content).toContain("Web search failed");
    expect(result.content).toContain("connection refused");
  });
});
function executeWebSearch(input: Record<string, unknown>) {
  return webSearchTool.execute(input, {
    conversationId: "web-search-test",
    workingDir: "/tmp",
    trustClass: "guardian",
  });
}

function executeWebSearchWithSignal(
  input: Record<string, unknown>,
  signal: AbortSignal,
) {
  return webSearchTool.execute(input, {
    conversationId: "web-search-test",
    workingDir: "/tmp",
    trustClass: "guardian",
    signal,
  });
}

// ---------------------------------------------------------------------------
// OpenAI Responses API provider tests
// ---------------------------------------------------------------------------

describe("Cross-Provider Web Search — OpenAI (Responses API)", () => {
  beforeEach(() => {
    lastOpenAIResponsesParams = null;
  });

  test("degrades server_tool_use in assistant message to text placeholder in Responses input", async () => {
    const provider = new OpenAIResponsesProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchConversation());

    const input = lastOpenAIResponsesParams!.input;

    const assistantItems = input.filter(
      (item) => item.type === "message" && item.role === "assistant",
    );
    const hasWebSearchPlaceholder = assistantItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "output_text" &&
          part.text?.includes("[Web search: web_search]"),
      ),
    );
    expect(hasWebSearchPlaceholder).toBe(true);

    const hasResultsText = assistantItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "output_text" &&
          part.text?.includes("Here are the results."),
      ),
    );
    expect(hasResultsText).toBe(true);
  });

  test("degrades web_search_tool_result in user message to text placeholder in Responses input", async () => {
    const provider = new OpenAIResponsesProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchConversation());

    const input = lastOpenAIResponsesParams!.input;

    const userItems = input.filter(
      (item) => item.type === "message" && item.role === "user",
    );
    const hasWebSearchResult = userItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "input_text" && part.text === "[Web search results]",
      ),
    );
    expect(hasWebSearchResult).toBe(true);
  });

  test("handles message containing only web_search_tool_result", async () => {
    const provider = new OpenAIResponsesProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchResultOnlyMessage());

    const input = lastOpenAIResponsesParams!.input;

    const assistantItems = input.filter(
      (item) => item.type === "message" && item.role === "assistant",
    );
    const hasWebSearchPlaceholder = assistantItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "output_text" &&
          part.text?.includes("[Web search: web_search]"),
      ),
    );
    expect(hasWebSearchPlaceholder).toBe(true);

    const userItems = input.filter(
      (item) => item.type === "message" && item.role === "user",
    );
    const hasWebSearchResult = userItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "input_text" && part.text === "[Web search results]",
      ),
    );
    expect(hasWebSearchResult).toBe(true);
  });

  test("does not produce function_call items for server_tool_use blocks", async () => {
    const provider = new OpenAIResponsesProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchConversation());

    const input = lastOpenAIResponsesParams!.input;

    const functionCallItems = input.filter(
      (item) => item.type === "function_call",
    );
    expect(functionCallItems).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// OpenAI Responses API — native web search tool mapping
// ---------------------------------------------------------------------------

describe("Cross-Provider Web Search — OpenAI (Responses API, native mode)", () => {
  beforeEach(() => {
    lastOpenAIResponsesParams = null;
  });

  test("maps web_search to native web_search_preview tool when useNativeWebSearch is enabled", async () => {
    const provider = new OpenAIResponsesProvider("sk-test", "gpt-4o", {
      useNativeWebSearch: true,
    });

    const tools = [
      {
        name: "file_read",
        description: "Read a file",
        input_schema: {
          type: "object",
          properties: { path: { type: "string" } },
        },
      },
      {
        name: "web_search",
        description: "Search the web",
        input_schema: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ];

    await provider.sendMessage([userMsg("Search for something")], {
      tools,
    });

    const sentTools = lastOpenAIResponsesParams!.tools!;
    expect(sentTools).toHaveLength(2);
    // Non-web-search tools stay as function tools
    expect(sentTools[0]).toMatchObject({ type: "function", name: "file_read" });
    // web_search is replaced with native hosted tool
    expect(sentTools[1]).toEqual({ type: "web_search_preview" });
  });

  test("still degrades web search history blocks in native mode", async () => {
    const provider = new OpenAIResponsesProvider("sk-test", "gpt-4o", {
      useNativeWebSearch: true,
    });
    await provider.sendMessage(webSearchConversation());

    const input = lastOpenAIResponsesParams!.input;

    // server_tool_use in assistant history is still degraded to text placeholder
    const assistantItems = input.filter(
      (item) => item.type === "message" && item.role === "assistant",
    );
    const hasWebSearchPlaceholder = assistantItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "output_text" &&
          part.text?.includes("[Web search: web_search]"),
      ),
    );
    expect(hasWebSearchPlaceholder).toBe(true);

    // web_search_tool_result in user history is still degraded to text placeholder
    const userItems = input.filter(
      (item) => item.type === "message" && item.role === "user",
    );
    const hasWebSearchResult = userItems.some((item) =>
      item.content?.some(
        (part) =>
          part.type === "input_text" && part.text === "[Web search results]",
      ),
    );
    expect(hasWebSearchResult).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// OpenAI Chat Completions compatibility provider tests
// ---------------------------------------------------------------------------

describe("Cross-Provider Web Search — OpenAI Chat Completions (compatibility)", () => {
  beforeEach(() => {
    lastOpenAIChatParams = null;
  });

  test("degrades server_tool_use in assistant message to text placeholder", async () => {
    const provider = new OpenAIChatCompletionsProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchConversation());

    const messages = lastOpenAIChatParams!.messages;

    const assistantMsg = messages.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg!.content).toContain("[Web search: web_search]");
    expect(assistantMsg!.content).toContain("Here are the results.");
  });

  test("degrades web_search_tool_result in user message to text placeholder", async () => {
    const provider = new OpenAIChatCompletionsProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchConversation());

    const messages = lastOpenAIChatParams!.messages;

    const userMsgs = messages.filter((m) => m.role === "user");
    const hasWebSearchResult = userMsgs.some((m) => {
      if (typeof m.content === "string") {
        return false;
      }
      if (Array.isArray(m.content)) {
        return m.content.some(
          (part) =>
            part.type === "text" && part.text === "[Web search results]",
        );
      }
      return false;
    });
    expect(hasWebSearchResult).toBe(true);
  });

  test("does not produce tool_calls for server_tool_use blocks", async () => {
    const provider = new OpenAIChatCompletionsProvider("sk-test", "gpt-4o");
    await provider.sendMessage(webSearchConversation());

    const messages = lastOpenAIChatParams!.messages;

    const assistantMsg = messages.find((m) => m.role === "assistant");
    expect(assistantMsg).toBeDefined();
    expect(assistantMsg!.tool_calls).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Fireworks provider tests
// ---------------------------------------------------------------------------

describe("Cross-Provider Web Search — Fireworks", () => {
  beforeEach(() => {
    lastOpenAIChatParams = null;
  });

  test("keeps web_search as an app-executed function tool for managed Brave fallback", async () => {
    const provider = new FireworksProvider(
      "fw-test",
      "accounts/fireworks/models/kimi-k2p6",
    );

    await provider.sendMessage([userMsg("Search for something")], {
      tools: sampleTools,
    });

    const tools = lastOpenAIChatParams!.tools!;

    expect(tools).toHaveLength(2);
    expect(tools[1]).toMatchObject({
      type: "function",
      function: {
        name: "web_search",
        description: "Search the web",
      },
    });
  });
});

// ---------------------------------------------------------------------------
// Gemini provider tests
// ---------------------------------------------------------------------------

describe("Cross-Provider Web Search — Gemini", () => {
  beforeEach(() => {
    lastGeminiParams = null;
  });

  test("degrades server_tool_use in model message to text placeholder", async () => {
    const provider = new GeminiProvider("key-test", "gemini-2.0-flash");
    await provider.sendMessage(webSearchConversation());

    const contents = lastGeminiParams!.contents;

    const modelContent = contents.find((c) => c.role === "model");
    expect(modelContent).toBeDefined();

    const webSearchPart = modelContent!.parts.find(
      (p) => p.text === "[Web search: web_search]",
    );
    expect(webSearchPart).toBeDefined();

    const textPart = modelContent!.parts.find(
      (p) => p.text === "Here are the results.",
    );
    expect(textPart).toBeDefined();
  });

  test("degrades web_search_tool_result in user message to text placeholder", async () => {
    const provider = new GeminiProvider("key-test", "gemini-2.0-flash");
    await provider.sendMessage(webSearchConversation());

    const contents = lastGeminiParams!.contents;

    const userContents = contents.filter((c) => c.role === "user");
    const hasWebSearchResult = userContents.some((c) =>
      c.parts.some((p) => p.text === "[Web search results]"),
    );
    expect(hasWebSearchResult).toBe(true);
  });

  test("handles message containing only web_search_tool_result", async () => {
    const provider = new GeminiProvider("key-test", "gemini-2.0-flash");
    await provider.sendMessage(webSearchResultOnlyMessage());

    const contents = lastGeminiParams!.contents;

    const modelContent = contents.find((c) => c.role === "model");
    expect(modelContent).toBeDefined();
    const webSearchPart = modelContent!.parts.find(
      (p) => p.text === "[Web search: web_search]",
    );
    expect(webSearchPart).toBeDefined();

    const userContents = contents.filter((c) => c.role === "user");
    const hasWebSearchResult = userContents.some((c) =>
      c.parts.some((p) => p.text === "[Web search results]"),
    );
    expect(hasWebSearchResult).toBe(true);
  });

  test("does not produce functionCall parts for server_tool_use blocks", async () => {
    const provider = new GeminiProvider("key-test", "gemini-2.0-flash");
    await provider.sendMessage(webSearchConversation());

    const contents = lastGeminiParams!.contents;

    const modelContent = contents.find((c) => c.role === "model");
    expect(modelContent).toBeDefined();
    const functionCallParts = modelContent!.parts.filter(
      (p) => p.functionCall !== undefined,
    );
    expect(functionCallParts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// App-side provider backend-failure normalization (ATL-727)
// ---------------------------------------------------------------------------

describe("Cross-Provider Web Search — app-side backend failure normalization", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    seedWebSearch(undefined, "brave");
    setKey("brave", "test-key");
    capturedWarnLogs.length = 0;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function backendFailureLog() {
    return capturedWarnLogs.find(
      (entry) => entry.event === "web_search_backend_failure",
    );
  }

  test("503 from provider yields friendly recoverable copy in content + errorMessage, logs raw 503, no body leak", async () => {
    const rawBody = '{"error":"upstream exploded","trace":"do-not-leak"}';
    globalThis.fetch = fetchMock(
      async () => new Response(rawBody, { status: 503 }),
    );

    const result = await executeWebSearch({ query: "needle in a haystack" });

    expect(result.isError).toBe(true);
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    const meta = result.activityMetadata?.webSearch;
    expect(meta?.errorMessage).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(meta?.results).toEqual([]);
    expect(meta?.resultCount).toBe(0);

    const logEntry = backendFailureLog();
    expect(logEntry).toBeDefined();
    expect(logEntry!.provider).toBe("brave");
    expect(logEntry!.errorCategory).toBe("backend_unavailable");
    expect(logEntry!.fallbackShown).toBe(true);
    expect(logEntry!.queryLength).toBe("needle in a haystack".length);
    expect(String(logEntry!.rawDetail)).toContain("503");
    // Provider diagnostic body is preserved in internal telemetry rawDetail.
    expect(String(logEntry!.rawDetail)).toContain("upstream exploded");
    expect(String(logEntry!.rawDetail)).toContain("do-not-leak");

    // Raw provider body must never reach user-facing fields.
    expect(result.content).not.toContain("upstream exploded");
    expect(result.content).not.toContain("do-not-leak");
    expect(meta?.errorMessage).not.toContain("upstream exploded");
    expect(meta?.errorMessage).not.toContain("do-not-leak");
  });

  test("thrown network error yields the same friendly backend result", async () => {
    globalThis.fetch = fetchMock(async () => {
      throw new TypeError("fetch failed");
    });

    const result = await executeWebSearch({ query: "offline" });

    expect(result.isError).toBe(true);
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(result.activityMetadata?.webSearch?.errorMessage).toBe(
      WEB_SEARCH_BACKEND_FAILURE_MESSAGE,
    );
    const logEntry = backendFailureLog();
    expect(logEntry).toBeDefined();
    expect(logEntry!.errorCategory).toBe("backend_unavailable");
    expect(result.content).not.toContain("fetch failed");
  });

  test("401 invalid-key preserves the specific message, not the backend copy", async () => {
    globalThis.fetch = fetchMock(
      async () => new Response("Unauthorized", { status: 401 }),
    );

    const result = await executeWebSearch({ query: "bad key" });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Invalid or expired Brave Search API key");
    expect(result.content).not.toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    expect(result.activityMetadata?.webSearch?.errorMessage).not.toBe(
      WEB_SEARCH_BACKEND_FAILURE_MESSAGE,
    );
    expect(backendFailureLog()).toBeUndefined();
  });

  test("HTTP 200 with zero results stays a success (unchanged)", async () => {
    globalThis.fetch = fetchMock(
      async () =>
        new Response(JSON.stringify({ web: { results: [] } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await executeWebSearch({ query: "no hits" });

    expect(result.isError).toBe(false);
    expect(result.activityMetadata?.webSearch?.errorMessage).toBeUndefined();
    expect(result.content).toContain("No results found");
    expect(backendFailureLog()).toBeUndefined();
  });

  test("post-retry 429 yields the friendly recoverable copy and preserves body in rawDetail", async () => {
    const rawBody = '{"error":"quota burned","retryHint":"do-not-leak-429"}';
    globalThis.fetch = fetchMock(
      async () =>
        new Response(rawBody, {
          status: 429,
          headers: { "retry-after": "0.01" },
        }),
    );

    const result = await executeWebSearch({ query: "rate limited" });

    expect(result.isError).toBe(true);
    expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    const meta = result.activityMetadata?.webSearch;
    expect(meta?.errorMessage).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
    const logEntry = backendFailureLog();
    expect(logEntry).toBeDefined();
    expect(logEntry!.errorCategory).toBe("rate_limited");
    expect(String(logEntry!.rawDetail)).toContain("429");
    // Provider diagnostic body is preserved in internal telemetry rawDetail.
    expect(String(logEntry!.rawDetail)).toContain("quota burned");
    expect(String(logEntry!.rawDetail)).toContain("do-not-leak-429");

    // Raw provider body must never reach user-facing fields.
    expect(result.content).not.toContain("quota burned");
    expect(result.content).not.toContain("do-not-leak-429");
    expect(meta?.errorMessage).not.toContain("quota burned");
    expect(meta?.errorMessage).not.toContain("do-not-leak-429");
  });

  test("caller abort re-throws instead of producing a backend failure (no telemetry)", async () => {
    const controller = new AbortController();
    controller.abort();

    // A caller-aborted request surfaces an AbortError from fetch.
    globalThis.fetch = fetchMock(async () => {
      const abortError = new Error("The operation was aborted");
      abortError.name = "AbortError";
      throw abortError;
    });

    // The cancellation must re-throw so the executor's abort handling takes
    // over — NOT resolve to the friendly backend-failure result.
    await expect(
      executeWebSearchWithSignal({ query: "cancel me" }, controller.signal),
    ).rejects.toThrow();

    // No spurious backend-failure telemetry for a user/external cancellation.
    expect(backendFailureLog()).toBeUndefined();
  });
});

type Provider = "brave" | "perplexity" | "tavily";

function executeProviderSearch(
  input: Record<string, unknown>,
  provider: Provider,
) {
  seedWebSearch(undefined, provider);
  return executeWebSearch(input);
}

describe("WebSearchTool", () => {
  beforeEach(() => {
    // Fresh keys per test — no-key tests clear the store for their duration
    // and every test starts with all three providers seeded.
    for (const [service, value] of Object.entries({
      brave: "brave-key",
      perplexity: "pplx-key",
      tavily: "tvly-key",
    })) {
      setKey(service, value);
    }
  });

  describe("API key resolution", () => {
    test("returns error when no API key is configured (brave)", async () => {
      secureKeys.clear();
      const http = mockHttp();

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(true);
      expect(result.content).toContain("No web search API key configured");
      // No key anywhere in the fallback chain — nothing is called.
      expect(http.callCount()).toBe(0);
    });

    test("returns error when no API key is configured (perplexity)", async () => {
      secureKeys.clear();
      const http = mockHttp();

      const result = await executeProviderSearch(
        { query: "test" },
        "perplexity",
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("No web search API key configured");
      expect(http.callCount()).toBe(0);
    });

    test("returns error when no API key is configured (tavily)", async () => {
      secureKeys.clear();
      const http = mockHttp();

      const result = await executeProviderSearch({ query: "test" }, "tavily");
      expect(result.isError).toBe(true);
      expect(result.content).toContain("No web search API key configured");
      expect(http.callCount()).toBe(0);
    });
  });

  describe("input validation", () => {
    test("rejects missing query", async () => {
      const http = mockHttp();

      const result = await executeProviderSearch({}, "brave");
      expect(result.isError).toBe(true);
      expect(result.content).toContain("query is required");
      expect(http.callCount()).toBe(0);
    });

    test("rejects non-string query", async () => {
      const http = mockHttp();

      const result = await executeProviderSearch({ query: 123 }, "brave");
      expect(result.isError).toBe(true);
      expect(result.content).toContain("query is required");
      expect(http.callCount()).toBe(0);
    });
  });

  describe("Brave parameter handling", () => {
    test("clamps count to valid range", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: { web: { results: [] } },
      });

      await executeProviderSearch({ query: "test", count: 50 }, "brave");
      expect(http.lastCall()?.url).toContain("count=20");

      await executeProviderSearch({ query: "test", count: -5 }, "brave");
      expect(http.lastCall()?.url).toContain("count=1");
    });

    test("clamps offset to valid range", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: { web: { results: [] } },
      });

      await executeProviderSearch({ query: "test", offset: 20 }, "brave");
      expect(http.lastCall()?.url).toContain("offset=9");
    });

    test("includes freshness when valid", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: { web: { results: [] } },
      });

      await executeProviderSearch({ query: "test", freshness: "pw" }, "brave");
      expect(http.lastCall()?.url).toContain("freshness=pw");
    });

    test("ignores invalid freshness values", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: { web: { results: [] } },
      });

      await executeProviderSearch(
        { query: "test", freshness: "invalid" },
        "brave",
      );
      expect(http.lastCall()?.url).not.toContain("freshness");
    });
  });

  describe("Brave API responses", () => {
    test("formats results correctly", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: {
          web: {
            results: [
              {
                title: "Test Result",
                url: "https://example.com",
                description: "A test result",
              },
              {
                title: "Another Result",
                url: "https://other.com",
                description: "Another one",
                age: "2 days ago",
              },
            ],
          },
        },
      });

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Test Result");
      expect(result.content).toContain("https://example.com");
      expect(result.content).toContain("A test result");
      expect(result.content).toContain("Another Result");
      expect(result.content).toContain("2 days ago");
    });

    test("handles empty results", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: { web: { results: [] } },
      });

      const result = await executeProviderSearch(
        { query: "noresults" },
        "brave",
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("No results found");
    });

    test("handles missing web field", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", { status: 200, body: {} });

      const result = await executeProviderSearch({ query: "empty" }, "brave");
      expect(result.isError).toBe(false);
      expect(result.content).toContain("No results found");
    });

    test("handles 401 unauthorized", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", { status: 401, body: "Unauthorized" });

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Invalid or expired");
    });

    test("retries on 429 and succeeds", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", [
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        {
          status: 200,
          body: {
            web: {
              results: [
                {
                  title: "Result",
                  url: "https://example.com",
                  description: "Found it",
                },
              ],
            },
          },
        },
      ]);

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Found it");
      expect(http.callCount()).toBe(3);
    });

    test("returns the friendly backend copy after exhausting 429 retries", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 429,
        body: "Too Many Requests",
        headers: { "Retry-After": "0.01" },
      });

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(true);
      expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
      // DEFAULT_MAX_RETRIES = 3 → the initial attempt plus three retries.
      expect(http.callCount()).toBe(4);
    });

    test("respects Retry-After header on 429", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", [
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        { status: 200, body: { web: { results: [] } } },
      ]);

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(false);
      expect(http.callCount()).toBe(2);
    });

    test("surfaces the friendly backend copy on network errors", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", new TypeError("fetch failed"));

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(true);
      expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
      expect(http.callCount()).toBe(1);
    });

    test("sends correct headers", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: { web: { results: [] } },
      });

      await executeProviderSearch({ query: "test" }, "brave");
      const req = http.lastCall();
      expect(req?.headers["X-Subscription-Token"]).toBe("brave-key");
      expect(req?.headers["Accept"]).toBe("application/json");
    });

    test("includes extra_snippets in output", async () => {
      const http = mockHttp();
      http.on("api.search.brave.com", {
        status: 200,
        body: {
          web: {
            results: [
              {
                title: "Snippet Test",
                url: "https://example.com",
                description: "Main description",
                extra_snippets: ["Extra snippet 1", "Extra snippet 2"],
              },
            ],
          },
        },
      });

      const result = await executeProviderSearch({ query: "test" }, "brave");
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Extra snippet 1");
      expect(result.content).toContain("Extra snippet 2");
    });
  });

  describe("Perplexity API responses", () => {
    test("formats results with citations", async () => {
      const http = mockHttp();
      http.on("api.perplexity.ai", {
        status: 200,
        body: {
          choices: [
            {
              message: {
                content: "Perplexity found this information about the topic.",
              },
            },
          ],
          citations: [
            "https://example.com/source1",
            "https://example.com/source2",
          ],
        },
      });

      const result = await executeProviderSearch(
        { query: "test" },
        "perplexity",
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Perplexity found this information");
      expect(result.content).toContain("https://example.com/source1");
      expect(result.content).toContain("https://example.com/source2");
    });

    test("handles empty response", async () => {
      const http = mockHttp();
      http.on("api.perplexity.ai", {
        status: 200,
        body: { choices: [{ message: { content: "" } }] },
      });

      const result = await executeProviderSearch(
        { query: "noresults" },
        "perplexity",
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("No results found");
    });

    test("handles 401 unauthorized", async () => {
      const http = mockHttp();
      http.on("api.perplexity.ai", { status: 401, body: "Unauthorized" });

      const result = await executeProviderSearch(
        { query: "test" },
        "perplexity",
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Invalid or expired");
    });

    test("sends correct headers and body", async () => {
      const http = mockHttp();
      http.on("api.perplexity.ai", {
        status: 200,
        body: { choices: [{ message: { content: "result" } }] },
      });

      await executeProviderSearch({ query: "test query" }, "perplexity");
      const req = http.lastCall();
      expect(req?.headers["Authorization"]).toBe("Bearer pplx-key");
      expect(req?.headers["Content-Type"]).toBe("application/json");
      const body = z
        .looseObject({
          model: z.string(),
          messages: z.array(z.looseObject({ content: z.string() })),
        })
        .parse(req?.body);
      expect(body.model).toBe("sonar");
      expect(body.messages[0]?.content).toBe("test query");
    });

    test("retries on 429 and succeeds", async () => {
      const http = mockHttp();
      http.on("api.perplexity.ai", [
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        {
          status: 200,
          body: { choices: [{ message: { content: "Found it" } }] },
        },
      ]);

      const result = await executeProviderSearch(
        { query: "test" },
        "perplexity",
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Found it");
      expect(http.callCount()).toBe(3);
    });

    test("surfaces the friendly backend copy on network errors", async () => {
      const http = mockHttp();
      http.on("api.perplexity.ai", new TypeError("fetch failed"));

      const result = await executeProviderSearch(
        { query: "test" },
        "perplexity",
      );
      expect(result.isError).toBe(true);
      expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
      expect(http.callCount()).toBe(1);
    });
  });

  describe("Tavily API responses", () => {
    test("formats results", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", {
        status: 200,
        body: {
          results: [
            {
              title: "Tavily Result",
              url: "https://example.com/tavily",
              content: "A Tavily search snippet.",
              score: 0.9234,
            },
          ],
        },
      });

      const result = await executeProviderSearch({ query: "test" }, "tavily");
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Tavily Result");
      expect(result.content).toContain("https://example.com/tavily");
      expect(result.content).toContain("A Tavily search snippet");
      expect(result.content).toContain("Score: 0.923");
    });

    test("handles empty response", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", { status: 200, body: { results: [] } });

      const result = await executeProviderSearch(
        { query: "noresults" },
        "tavily",
      );
      expect(result.isError).toBe(false);
      expect(result.content).toContain("No results found");
    });

    test("maps count and freshness into the Tavily request body", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", { status: 200, body: { results: [] } });

      await executeProviderSearch(
        { query: "test query", count: 50, freshness: "pw" },
        "tavily",
      );
      const req = http.lastCall();
      expect(req?.headers.Authorization).toBe("Bearer tvly-key");
      expect(req?.headers["Content-Type"]).toBe("application/json");
      const body = jsonObjectSchema.parse(req?.body);
      expect(body.query).toBe("test query");
      expect(body.search_depth).toBe("advanced");
      expect(body.max_results).toBe(20);
      expect(body.time_range).toBe("week");
    });

    test("omits invalid freshness values", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", { status: 200, body: { results: [] } });

      await executeProviderSearch(
        { query: "test query", freshness: "invalid" },
        "tavily",
      );
      const body = jsonObjectSchema.parse(http.lastCall()?.body);
      expect(body.time_range).toBeUndefined();
    });

    test("handles 401 unauthorized", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", { status: 401, body: "Unauthorized" });

      const result = await executeProviderSearch({ query: "test" }, "tavily");
      expect(result.isError).toBe(true);
      expect(result.content).toContain("Invalid or expired");
    });

    test("retries on 429 and succeeds", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", [
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        {
          status: 429,
          body: "Too Many Requests",
          headers: { "Retry-After": "0.01" },
        },
        {
          status: 200,
          body: {
            results: [
              {
                title: "Found it",
                url: "https://example.com/found",
                content: "Found it with Tavily",
              },
            ],
          },
        },
      ]);

      const result = await executeProviderSearch({ query: "test" }, "tavily");
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Found it with Tavily");
      expect(http.callCount()).toBe(3);
    });

    test("surfaces the friendly backend copy on network errors", async () => {
      const http = mockHttp();
      http.on("api.tavily.com", new TypeError("fetch failed"));

      const result = await executeProviderSearch({ query: "test" }, "tavily");
      expect(result.isError).toBe(true);
      expect(result.content).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
      expect(http.callCount()).toBe(1);
    });
  });
});

const BRAVE_KEY = credentialKey("brave", "api_key");
const PERPLEXITY_KEY = credentialKey("perplexity", "api_key");
const TAVILY_KEY = credentialKey("tavily", "api_key");

describe("web_search activity metadata", () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    seedWebSearch(undefined, "perplexity");
    secureKeys.delete(BRAVE_KEY);
    secureKeys.delete(PERPLEXITY_KEY);
    secureKeys.delete(TAVILY_KEY);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // Return type is `any` so assertions can poke at provider-specific
  // metadata shapes without narrowing at every site.
  function execute(input: Record<string, unknown>): any {
    return webSearchTool.execute(input, {
      conversationId: "test-conversation",
      workingDir: "/tmp",
      trustClass: "unknown",
    });
  }

  // ---- Brave --------------------------------------------------------------

  test("Brave populates webSearch metadata on success", async () => {
    seedWebSearch(undefined, "brave");
    secureKeys.set(BRAVE_KEY, "brave-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: "Brave One",
                  url: "https://example.com/one",
                  description: "First Brave result",
                  age: "1 day ago",
                },
                {
                  title: "Brave Two",
                  url: "https://other.example.org/two",
                  description: "Second result",
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "brave query" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("brave");
    expect(meta.query).toBe("brave query");
    expect(meta.resultCount).toBe(2);
    expect(typeof meta.durationMs).toBe("number");
    expect(meta.errorMessage).toBeUndefined();
    expect(meta.results[0].rank).toBe(1);
    expect(meta.results[0].title).toBe("Brave One");
    expect(meta.results[0].url).toBe("https://example.com/one");
    expect(meta.results[0].domain).toBe("example.com");
    expect(meta.results[0].snippet).toBe("First Brave result");
    expect(meta.results[0].age).toBe("1 day ago");
    expect(meta.results[1].rank).toBe(2);
    expect(meta.results[1].domain).toBe("other.example.org");
  });

  test("Brave populates errorMessage and empty results on auth failure", async () => {
    seedWebSearch(undefined, "brave");
    secureKeys.set(BRAVE_KEY, "bad-key");
    globalThis.fetch = fetchMock(
      async () => new Response("Forbidden", { status: 403 }),
    );

    const result = await execute({ query: "brave fail" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("brave");
    expect(meta.resultCount).toBe(0);
    expect(meta.results).toEqual([]);
    expect(meta.errorMessage).toContain("Invalid or expired Brave Search");
  });

  // ---- Perplexity ---------------------------------------------------------

  test("Perplexity populates webSearch metadata from citations", async () => {
    secureKeys.set(PERPLEXITY_KEY, "pplx-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: "answer text" } }],
            citations: [
              "https://typescriptlang.org/docs",
              "https://example.com/article",
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "perplexity query" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("perplexity");
    expect(meta.query).toBe("perplexity query");
    expect(meta.resultCount).toBe(2);
    expect(meta.results[0].rank).toBe(1);
    expect(meta.results[0].url).toBe("https://typescriptlang.org/docs");
    expect(meta.results[0].domain).toBe("typescriptlang.org");
    expect(meta.results[0].title).toBe("");
    expect(meta.results[0].snippet).toBeUndefined();
    expect(meta.results[1].domain).toBe("example.com");
  });

  test("Perplexity populates errorMessage on rate-limit exhaustion", async () => {
    secureKeys.set(PERPLEXITY_KEY, "pplx-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response("Too Many Requests", {
          status: 429,
          headers: { "retry-after": "0.01" },
        }),
    );

    const result = await execute({ query: "rate limited" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("perplexity");
    expect(meta.resultCount).toBe(0);
    expect(meta.results).toEqual([]);
    // Post-retry rate limits now surface the centralized friendly recoverable
    // copy (ATL-727) rather than provider-specific rate-limit wording.
    expect(meta.errorMessage).toBe(WEB_SEARCH_BACKEND_FAILURE_MESSAGE);
  });

  // ---- Tavily -------------------------------------------------------------

  test("Tavily populates webSearch metadata with favicon and score", async () => {
    seedWebSearch(undefined, "tavily");
    secureKeys.set(TAVILY_KEY, "tvly-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                title: "Tavily One",
                url: "https://docs.example.com/page",
                content: "Tavily snippet text",
                score: 0.87,
                favicon: "https://docs.example.com/favicon.ico",
              },
              {
                title: "Tavily Two",
                url: "https://blog.example.org/post",
                content: "Second tavily content",
                score: 0.42,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "tavily query" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("tavily");
    expect(meta.resultCount).toBe(2);
    expect(meta.results[0].rank).toBe(1);
    expect(meta.results[0].title).toBe("Tavily One");
    expect(meta.results[0].url).toBe("https://docs.example.com/page");
    expect(meta.results[0].domain).toBe("docs.example.com");
    expect(meta.results[0].faviconUrl).toBe(
      "https://docs.example.com/favicon.ico",
    );
    expect(meta.results[0].snippet).toBe("Tavily snippet text");
    expect(meta.results[0].score).toBe(0.87);
    // PR 5 backfills a synthesized favicon URL via Google s2 when the
    // provider doesn't supply one, so this result now has a faviconUrl too.
    expect(meta.results[1].faviconUrl).toContain("google.com/s2/favicons");
    expect(meta.results[1].score).toBe(0.42);
  });

  test("Tavily falls back to url for missing title", async () => {
    seedWebSearch(undefined, "tavily");
    secureKeys.set(TAVILY_KEY, "tvly-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                url: "https://example.net/article",
                content: "No title here",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "no title" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.results[0].title).toBe("https://example.net/article");
    expect(meta.results[0].domain).toBe("example.net");
  });

  test("Tavily falls back to url for empty string title", async () => {
    seedWebSearch(undefined, "tavily");
    secureKeys.set(TAVILY_KEY, "tvly-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                title: "",
                url: "https://example.net/empty-title",
                content: "Empty title",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "empty title" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.results[0].title).toBe("https://example.net/empty-title");
  });

  test("Tavily falls back to url for whitespace-only title", async () => {
    seedWebSearch(undefined, "tavily");
    secureKeys.set(TAVILY_KEY, "tvly-key");
    globalThis.fetch = fetchMock(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                title: "   ",
                url: "https://example.net/whitespace-title",
                content: "Whitespace title",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const result = await execute({ query: "whitespace title" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.results[0].title).toBe("https://example.net/whitespace-title");
  });

  test("Tavily populates errorMessage on auth failure", async () => {
    seedWebSearch(undefined, "tavily");
    secureKeys.set(TAVILY_KEY, "bad-key");
    globalThis.fetch = fetchMock(
      async () => new Response("Unauthorized", { status: 401 }),
    );

    const result = await execute({ query: "tavily fail" });
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("tavily");
    expect(meta.resultCount).toBe(0);
    expect(meta.results).toEqual([]);
    expect(meta.errorMessage).toContain("Invalid or expired Tavily");
  });

  // ---- Top-level error paths ---------------------------------------------

  test("top-level catch populates activityMetadata with errorMessage", async () => {
    seedWebSearch(undefined, "perplexity");
    secureKeys.set(PERPLEXITY_KEY, "pplx-key");
    globalThis.fetch = fetchMock(async () => {
      throw new Error("network down");
    });

    const result = await execute({ query: "catch query" });
    expect(result.isError).toBe(true);
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("perplexity");
    expect(meta.query).toBe("catch query");
    expect(meta.resultCount).toBe(0);
    expect(meta.results).toEqual([]);
    expect(meta.errorMessage).toContain("network down");
    expect(typeof meta.durationMs).toBe("number");
  });

  test("no-API-key branch populates activityMetadata with errorMessage", async () => {
    seedWebSearch(undefined, "perplexity");
    // All provider keys remain undefined from beforeEach.

    const result = await execute({ query: "no key query" });
    expect(result.isError).toBe(true);
    const meta = result.activityMetadata?.webSearch;
    expect(meta).toBeDefined();
    expect(meta.provider).toBe("perplexity");
    expect(meta.query).toBe("no key query");
    expect(meta.resultCount).toBe(0);
    expect(meta.results).toEqual([]);
    expect(meta.errorMessage).toContain("No web search API key configured");
    expect(typeof meta.durationMs).toBe("number");
  });
});
