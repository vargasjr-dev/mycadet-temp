import { describe, expect, test } from "bun:test";
import { beforeEach, mock } from "bun:test";

import { getObjectProperty } from "../../util/object.js";
import type { Message } from "../types.js";
import {
  extractOnlyList,
  OpenRouterProvider,
  withOpenRouterBodyExtras,
} from "./client.js";

/** Expose the protected `buildExtraCreateParams` hook for assertion. */
class ProbeOpenRouterProvider extends OpenRouterProvider {
  probeExtras = this.buildExtraCreateParams.bind(this);
}

describe("OpenRouter provider.only plumbing", () => {
  describe("extractOnlyList", () => {
    test("returns the list when present and well-formed", () => {
      expect(
        extractOnlyList({ openrouter: { only: ["Anthropic", "Google"] } }),
      ).toEqual(["Anthropic", "Google"]);
    });

    test("filters empty strings and non-strings", () => {
      expect(
        extractOnlyList({
          openrouter: { only: ["Anthropic", "", 42, null, "Google"] },
        }),
      ).toEqual(["Anthropic", "Google"]);
    });

    test("returns [] when openrouter/only is absent or malformed", () => {
      expect(extractOnlyList(undefined)).toEqual([]);
      expect(extractOnlyList({})).toEqual([]);
      expect(extractOnlyList({ openrouter: {} })).toEqual([]);
      expect(extractOnlyList({ openrouter: { only: "Anthropic" } })).toEqual(
        [],
      );
    });
  });

  describe("withOpenRouterBodyExtras", () => {
    test("moves openrouter.only into top-level provider on config", () => {
      const result = withOpenRouterBodyExtras({
        config: {
          model: "anthropic/claude-opus-4.7",
          openrouter: { only: ["Anthropic"] },
        },
      });
      expect(result?.config).toEqual({
        model: "anthropic/claude-opus-4.7",
        provider: { only: ["Anthropic"] },
      });
      expect(getObjectProperty(result?.config, "openrouter")).toBe(undefined);
    });

    test("returns options unchanged when only list is empty", () => {
      const options = {
        config: {
          model: "anthropic/claude-opus-4.7",
          openrouter: { only: [] },
        },
      };
      expect(withOpenRouterBodyExtras(options)).toBe(options);
    });

    test("returns options unchanged when config is absent", () => {
      expect(withOpenRouterBodyExtras(undefined)).toBe(undefined);
      const options = {};
      expect(withOpenRouterBodyExtras(options)).toBe(options);
    });

    test("preserves unrelated config fields", () => {
      const result = withOpenRouterBodyExtras({
        config: {
          model: "anthropic/claude-opus-4.7",
          max_tokens: 1024,
          effort: "high",
          openrouter: { only: ["Anthropic"] },
        },
      });
      expect(result?.config).toEqual({
        model: "anthropic/claude-opus-4.7",
        max_tokens: 1024,
        effort: "high",
        provider: { only: ["Anthropic"] },
      });
    });
  });

  describe("buildExtraCreateParams (OpenAI-compat path)", () => {
    test("emits provider.only in extras when config has openrouter.only", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({
        config: { openrouter: { only: ["xAI"] } },
      });
      expect(extras).toEqual({
        provider: { only: ["xAI"] },
      });
    });

    test("omits reasoning and provider when config is empty", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({ config: {} });
      expect(extras).toEqual({});
      expect(extras.provider).toBe(undefined);
      expect(extras.reasoning).toBe(undefined);
    });

    test("enables thinking with default detailed summary alongside provider.only", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({
        config: {
          thinking: { type: "adaptive" },
          openrouter: { only: ["xAI"] },
        },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, summary: "detailed" },
        provider: { only: ["xAI"] },
      });
    });

    test("disabled thinking omits reasoning entirely", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({
        config: {
          thinking: { type: "disabled" },
          openrouter: { only: ["xAI"] },
        },
      });
      expect(extras).toEqual({
        provider: { only: ["xAI"] },
      });
      expect(extras.reasoning).toBe(undefined);
    });

    test("nests effort under reasoning and maps `max` to xhigh", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "moonshotai/kimi-k2.6",
      );
      const extras = provider.probeExtras({
        config: {
          thinking: { enabled: true },
          effort: "max",
        },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, effort: "xhigh", summary: "detailed" },
      });
    });

    test("honors a per-call summary override", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "moonshotai/kimi-k2.6",
      );
      const extras = provider.probeExtras({
        config: {
          thinking: { enabled: true },
          openrouter: { reasoning: { summary: "concise" } },
        },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, summary: "concise" },
      });
    });

    test("effort without thinking does not emit reasoning", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({
        config: { thinking: { type: "disabled" }, effort: "low" },
      });
      expect(extras.reasoning).toBe(undefined);
    });

    test("disabled thinking with effort none leaves the opt-out to the flat reasoning_effort field", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({
        config: { thinking: { type: "disabled" }, effort: "none" },
      });
      expect(extras).toEqual({});
    });

    test("omitting reasoning avoids 400 from reasoning-only models like DeepSeek R1", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "deepseek/deepseek-r1-0528",
      );
      const extras = provider.probeExtras({
        config: { thinking: { type: "disabled" } },
      });
      expect(extras.reasoning).toBe(undefined);
    });

    test("ignores an invalid summary override and falls back to detailed", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "moonshotai/kimi-k2.6",
      );
      const extras = provider.probeExtras({
        config: {
          thinking: { enabled: true },
          openrouter: { reasoning: { summary: "verbose" } },
        },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, summary: "detailed" },
      });
    });
  });

  describe("per-model reasoning-effort ceiling", () => {
    test("clamps an inherited max effort down to high for grok-4.5", () => {
      const provider = new ProbeOpenRouterProvider("fake-key", "x-ai/grok-4.5");
      const extras = provider.probeExtras({
        config: { thinking: { enabled: true }, effort: "max" },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, effort: "high", summary: "detailed" },
      });
    });

    test("clamps an inherited xhigh effort down to high for grok-4.5", () => {
      const provider = new ProbeOpenRouterProvider("fake-key", "x-ai/grok-4.5");
      const extras = provider.probeExtras({
        config: { thinking: { enabled: true }, effort: "xhigh" },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, effort: "high", summary: "detailed" },
      });
    });

    test("leaves an effort at or below the grok-4.5 ceiling untouched", () => {
      const provider = new ProbeOpenRouterProvider("fake-key", "x-ai/grok-4.5");
      const extras = provider.probeExtras({
        config: { thinking: { enabled: true }, effort: "low" },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, effort: "low", summary: "detailed" },
      });
    });

    test("leaves models without a catalog ceiling on the provider default (xhigh)", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "x-ai/grok-4.20",
      );
      const extras = provider.probeExtras({
        config: { thinking: { enabled: true }, effort: "max" },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, effort: "xhigh", summary: "detailed" },
      });
    });

    test("keys the ceiling off a per-call model override, not the constructor model", () => {
      const provider = new ProbeOpenRouterProvider(
        "fake-key",
        "moonshotai/kimi-k2.6",
      );
      const extras = provider.probeExtras({
        config: {
          model: "x-ai/grok-4.5",
          thinking: { enabled: true },
          effort: "max",
        },
      });
      expect(extras).toEqual({
        reasoning: { enabled: true, effort: "high", summary: "detailed" },
      });
    });
  });
});

/**
 * Routing of OpenRouter `openai/*` models with explicit prompt caching onto
 * the Responses transport: flagged models hit `/responses` with cache params,
 * attribution headers, and `provider.only` pass-through; unflagged and
 * native-web-search traffic stays on chat completions.
 */

// ---------------------------------------------------------------------------
// Mock openai module — must be before importing the provider. Captures both
// the chat-completions and Responses surfaces so routing is observable.
// ---------------------------------------------------------------------------

let chatCalls: Array<Record<string, unknown>> = [];
let responsesCalls: Array<Record<string, unknown>> = [];
let lastResponsesOptions: Record<string, unknown> | null = null;
let lastConstructorOptions: Record<string, unknown> | null = null;

// Import after mocking

function userMsg(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

beforeEach(() => {
  chatCalls = [];
  responsesCalls = [];
  lastResponsesOptions = null;
  lastConstructorOptions = null;
});

describe("OpenRouter Responses transport routing", () => {
  test("flagged openai/* model routes to /responses with cache params", async () => {
    const provider = new OpenRouterProvider("sk-or-test", "openai/gpt-5.6-sol");
    await provider.sendMessage([userMsg("hi")], {
      config: { promptCacheKey: "conv-1" },
    });

    expect(chatCalls).toHaveLength(0);
    expect(responsesCalls).toHaveLength(1);
    const params = responsesCalls[0];
    expect(params.model).toBe("openai/gpt-5.6-sol");
    expect(params.prompt_cache_options).toEqual({ mode: "explicit" });
    expect(params.prompt_cache_key).toBe("conv-1");
    expect(JSON.stringify(params.input)).toContain("prompt_cache_breakpoint");
    // The delegate targets OpenRouter, not api.openai.com.
    expect(lastConstructorOptions?.baseURL).toBe(
      "https://openrouter.ai/api/v1",
    );
  });

  test("sends OpenRouter app-attribution headers on /responses requests", async () => {
    const provider = new OpenRouterProvider(
      "sk-or-test",
      "openai/gpt-5.6-luna",
    );
    await provider.sendMessage([userMsg("hi")]);

    expect(responsesCalls).toHaveLength(1);
    expect(lastResponsesOptions?.headers).toEqual(
      expect.objectContaining({
        "HTTP-Referer": "https://mycadet.ai",
        "X-OpenRouter-Title": "Cadet",
      }),
    );
  });

  test("openrouter.only becomes provider.only on the /responses body", async () => {
    const provider = new OpenRouterProvider(
      "sk-or-test",
      "openai/gpt-5.6-terra",
    );
    await provider.sendMessage([userMsg("hi")], {
      config: { openrouter: { only: ["OpenAI"] } },
    });

    expect(responsesCalls).toHaveLength(1);
    expect(responsesCalls[0].provider).toEqual({ only: ["OpenAI"] });
  });

  test("model override onto a flagged model routes to /responses", async () => {
    const provider = new OpenRouterProvider("sk-or-test", "x-ai/grok-4.20");
    await provider.sendMessage([userMsg("hi")], {
      config: { model: "openai/gpt-5.6-luna" },
    });

    expect(chatCalls).toHaveLength(0);
    expect(responsesCalls).toHaveLength(1);
    expect(responsesCalls[0].model).toBe("openai/gpt-5.6-luna");
  });

  test("unflagged models stay on chat completions", async () => {
    const provider = new OpenRouterProvider("sk-or-test", "x-ai/grok-4.20");
    await provider.sendMessage([userMsg("hi")]);

    expect(responsesCalls).toHaveLength(0);
    expect(chatCalls).toHaveLength(1);
    expect(chatCalls[0].model).toBe("x-ai/grok-4.20");
  });

  test("unflagged openai/* models stay on chat completions", async () => {
    const provider = new OpenRouterProvider("sk-or-test", "openai/gpt-5.5");
    await provider.sendMessage([userMsg("hi")]);

    expect(responsesCalls).toHaveLength(0);
    expect(chatCalls).toHaveLength(1);
  });

  test("native web search keeps flagged models on chat completions", async () => {
    const provider = new OpenRouterProvider(
      "sk-or-test",
      "openai/gpt-5.6-sol",
      { useNativeWebSearch: true },
    );
    await provider.sendMessage([userMsg("hi")]);

    expect(responsesCalls).toHaveLength(0);
    expect(chatCalls).toHaveLength(1);
  });
});

mock.module("openai", () => ({
  default: class MockOpenAI {
    constructor(opts: Record<string, unknown>) {
      lastConstructorOptions = opts;
    }
    chat = {
      completions: {
        create: async (params: Record<string, unknown>) => {
          chatCalls.push(params);
          return {
            [Symbol.asyncIterator]: async function* () {
              yield {
                choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
                model: String(params.model),
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              };
            },
          };
        },
      },
    };
    responses = {
      create: async (
        params: Record<string, unknown>,
        options?: Record<string, unknown>,
      ) => {
        responsesCalls.push(params);
        lastResponsesOptions = options ?? null;
        return {
          [Symbol.asyncIterator]: async function* () {
            yield { type: "response.output_text.delta", delta: "ok" };
            yield {
              type: "response.completed",
              response: {
                model: String(params.model),
                status: "completed",
                output: [],
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            };
          },
        };
      },
    };
  },
}));
