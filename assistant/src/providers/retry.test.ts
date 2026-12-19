import assert from "node:assert/strict";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { CODE_DEFAULT_PROFILE_ENTRIES } from "../config/default-profile-catalog.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { resetSubagentAttributionCacheForTests } from "../usage/subagent-attribution.js";
import { ProviderError } from "../util/errors.js";
import * as retryUtil from "../util/retry.js";
import {
  recordFallbackServed,
  resetFallbackBreaker,
  shouldSkipPrimary,
} from "./fallback-breaker.js";
import { malformedToolCallError } from "./malformed-tool-call.js";
import { RetryProvider } from "./retry.js";
import type {
  Message,
  Provider,
  ProviderResponse,
  SendMessageOptions,
} from "./types.js";
import { ContextOverflowError } from "./types.js";

// ── Module mocks ────────────────────────────────────────────────────────────
//
// Mutable test fixtures for `getConfig()`. Each test rebuilds the relevant
// pieces via `setLlmConfig(...)` before exercising the path. The mock is
// registered once and reads from these closures so subsequent tests don't
// need to remock the module.
// Provider registry mock. Tests populate `mockProviders` via `beforeEach` /
// per-test `set` so `getProvider(name)` can return the right stub.
const capturedStringSchema = z.string();

const mockProviders = new Map<string, { name: string }>();

mock.module("./registry.js", () => ({
  getProvider: (name: string) => {
    const p = mockProviders.get(name);
    if (!p) {
      throw new Error(`unknown provider: ${name}`);
    }
    return p;
  },
  initializeProviders: async () => {},
  listProviders: () => Array.from(mockProviders.values()),
}));

// ── Imports (after mocks) ───────────────────────────────────────────────────

// Side-effect import: ensures `provider-send-message.ts` (and its transitive
// `connection-resolution` + `registry`) are loaded in a deterministic order
// across the test suite. Without this, bun's module loader has produced
// "Export named 'clearConnectionProviderCache' not found" errors when this
// file runs before others that mock `registry.js`.
import "./provider-send-message.js";

// ── Test fixtures ──────────────────────────────────────────────────────────

const DUMMY_MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "hello" }] },
];

function makeResponse(model: string): ProviderResponse {
  return {
    content: [{ type: "text", text: "ok" }],
    model,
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
      const config = options?.config;
      return makeResponse(config?.model ?? "default-model");
    },
  };
}

function setLlmConfig(raw: unknown): void {
  // Seed the raw fixture; the real loader schema-merges it over defaults, the
  // same cascade `getConfig().llm` produces in production.
  setConfig("llm", raw);
}

beforeEach(() => {
  setConfig("llm", {});
  mockProviders.clear();
});

// ── RetryProvider — call-site path ──────────────────────────────────────────

describe("RetryProvider — callSite resolution", () => {
  test("resolves provider/model/maxTokens from llm.callSites.<id>", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
          maxTokens: 4096,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("claude-haiku-4-5-20251001");
    expect(config.max_tokens).toBe(4096);
    // Both opt-in routing keys are stripped before delegating downstream.
    expect(config.callSite).toBeUndefined();
    expect(config.modelIntent).toBeUndefined();
  });

  test("stamps OpenCode support headers and strips conversationId", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "opencode",
          model: "mimo-v2.5-free",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("opencode", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval", conversationId: "conv-xyz" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    const headers = config.requestHeaders;
    assert(headers, "Expected request headers");
    expect(config.conversationId).toBeUndefined();
    expect(headers["x-opencode-session"]).toBe("conv-xyz");
    expect(headers["x-opencode-request"]).toBeDefined();
    expect(headers).not.toHaveProperty("session_id");
  });

  test("stamps a stable fallback session on OpenCode calls with no conversation", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "opencode",
          model: "mimo-v2.5-free",
        },
      },
    });

    const seen: SendMessageOptions[] = [];
    const wrapped = new RetryProvider(
      makeProvider("opencode", (options) => {
        seen.push(options!);
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });
    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval", conversationId: "   " },
    });

    const sessions = seen.map(
      (options) => options.config?.requestHeaders?.["x-opencode-session"],
    );
    expect(sessions[0]).toMatch(/\S/);
    expect(sessions[1]).toBe(sessions[0]!);
    for (const options of seen) {
      const config = options.config;
      assert(config, "Expected provider configuration");
      const headers = config.requestHeaders;
      assert(headers, "Expected request headers");
      expect(headers["x-opencode-request"]).toMatch(/\S/);
      expect(headers).not.toHaveProperty("session_id");
      expect(config.conversationId).toBeUndefined();
    }
  });

  test("does not stamp OpenCode headers on openai-compatible", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "openai-compatible",
          model: "local-model",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openai-compatible", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval", conversationId: "conv-xyz" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.requestHeaders).toBeUndefined();
    expect(config.conversationId).toBeUndefined();
  });

  test("strips conversationId before delegating to the inner provider", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval", conversationId: "conv-123" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.conversationId).toBeUndefined();
  });

  test("strips usageRunId before delegating to the inner provider", async () => {
    setLlmConfig({
      callSites: {
        workflowLeaf: {
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "workflowLeaf", usageRunId: "wf-run-1" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.usageRunId).toBeUndefined();
  });

  test("attaches sanitized stable attribution headers only when enabled", async () => {
    setLlmConfig({
      profiles: {
        "conversation-profile": {
          provider: "anthropic",
          model: "claude-profile",
          source: "user",
        },
      },
      callSites: {
        memoryRetrieval: {
          provider: "openai",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openai", (options) => {
        seen = options;
      }),
      { forwardUsageAttributionHeaders: true },
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: {
        callSite: "memoryRetrieval",
        overrideProfile: "conversation-profile",
      },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.usageAttributionHeaders).toEqual({
      "X-Cadet-LLM-Call-Site": "memoryRetrieval",
      "X-Cadet-Inference-Profile": "conversation-profile",
      "X-Cadet-Inference-Profile-Source": "conversation",
      "X-Cadet-Resolved-Provider": "openai",
      "X-Cadet-Resolved-Model": "claude-profile",
    });
    expect(
      config.usageAttributionHeaders?.["X-Cadet-LLM-Call-Site-Label"],
    ).toBeUndefined();
  });

  // Delegated-work attribution on the authoritative billing path. Every
  // subagent variety shares `llm_call_site = "subagentSpawn"`, so these two
  // orthogonal headers are what let rated usage be decomposed by variety.
  test("forwards subagent role and spawn mode headers for a subagent conversation", async () => {
    await initializeDb();
    resetSubagentAttributionCacheForTests();
    getDb().run(
      `INSERT INTO conversations (id, conversation_type, created_at, updated_at, subagent_role, subagent_spawn_mode)
       VALUES ('conv-retry-advisor', 'background', 1000, 1000, 'advisor', 'advisor_consult')`,
    );
    setLlmConfig({
      callSites: { subagentSpawn: { provider: "openai", model: "gpt-sub" } },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openai", (options) => {
        seen = options;
      }),
      { forwardUsageAttributionHeaders: true },
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: {
        callSite: "subagentSpawn",
        conversationId: "conv-retry-advisor",
      },
    });

    const headers = seen?.config?.usageAttributionHeaders;
    assert(headers, "Expected usage attribution headers");
    expect(headers["X-Cadet-Subagent-Role"]).toBe("advisor");
    expect(headers["X-Cadet-Subagent-Spawn-Mode"]).toBe("advisor_consult");
  });

  test("omits subagent headers for a conversation that is not a subagent", async () => {
    await initializeDb();
    resetSubagentAttributionCacheForTests();
    getDb().run(
      `INSERT INTO conversations (id, conversation_type, created_at, updated_at)
       VALUES ('conv-retry-plain', 'standard', 1000, 1000)`,
    );
    setLlmConfig({
      callSites: { subagentSpawn: { provider: "openai", model: "gpt-sub" } },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openai", (options) => {
        seen = options;
      }),
      { forwardUsageAttributionHeaders: true },
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "subagentSpawn", conversationId: "conv-retry-plain" },
    });

    const headers = seen?.config?.usageAttributionHeaders;
    assert(headers, "Expected usage attribution headers");
    expect(headers["X-Cadet-Subagent-Role"]).toBeUndefined();
    expect(headers["X-Cadet-Subagent-Spawn-Mode"]).toBeUndefined();
  });

  test("omits attribution headers by default for direct provider transports", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "openai",
          model: "gpt-default",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openai", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.usageAttributionHeaders).toBeUndefined();
    expect(config.callSite).toBeUndefined();
  });

  test("stamps the balanced-anchor profile attribution on a direct model fragment", async () => {
    // `vision` carries a direct provider/model fragment (no profile pin). The
    // chain still needs a named winner, so it anchors at the code-owned
    // `balanced` profile (source "default") and the attribution headers carry
    // both the anchor profile and the fragment's resolved identity.
    setLlmConfig({
      callSites: {
        vision: {
          provider: "openai",
          model: "gpt-default",
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openai", (options) => {
        seen = options;
      }),
      { forwardUsageAttributionHeaders: true },
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "vision" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.usageAttributionHeaders).toEqual({
      "X-Cadet-LLM-Call-Site": "vision",
      "X-Cadet-Resolved-Provider": "openai",
      "X-Cadet-Resolved-Model": "gpt-default",
      "X-Cadet-Inference-Profile": "balanced",
      "X-Cadet-Inference-Profile-Source": "default",
    });
  });

  test("anchors an unpinned call site at the default provider's balanced profile", async () => {
    // No `callSites.memoryRetrieval` entry and no workspace profiles: the
    // single-winner chain's last rung is the code-owned `balanced` anchor
    // (#1105 retired the per-call-site default profile intents).
    setLlmConfig({});

    const expected = CODE_DEFAULT_PROFILE_ENTRIES.balanced;
    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider(capturedStringSchema.parse(expected.provider), (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe(capturedStringSchema.parse(expected.model));
    expect(config.max_tokens).toBe(expected.maxTokens);
  });

  test("latency-sensitive live-voice call sites keep their low-effort, no-thinking tuning", async () => {
    // The live-voice sites ship a tuning fragment (effort low, thinking
    // disabled) layered over the chain's winner — the `balanced` anchor since
    // #1105 retired the per-call-site profile pins. Time-to-first-token still
    // comes from the tuning, not from a per-site profile.
    setLlmConfig({});

    const expected = CODE_DEFAULT_PROFILE_ENTRIES.balanced;
    for (const callSite of [
      "voiceFrontDoor",
      "voiceProgressNarration",
    ] as const) {
      let seen: SendMessageOptions | undefined;
      // Balanced's model is a Fireworks id: the stub is named for that
      // resolved upstream, whose transport strips thinking outright.
      const wrapped = new RetryProvider(
        makeProvider("fireworks", (options) => {
          seen = options;
        }),
      );

      await wrapped.sendMessage(DUMMY_MESSAGES, { config: { callSite } });

      const config = seen?.config;
      assert(config, "Expected provider configuration");
      expect(config.model).toBe(capturedStringSchema.parse(expected.model));
      expect(config.effort).toBe("low");
      expect(config.thinking).toBeUndefined();
    }
  });

  test("memory-v3 selection does not inherit high effort", async () => {
    setLlmConfig({ default: { provider: "anthropic" } });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryV3SelectL2" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("low");
    expect(config.thinking).toEqual({ type: "disabled" });
    expect(config.temperature).toBe(0);
  });

  test("propagates resolved effort/speed/temperature; omits server-side fields", async () => {
    setLlmConfig({
      callSites: {
        heartbeatAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "high",
          speed: "fast",
          temperature: 0.7,
          thinking: { enabled: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "heartbeatAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("high");
    expect(config.speed).toBe("fast");
    expect(config.temperature).toBe(0.7);
    expect(config.thinking).toEqual({ type: "disabled" });
    // `contextWindow` and `provider` are server-side concerns and must NOT
    // leak into the per-call provider config — Anthropic rejects unknown
    // fields with `{type:"invalid_request_error", message:"contextWindow:
    // Extra inputs are not permitted"}`. Provider routing is handled by
    // CallSiteRoutingProvider; contextWindow is consumed by the agent loop
    // from the effective per-call-site/profile context resolver.
    expect(config.contextWindow).toBeUndefined();
    expect(config.provider).toBeUndefined();
  });

  test("converts resolved thinking config to Anthropic wire-format `{ type: 'adaptive' }` when enabled", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    // Must be the Anthropic SDK's `ThinkingConfigAdaptive` shape, NOT the
    // schema-shape `{ enabled, streamThinking }`. The Anthropic client spreads
    // `restConfig` directly into `Anthropic.MessageStreamParams` and the SDK
    // only accepts the `{ type: ... }` discriminator.
    expect(config.thinking).toEqual({ type: "adaptive" });
  });

  test("converts disabled thinking to Anthropic wire-format `{ type: 'disabled' }`", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "disabled" });
  });

  test("does NOT propagate temperature when resolved value is null (schema default)", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          // `temperature` is unset — resolves to the schema default `null`,
          // meaning "let provider pick".
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    // Must NOT be set — null would either trigger a wire error or override
    // sensible provider defaults. Mirrors the legacy non-callSite path which
    // never sets `temperature` on `providerConfig`.
    expect(config.temperature).toBeUndefined();
    expect("temperature" in config).toBe(false);
  });

  test("propagates temperature when explicitly set in resolved config", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          // Thinking disabled so the thinking/temperature conflict guard
          // doesn't fire — that guard (Anthropic 400 backstop) has dedicated
          // coverage further down.
          thinking: { enabled: false },
          temperature: 0.5,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.temperature).toBe(0.5);
  });

  test("forwards resolved topP to wire `top_p` (non-thinking provider)", async () => {
    // `topP` (schema, camelCase) renames to `top_p` on the wire, mirroring
    // `maxTokens`→`max_tokens`. Fireworks has no thinking constraint, so the
    // value passes straight through.
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "fireworks",
          model: "fireworks-model",
          topP: 0.95,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("fireworks", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.top_p).toBe(0.95);
  });

  test("does NOT forward top_p when resolved topP is null (schema default)", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "fireworks",
          model: "fireworks-model",
          // `topP` is unset — resolves to the schema default `null`, meaning
          // "let provider pick".
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("fireworks", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    // Must NOT be set — `top_p: null` would either be a wire error or override
    // sensible provider defaults, mirroring the `temperature` handling.
    expect(config.top_p).toBeUndefined();
    expect("top_p" in config).toBe(false);
  });

  test("strips unsupported speed and thinking fields for Fireworks", async () => {
    setLlmConfig({
      callSites: {
        memoryRetrieval: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          effort: "high",
          speed: "fast",
          thinking: { enabled: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    // Fireworks uses the OpenAI-compatible transport; speed and thinking stay
    // out of the downstream config.
    const wrapped = new RetryProvider(
      makeProvider("fireworks", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "memoryRetrieval" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.speed).toBeUndefined();
    expect(config.thinking).toBeUndefined();
    // Model still comes through.
    expect(config.model).toBe("claude-opus-4-7");
  });

  test("disabled thinking forces effort none before Fireworks strips thinking", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "fireworks",
          model: "accounts/fireworks/models/glm-5p2",
          effort: "high",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("fireworks", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toBeUndefined();
    expect(config.effort).toBe("none");
  });

  test("disabled thinking forces effort none for OpenRouter and keeps the wire thinking config", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "x-ai/grok-4",
          effort: "high",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openrouter", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("none");
    // OpenRouter is thinking-aware: the wire-shape config still flows down so
    // the client can decide its nested `reasoning` emission.
    expect(config.thinking).toEqual({ type: "disabled" });
  });

  test("disabled thinking forces effort none for the Vercel AI Gateway", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "vercel-ai-gateway",
          model: "xai/grok-4",
          effort: "max",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("vercel-ai-gateway", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("none");
    expect(config.thinking).toEqual({ type: "disabled" });
  });

  test("disabled thinking keeps effort for gateway-delegated anthropic/* models", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "anthropic/claude-opus-4-8",
          effort: "high",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openrouter", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    // The Anthropic Messages delegate honors a disabled `thinking` natively;
    // `effort` keeps its Anthropic meaning and must match the direct
    // `anthropic` provider's behavior.
    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.effort).toBe("high");
    expect(config.thinking).toEqual({ type: "disabled" });
  });

  test("preserves thinking + level for Gemini provider", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "gemini",
          model: "gemini-3.5-flash",
          thinking: { enabled: true, streamThinking: true, level: "high" },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("gemini", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({
      type: "adaptive",
      level: "high",
      streamThinking: true,
    });
  });

  test("Gemini disabled thinking carries the wire `disabled` discriminator", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "gemini",
          model: "gemini-3.5-flash",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("gemini", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "disabled" });
  });

  test("scrubs Gemini-only thinking extras (level, streamThinking) for Anthropic", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true, level: "high" },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    // Anthropic's SDK rejects unknown keys inside the `thinking` object with
    // "Extra inputs are not permitted" — must be exactly `{ type }`.
    expect(config.thinking).toEqual({ type: "adaptive" });
  });

  test("explicit per-call config.model wins over resolved callSite model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: { provider: "anthropic", model: "resolved-model" },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", model: "explicit-override" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("explicit-override");
  });
});

// ── RetryProvider — Anthropic thinking + temperature conflict guard ─────────
//
// Anthropic 400s with "temperature may only be set to 1 when thinking is
// enabled or in adaptive mode" if a request combines extended thinking with
// `temperature` ≠ 1. We had three call sites ship with hardcoded
// per-call temperatures that exploded for Opus 4.x effort=high/xhigh
// profiles (PR #29560 fixed the call sites). This guard is a backstop: if a
// future call site reintroduces the same pattern, retry.ts drops the
// offending temperature instead of letting the request fail at the wire.

describe("RetryProvider — thinking/temperature conflict guard", () => {
  test("drops explicit non-1 temperature when thinking is enabled (Anthropic)", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      // Hardcoded per-call temperature — the pattern that caused the PR
      // #29560 bug class. Without the guard this would forward to Anthropic
      // and 400.
      config: { callSite: "mainAgent", temperature: 0.7 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "adaptive" });
    expect(config.temperature).toBeUndefined();
    expect("temperature" in config).toBe(false);
  });

  test("drops explicit temperature: 0 when thinking is enabled (Anthropic)", async () => {
    // Mirrors the recall-agent / retriever shape: `temperature: 0` for
    // determinism on a thinking-enabled profile. Same 400 risk, same fix.
    setLlmConfig({
      callSites: {
        recall: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "recall", temperature: 0 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "adaptive" });
    expect(config.temperature).toBeUndefined();
  });

  test("preserves temperature: 1 when thinking is enabled (Anthropic accepts it)", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", temperature: 1 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "adaptive" });
    expect(config.temperature).toBe(1);
  });

  test("preserves explicit temperature when thinking is disabled (Anthropic)", async () => {
    // The bug class only exists when thinking resolves enabled. With
    // thinking disabled, every temperature value is valid — the guard must
    // not fire.
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: false, streamThinking: false },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", temperature: 0.7 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "disabled" });
    expect(config.temperature).toBe(0.7);
  });

  test("drops temperature for OpenRouter when fronting an `anthropic/*` model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "anthropic/claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openrouter", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", temperature: 0.7 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("anthropic/claude-opus-4-7");
    expect(config.temperature).toBeUndefined();
  });

  test("preserves temperature for OpenRouter when fronting a non-Anthropic reasoning model", async () => {
    // OpenRouter's other reasoning models (xAI Grok, etc.) translate
    // `thinking` into the `reasoning` parameter via `buildExtraCreateParams`
    // and don't share Anthropic's temperature-must-be-1 constraint. The
    // guard must not over-reach.
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "x-ai/grok-4",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openrouter", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", temperature: 0.7 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("x-ai/grok-4");
    expect(config.temperature).toBe(0.7);
  });

  test("drops temperature for Vercel AI Gateway when fronting an `anthropic/*` model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "vercel-ai-gateway",
          model: "anthropic/claude-opus-4.6",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("vercel-ai-gateway", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", temperature: 0.7 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("anthropic/claude-opus-4.6");
    expect(config.temperature).toBeUndefined();
  });

  test("preserves temperature for Vercel AI Gateway when fronting a non-Anthropic model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "vercel-ai-gateway",
          model: "xai/grok-4.3",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("vercel-ai-gateway", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent", temperature: 0.7 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("xai/grok-4.3");
    expect(config.temperature).toBe(0.7);
  });

  test("guard does not fire when thinking has already been stripped by forced tool_choice", async () => {
    // `retry.ts` strips `thinking` when forced `tool_choice: { type: "tool" }`
    // is set on Anthropic — the guard runs after that step, so by the time
    // we check, `thinking` is gone and the temperature can stay.
    setLlmConfig({
      callSites: {
        trustRuleSuggestion: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: {
        callSite: "trustRuleSuggestion",
        temperature: 0.7,
        tool_choice: { type: "tool", name: "suggest_trust_rule" },
      },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toBeUndefined();
    expect(config.temperature).toBe(0.7);
  });
});

// ── RetryProvider — Anthropic thinking + top_p conflict guard ───────────────
//
// Anthropic rejects *any* `top_p` modification when extended thinking is
// enabled (same constraint family as `temperature` ≠ 1, but with no
// "=== 1 is fine" exception). This guard drops the offending `top_p` so the
// request goes through with Anthropic's default instead of 400ing at the wire.

describe("RetryProvider — thinking/top_p conflict guard", () => {
  test("drops top_p when thinking is enabled (Anthropic)", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
          topP: 0.95,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "adaptive" });
    expect(config.top_p).toBeUndefined();
    expect("top_p" in config).toBe(false);
  });

  test("drops top_p for OpenRouter when fronting an `anthropic/*` model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "anthropic/claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
          topP: 0.9,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("openrouter", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("anthropic/claude-opus-4-7");
    expect(config.top_p).toBeUndefined();
  });

  test("drops top_p for Vercel AI Gateway when fronting an `anthropic/*` model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "vercel-ai-gateway",
          model: "anthropic/claude-opus-4.6",
          thinking: { enabled: true, streamThinking: true },
          topP: 0.9,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("vercel-ai-gateway", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("anthropic/claude-opus-4.6");
    expect(config.top_p).toBeUndefined();
  });

  test("preserves top_p for Vercel AI Gateway when fronting a non-Anthropic model", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "vercel-ai-gateway",
          model: "xai/grok-4.3",
          thinking: { enabled: true, streamThinking: true },
          topP: 0.9,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("vercel-ai-gateway", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("xai/grok-4.3");
    expect(config.top_p).toBe(0.9);
  });

  test("preserves top_p when thinking is enabled on a non-Anthropic provider (fireworks)", async () => {
    // Fireworks (and other non-Anthropic providers) don't share Anthropic's
    // top_p-with-thinking constraint — the guard must not over-reach. Note
    // that fireworks strips `thinking` itself, but `top_p` stays.
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "fireworks",
          model: "fireworks-model",
          thinking: { enabled: true, streamThinking: true },
          topP: 0.95,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("fireworks", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.top_p).toBe(0.95);
  });

  test("preserves top_p when thinking is disabled (Anthropic)", async () => {
    setLlmConfig({
      callSites: {
        mainAgent: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: false, streamThinking: false },
          topP: 0.95,
        },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.thinking).toEqual({ type: "disabled" });
    expect(config.top_p).toBe(0.95);
  });
});

// ── RetryProvider — pre-resolved model fast-path ────────────────────────────

describe("RetryProvider — no callSite (pre-resolved config passes through)", () => {
  test("config without callSite is forwarded untouched (no llm.* lookup)", async () => {
    // Seed the llm config with values that, if accidentally consulted,
    // would clobber the explicit model. The pre-resolved fast-path must
    // ignore them entirely.
    setLlmConfig({
      profiles: {
        "leak-check": {
          source: "user",
          provider: "anthropic",
          model: "MUST-NOT-LEAK",
        },
      },
      activeProfile: "leak-check",
      callSites: {
        mainAgent: { model: "ALSO-MUST-NOT-LEAK" },
      },
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: { model: "explicit-model", max_tokens: 1234 },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("explicit-model");
    expect(config.max_tokens).toBe(1234);
    expect(config.model).not.toBe("MUST-NOT-LEAK");
    expect(config.model).not.toBe("ALSO-MUST-NOT-LEAK");
  });

  test("does not forward caller-supplied attribution headers without callSite", async () => {
    setLlmConfig({
      profiles: {
        "leak-check": {
          source: "user",
          provider: "anthropic",
          model: "MUST-NOT-LEAK",
        },
      },
      activeProfile: "leak-check",
    });

    let seen: SendMessageOptions | undefined;
    const wrapped = new RetryProvider(
      makeProvider("anthropic", (options) => {
        seen = options;
      }),
    );

    await wrapped.sendMessage(DUMMY_MESSAGES, {
      config: {
        model: "explicit-model",
        usageAttributionHeaders: {
          "X-Cadet-LLM-Call-Site": "injected",
        },
      },
    });

    const config = seen?.config;
    assert(config, "Expected provider configuration");
    expect(config.model).toBe("explicit-model");
    expect(config.usageAttributionHeaders).toBeUndefined();
  });
});

// Call-site dispatch is covered in provider-send-message.test.ts.

/**
 * Verifies that `RetryProvider.normalizeSendMessageOptions` copies
 * `selectionSeed` (the durable conversation id) into `promptCacheKey` for the
 * `openai` provider only — and never for providers whose clients spread config
 * into wire request bodies (Anthropic 400s unknown fields).
 */

beforeEach(() => {
  setConfig("llm", {});
});

function makePipeline(providerName: string): {
  provider: Provider;
  lastConfig: () => Record<string, unknown> | undefined;
} {
  let captured: Record<string, unknown> | undefined;
  const inner: Provider = {
    name: providerName,
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      captured = options?.config;
      return {
        content: [],
        model: "test",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "stop",
      };
    },
  };
  return {
    provider: new RetryProvider(inner),
    lastConfig: () => captured,
  };
}

const userMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "hi" }],
};

describe("retry normalization for promptCacheKey", () => {
  test("copies selectionSeed into promptCacheKey for openai and strips the seed", async () => {
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { selectionSeed: "conv-1" },
    });

    expect(lastConfig()?.promptCacheKey).toBe("conv-1");
    expect(lastConfig()?.selectionSeed).toBeUndefined();
  });

  test("does not create promptCacheKey for anthropic", async () => {
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: { selectionSeed: "conv-1" },
    });

    expect(lastConfig()?.promptCacheKey).toBeUndefined();
    expect(lastConfig()?.selectionSeed).toBeUndefined();
  });

  test("copies selectionSeed into promptCacheKey for openrouter", async () => {
    // OpenRouter's openai/* Responses delegate consumes the key. Its
    // anthropic/* delegation path receives the same config, so the Anthropic
    // client strips `promptCacheKey` from the wire (see
    // anthropic-provider.test.ts "promptCacheKey is not forwarded").
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: { selectionSeed: "conv-1" },
    });

    expect(lastConfig()?.promptCacheKey).toBe("conv-1");
    expect(lastConfig()?.selectionSeed).toBeUndefined();
  });

  test("no selectionSeed → no promptCacheKey", async () => {
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], { config: {} });

    expect(lastConfig()?.promptCacheKey).toBeUndefined();
  });

  test("an explicit caller-set promptCacheKey wins over the seed copy", async () => {
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { selectionSeed: "conv-1", promptCacheKey: "explicit-key" },
    });

    expect(lastConfig()?.promptCacheKey).toBe("explicit-key");
  });

  test("callSite resolution still runs and the key survives it", async () => {
    setConfig("llm", {
      default: { provider: "openai", model: "gpt-5.6-sol" },
    });
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent", selectionSeed: "conv-1" },
    });

    // The resolver populated wire fields (exact model depends on the active
    // resolution cascade — not this test's concern) and the routing keys were
    // consumed, while the copied prompt-cache key survived normalization.
    expect(typeof lastConfig()?.model).toBe("string");
    expect(z.string().parse(lastConfig()?.model).length).toBeGreaterThan(0);
    expect(lastConfig()?.promptCacheKey).toBe("conv-1");
    expect(lastConfig()?.callSite).toBeUndefined();
    expect(lastConfig()?.selectionSeed).toBeUndefined();
  });
});

/**
 * Verifies that `RetryProvider.normalizeSendMessageOptions` plumbs
 * `openrouter.only` only to the `openrouter` provider and strips it for every
 * other provider — so strict-schema clients (Anthropic, OpenAI, …) never see
 * the unknown field on the wire.
 */

function setLlmConfigRetryOpenrouterOnlyNormalization(raw: unknown): void {
  setConfig("llm", raw);
}

beforeEach(() => {
  setConfig("llm", {});
});

describe("retry normalization for openrouter.only", () => {
  test("forwards openrouter.only on the outbound config for openrouter", async () => {
    setLlmConfigRetryOpenrouterOnlyNormalization({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "anthropic/claude-opus-4.7",
          openrouter: { only: ["Anthropic"] },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent" },
    });
    expect(lastConfig()?.openrouter).toEqual({ only: ["Anthropic"] });
  });

  test("omits openrouter from config when resolved list is empty", async () => {
    setLlmConfigRetryOpenrouterOnlyNormalization({
      callSites: {
        mainAgent: {
          provider: "openrouter",
          model: "anthropic/claude-opus-4.7",
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent" },
    });
    expect(lastConfig()?.openrouter).toBe(undefined);
  });

  test("strips openrouter from config for non-openrouter providers", async () => {
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: { openrouter: { only: ["Anthropic"] } },
    });
    const out = lastConfig();
    expect(out?.openrouter).toBe(undefined);
  });

  test("strips openrouter from config for openai provider", async () => {
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { openrouter: { only: ["Anthropic"] } },
    });
    expect(lastConfig()?.openrouter).toBe(undefined);
  });

  test("call-site override replaces the winning profile's openrouter.only", async () => {
    setLlmConfigRetryOpenrouterOnlyNormalization({
      profiles: {
        "openrouter-profile": {
          source: "user",
          provider: "openrouter",
          model: "anthropic/claude-opus-4.7",
          openrouter: { only: ["Anthropic"] },
        },
      },
      activeProfile: "openrouter-profile",
      callSites: {
        mainAgent: { openrouter: { only: ["Google"] } },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent" },
    });
    expect(lastConfig()?.openrouter).toEqual({ only: ["Google"] });
  });
});

/**
 * Verifies that `RetryProvider.normalizeSendMessageOptions` plumbs
 * `verbosity` only to providers that consume it (OpenAI) and strips it for
 * every other provider — so strict-schema clients (Anthropic, …) never see
 * the unknown field on the wire.
 */

function setLlmConfigRetryVerbosityNormalization(raw: unknown): void {
  setConfig("llm", raw);
}

beforeEach(() => {
  setLlmConfigRetryVerbosityNormalization({});
});

describe("retry normalization for verbosity", () => {
  test("forwards verbosity on the outbound config for openai", async () => {
    setLlmConfigRetryVerbosityNormalization({
      callSites: {
        mainAgent: {
          provider: "openai",
          model: "gpt-5.5",
          verbosity: "high",
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent" },
    });
    expect(lastConfig()?.verbosity).toBe("high");
  });

  test("strips verbosity from config for anthropic provider", async () => {
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: { verbosity: "low" },
    });
    expect(lastConfig()?.verbosity).toBe(undefined);
  });

  test("strips verbosity from config for openrouter provider", async () => {
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: { verbosity: "low" },
    });
    expect(lastConfig()?.verbosity).toBe(undefined);
  });

  test("call-site override replaces the winning profile's verbosity", async () => {
    setLlmConfigRetryVerbosityNormalization({
      profiles: {
        "openai-profile": {
          source: "user",
          provider: "openai",
          model: "gpt-5.5",
          verbosity: "low",
        },
      },
      activeProfile: "openai-profile",
      callSites: {
        mainAgent: { verbosity: "high" },
      },
    });
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent" },
    });
    expect(lastConfig()?.verbosity).toBe("high");
  });

  test("per-call explicit verbosity overrides resolved call-site value", async () => {
    setLlmConfigRetryVerbosityNormalization({
      profiles: {
        "openai-profile": {
          source: "user",
          provider: "openai",
          model: "gpt-5.5",
          verbosity: "low",
        },
      },
      activeProfile: "openai-profile",
      callSites: {
        mainAgent: { verbosity: "medium" },
      },
    });
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: { callSite: "mainAgent", verbosity: "high" },
    });
    expect(lastConfig()?.verbosity).toBe("high");
  });
});

// ── Fixtures ────────────────────────────────────────────────────────────────

const MESSAGES: Message[] = [
  { role: "user", content: [{ type: "text", text: "hi" }] },
];

// Primary route resolves through the active profile; the fallback forces the
// backup profile via `overrideProfile` + `forceOverrideProfile`, so the
// backup's model/maxTokens must win on the re-normalized options.
const LLM_FIXTURE = {
  profiles: {
    "primary-profile": {
      source: "user",
      provider: "openai",
      model: "primary-model",
      maxTokens: 1111,
    },
    "backup-profile": {
      source: "user",
      provider: "anthropic",
      model: "backup-model",
      maxTokens: 2222,
    },
  },
  activeProfile: "primary-profile",
};

function okResponse(model: string): ProviderResponse {
  return {
    content: [{ type: "text", text: "ok" }],
    model,
    usage: { inputTokens: 1, outputTokens: 1 },
    stopReason: "end_turn",
  };
}

/** Primary stub that always throws `makeError()`. */
function failingProvider(
  name: string,
  makeError: () => unknown,
): { provider: Provider; calls: () => number } {
  let calls = 0;
  const provider: Provider = {
    name,
    sendMessage: async () => {
      calls += 1;
      throw makeError();
    },
  };
  return { provider, calls: () => calls };
}

/** Backup stub that records the options it was sent and serves a response. */
function backupProvider(
  name = "anthropic",
  opts: { supportsNativeWebSearch?: boolean } = {},
): {
  provider: Provider;
  calls: () => number;
  seenConfig: () => NonNullable<SendMessageOptions["config"]>;
  seenToolNames: () => string[];
} {
  let calls = 0;
  let seen: SendMessageOptions | undefined;
  const provider: Provider = {
    name,
    ...(opts.supportsNativeWebSearch === undefined
      ? {}
      : { supportsNativeWebSearch: opts.supportsNativeWebSearch }),
    sendMessage: async (_messages: Message[], options?: SendMessageOptions) => {
      calls += 1;
      seen = options;
      const config = options?.config;
      return okResponse(config?.model ?? "unresolved");
    },
  };
  return {
    provider,
    calls: () => calls,
    seenConfig: () => seen?.config ?? {},
    seenToolNames: () => (seen?.tools ?? []).map((tool) => tool.name),
  };
}

function makeRoute(
  provider: Provider,
  {
    overrideProfile = "backup-profile",
    forwardUsageAttributionHeaders = true,
  }: {
    overrideProfile?: string;
    forwardUsageAttributionHeaders?: boolean;
  } = {},
): {
  resolveFallbackRoute: (
    failedOptions: SendMessageOptions | undefined,
  ) => Promise<{
    provider: Provider;
    overrideProfile: string;
    forwardUsageAttributionHeaders: boolean;
  } | null>;
  calls: () => number;
} {
  let calls = 0;
  return {
    resolveFallbackRoute: async () => {
      calls += 1;
      return { provider, overrideProfile, forwardUsageAttributionHeaders };
    },
    calls: () => calls,
  };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe("RetryProvider fallback-route escalation", () => {
  let restoreSleep: () => void;
  beforeEach(() => {
    const sleep = spyOn(retryUtil, "sleep").mockResolvedValue(undefined);
    restoreSleep = () => sleep.mockRestore();
    setConfig("llm", LLM_FIXTURE);
    // The circuit breaker remembers a served fallback for the whole process, so
    // a case that escalates would otherwise make the next case skip its primary.
    resetFallbackBreaker();
  });

  afterEach(() => {
    restoreSleep();
    resetFallbackBreaker();
  });

  test("retries exhaust on 503 → callback invoked once, backup serves, headers restamped", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("Service Unavailable", "openai", 503),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      forwardUsageAttributionHeaders: true,
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    // Full retry budget burned on the primary before escalating.
    expect(primary.calls()).toBe(1 + retryUtil.DEFAULT_MAX_RETRIES);
    expect(route.calls()).toBe(1);
    expect(backup.calls()).toBe(1);
    expect(result.model).toBe("backup-model");

    // The re-normalized options carry the backup profile's resolved values...
    const config = backup.seenConfig();
    expect(config.model).toBe("backup-model");
    expect(config.max_tokens).toBe(2222);
    // ...with routing keys stripped before the fallback provider sees them.
    expect(config.callSite).toBeUndefined();
    expect(config.overrideProfile).toBeUndefined();
    expect(config.forceOverrideProfile).toBeUndefined();
    // Usage-attribution headers come from the backup resolution so platform
    // usage events attribute degraded traffic to the backup profile.
    const headers = config.usageAttributionHeaders;
    expect(headers?.["X-Cadet-Inference-Profile"]).toBe("backup-profile");
    expect(headers?.["X-Cadet-Resolved-Model"]).toBe("backup-model");
    expect(headers?.["X-Cadet-Resolved-Provider"]).toBe("anthropic");
  });

  test("401 invalid_credentials after refresh fails → falls back without burning the retry budget", async () => {
    const primary = failingProvider(
      "openai",
      () =>
        new ProviderError("Unauthorized", "openai", 401, {
          reason: "invalid_credentials",
        }),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    let refreshCalls = 0;
    const wrapped = new RetryProvider(primary.provider, {
      credentialSource: "cadet-cloud",
      refreshCredentialProvider: async () => {
        refreshCalls += 1;
        return null;
      },
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    // The existing credential-refresh path ran first; the 401 is
    // non-retryable, so the primary was attempted exactly once.
    expect(refreshCalls).toBe(1);
    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(1);
    expect(result.model).toBe("backup-model");
  });

  test.each(["byok", "oauth-subscription", "no-auth", undefined] as const)(
    "401 invalid_credentials on a %s route → callback never invoked, auth error surfaces",
    async (credentialSource) => {
      // The credential eligibility case is restricted to `cadet-cloud`
      // routes. A broken personal credential must surface so the user can
      // fix it, not silently reroute to a differently billed backup.
      const authError = new ProviderError("Unauthorized", "openai", 401, {
        reason: "invalid_credentials",
      });
      const primary = failingProvider("openai", () => authError);
      const route = makeRoute(backupProvider().provider);
      const wrapped = new RetryProvider(primary.provider, {
        ...(credentialSource !== undefined ? { credentialSource } : {}),
        resolveFallbackRoute: route.resolveFallbackRoute,
      });

      const thrown = await captureError(
        wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
      );

      expect(thrown).toBe(authError);
      expect(primary.calls()).toBe(1);
      expect(route.calls()).toBe(0);
    },
  );

  test("404 model-not-found (non-retryable) → falls back immediately", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(1);
    expect(result.model).toBe("backup-model");
  });

  test.each(["unknown", undefined] as const)(
    "404 with reason %s → status fallback applies, backup serves",
    async (reason) => {
      const primary = failingProvider(
        "openai",
        () =>
          new ProviderError("not found", "openai", 404, {
            ...(reason !== undefined ? { reason } : {}),
          }),
      );
      const backup = backupProvider();
      const route = makeRoute(backup.provider);
      const wrapped = new RetryProvider(primary.provider, {
        resolveFallbackRoute: route.resolveFallbackRoute,
      });

      const result = await wrapped.sendMessage(MESSAGES, {
        config: { callSite: "mainAgent" },
      });

      expect(route.calls()).toBe(1);
      expect(result.model).toBe("backup-model");
    },
  );

  test("404 with provider-classified reason model_not_found → falls back immediately", async () => {
    const primary = failingProvider(
      "openai",
      () =>
        new ProviderError("model not found", "openai", 404, {
          reason: "model_not_found",
        }),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(1);
    expect(result.model).toBe("backup-model");
  });

  test("404 with a definitive non-model reason (bad_request) → callback never invoked", async () => {
    // Anthropic classifies a 404 without a model signal as `bad_request`: a
    // missing gateway resource or other deterministic request failure. The
    // provider-stamped semantic reason takes precedence over the raw status,
    // so the request must surface its real error instead of switching routes.
    const requestError = new ProviderError("not found", "anthropic", 404, {
      reason: "bad_request",
    });
    const primary = failingProvider("anthropic", () => requestError);
    const route = makeRoute(backupProvider().provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(requestError);
    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(0);
  });

  test("cloud proxy preflight 400 for a retired model → falls back immediately", async () => {
    const primary = failingProvider(
      "openai",
      () =>
        new ProviderError(
          "Model 'gpt-old' is not yet supported on the Cadet hosted service.",
          "openai",
          400,
        ),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(1);
    expect(result.model).toBe("backup-model");
  });

  test("plain 400 (request problem) → callback never invoked", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("invalid request", "openai", 400),
    );
    const route = makeRoute(backupProvider().provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    if (!(thrown instanceof ProviderError)) {
      throw new Error("Expected a provider error");
    }
    expect(thrown.statusCode).toBe(400);
    expect(route.calls()).toBe(0);
  });

  test("context overflow → callback never invoked", async () => {
    const primary = failingProvider(
      "openai",
      () => new ContextOverflowError("prompt too long", "openai"),
    );
    const route = makeRoute(backupProvider().provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBeInstanceOf(ContextOverflowError);
    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(0);
  });

  test("caller abort → callback never invoked", async () => {
    const primary = failingProvider(
      "openai",
      () =>
        new ProviderError("Request was aborted.", "openai", undefined, {
          abortReason: "user_cancelled",
        }),
    );
    const route = makeRoute(backupProvider().provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    if (!(thrown instanceof ProviderError)) {
      throw new Error("Expected a provider error");
    }
    expect(thrown.abortReason).toBe("user_cancelled");
    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(0);
  });

  test.each([
    ["model", "pinned-model"],
    ["provider", "openai"],
    ["provider_connection", "cadet"],
  ] as const)(
    "explicit config.%s pin + outage-shaped error → callback never invoked, original error rethrown",
    async (field, value) => {
      const finalError = new ProviderError(
        "Service Unavailable",
        "openai",
        503,
      );
      const primary = failingProvider("openai", () => finalError);
      const route = makeRoute(backupProvider().provider);
      const wrapped = new RetryProvider(primary.provider, {
        resolveFallbackRoute: route.resolveFallbackRoute,
      });

      const thrown = await captureError(
        wrapped.sendMessage(MESSAGES, {
          config: { callSite: "mainAgent", [field]: value },
        }),
      );

      expect(thrown).toBe(finalError);
      expect(route.calls()).toBe(0);
      expect(thrown).toMatchObject({ retriesExhausted: true });
    },
  );

  test.each([
    ["model", "pinned-model"],
    ["provider", "openai"],
  ] as const)(
    "persisted call-site %s pin + outage-shaped error → callback never invoked",
    async (field, value) => {
      setConfig("llm", {
        ...LLM_FIXTURE,
        callSites: { mainAgent: { [field]: value } },
      });
      const finalError = new ProviderError(
        "Service Unavailable",
        "openai",
        503,
      );
      const primary = failingProvider("openai", () => finalError);
      const route = makeRoute(backupProvider().provider);
      const wrapped = new RetryProvider(primary.provider, {
        resolveFallbackRoute: route.resolveFallbackRoute,
      });

      const thrown = await captureError(
        wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
      );

      expect(thrown).toBe(finalError);
      expect(route.calls()).toBe(0);
    },
  );

  test("callback returns null (no fallbackProfile) → original error rethrown with retriesExhausted tagging", async () => {
    const finalError = new ProviderError("Service Unavailable", "openai", 503);
    const primary = failingProvider("openai", () => finalError);
    let routeCalls = 0;
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: async () => {
        routeCalls += 1;
        return null;
      },
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(routeCalls).toBe(1);
    expect(thrown).toBe(finalError);
    expect(thrown).toMatchObject({ retriesExhausted: true });
  });

  test("route returned for a disabled backup profile → no send on the backup adapter, original error rethrown", async () => {
    // A disabled override profile is skipped by winner selection, which
    // would resolve back to the primary profile while the request still
    // dispatches on the backup adapter (provider/model mismatch). The guard
    // must refuse the fallback send and surface the original error.
    setConfig("llm", {
      ...LLM_FIXTURE,
      profiles: {
        ...LLM_FIXTURE.profiles,
        "backup-profile": {
          ...LLM_FIXTURE.profiles["backup-profile"],
          status: "disabled",
        },
      },
    });
    const originalError = new ProviderError("model not found", "openai", 404);
    const primary = failingProvider("openai", () => originalError);
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(originalError);
    expect(route.calls()).toBe(1);
    expect(backup.calls()).toBe(0);
  });

  test("route returned for an incomplete backup profile (no model) → no send on the backup adapter, original error rethrown", async () => {
    setConfig("llm", {
      ...LLM_FIXTURE,
      profiles: {
        ...LLM_FIXTURE.profiles,
        "backup-profile": {
          source: "user",
          provider: "anthropic",
        },
      },
    });
    const originalError = new ProviderError("model not found", "openai", 404);
    const primary = failingProvider("openai", () => originalError);
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(originalError);
    expect(route.calls()).toBe(1);
    expect(backup.calls()).toBe(0);
  });

  test("route returned for a mix backup profile → no send on the backup adapter, original error rethrown", async () => {
    // The fallback schema forbids `fallbackProfile` from referencing a mix,
    // and RetryProvider must not trust that: a mix backup without a
    // `selectionSeed` would be re-expanded independently by the apply guard,
    // the route callback, and the normalization, potentially sending one
    // arm's model through another arm's provider adapter.
    setConfig("llm", {
      profiles: {
        ...LLM_FIXTURE.profiles,
        "arm-a": {
          source: "user",
          provider: "anthropic",
          model: "arm-a-model",
        },
        "arm-b": {
          source: "user",
          provider: "openai",
          model: "arm-b-model",
        },
        "backup-mix": {
          source: "user",
          mix: [
            { profile: "arm-a", weight: 1 },
            { profile: "arm-b", weight: 1 },
          ],
        },
      },
      activeProfile: "primary-profile",
    });
    const originalError = new ProviderError("model not found", "openai", 404);
    const primary = failingProvider("openai", () => originalError);
    const backup = backupProvider();
    const route = makeRoute(backup.provider, { overrideProfile: "backup-mix" });
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(originalError);
    expect(route.calls()).toBe(1);
    expect(backup.calls()).toBe(0);
  });

  test("backup also fails → original error is preserved, no second fallback attempt", async () => {
    const originalError = new ProviderError("model not found", "openai", 404);
    const primary = failingProvider("openai", () => originalError);
    const fallbackError = new ProviderError("backup down", "anthropic", 500);
    const backup = failingProvider("anthropic", () => fallbackError);
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(originalError);
    expect(originalError.cause).toBeUndefined();
    expect(route.calls()).toBe(1);
    expect(backup.calls()).toBe(1);
  });

  test("failed recovery probe and backup surface the probe error without retrying the primary", async () => {
    const originalError = new ProviderError(
      "Service Unavailable",
      "openai",
      503,
    );
    const primary = failingProvider("openai", () => originalError);
    const backupError = new ProviderError("invalid request", "anthropic", 400);
    const backup = failingProvider("anthropic", () => backupError);
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });
    recordFallbackServed({ upstream: "openai" }, Date.now() - 11 * 60_000);

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(originalError);
    expect(primary.calls()).toBe(1);
    expect(route.calls()).toBe(1);
    expect(backup.calls()).toBe(1);
  });

  test("malformed tool call exhausts retries → backup serves, breaker stays closed", async () => {
    const primary = failingProvider("openai", () =>
      malformedToolCallError("openai", "MALFORMED_FUNCTION_CALL"),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(primary.calls()).toBe(1 + retryUtil.DEFAULT_MAX_RETRIES);
    expect(backup.calls()).toBe(1);
    expect(result.model).toBe("backup-model");
    expect(shouldSkipPrimary({ upstream: "openai" })).toBe(false);
  });

  test("resolveFallbackRoute unset → behavior unchanged (original error rethrown)", async () => {
    const finalError = new ProviderError("Service Unavailable", "openai", 503);
    const primary = failingProvider("openai", () => finalError);
    const wrapped = new RetryProvider(primary.provider);

    const thrown = await captureError(
      wrapped.sendMessage(MESSAGES, { config: { callSite: "mainAgent" } }),
    );

    expect(thrown).toBe(finalError);
    expect(primary.calls()).toBe(1 + retryUtil.DEFAULT_MAX_RETRIES);
  });

  test("explicit max_tokens/effort/thinking are cleared so the backup profile's values win", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: {
        callSite: "mainAgent",
        max_tokens: 42,
        effort: "low",
        thinking: { type: "disabled" },
      },
    });

    const config = backup.seenConfig();
    expect(config.model).toBe("backup-model");
    // The explicit per-call cap was cleared; the backup profile's resolved
    // maxTokens applies instead.
    expect(config.max_tokens).toBe(2222);
    expect(config.effort).not.toBe("low");
  });

  test("route with forwardUsageAttributionHeaders false → no X-Cadet-* headers reach the backup adapter, even when the primary forwards them", async () => {
    // A managed primary (forwarding enabled) falling back to a BYOK or other
    // third-party adapter must not leak billing metadata: the fallback
    // normalization follows the ROUTE's policy, not the primary's.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider, {
      forwardUsageAttributionHeaders: false,
    });
    const wrapped = new RetryProvider(primary.provider, {
      forwardUsageAttributionHeaders: true,
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(result.model).toBe("backup-model");
    expect(backup.seenConfig().usageAttributionHeaders).toBeUndefined();
  });

  test("route with forwardUsageAttributionHeaders true → headers present and reflect the backup profile, even when the primary does not forward them", async () => {
    // A non-managed primary (forwarding disabled) falling back to the
    // cloud proxy must include the required attribution headers.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider, {
      forwardUsageAttributionHeaders: true,
    });
    const wrapped = new RetryProvider(primary.provider, {
      forwardUsageAttributionHeaders: false,
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(result.model).toBe("backup-model");
    const headers = backup.seenConfig().usageAttributionHeaders;
    expect(headers?.["X-Cadet-Inference-Profile"]).toBe("backup-profile");
    expect(headers?.["X-Cadet-Resolved-Model"]).toBe("backup-model");
    expect(headers?.["X-Cadet-Resolved-Provider"]).toBe("anthropic");
  });

  test("fallback response without actualProvider → stamped with the backup provider's name", async () => {
    // The outer call-site router attributes success by `actualProvider`;
    // without the stamp it would record the fallback under the failed
    // primary provider and apply the wrong pricing.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(result.actualProvider).toBe("anthropic");
  });

  test("fallback response with adapter-set actualProvider → preserved, not overwritten", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup: Provider = {
      name: "anthropic",
      sendMessage: async () => ({
        ...okResponse("backup-model"),
        actualProvider: "openrouter/anthropic",
      }),
    };
    const route = makeRoute(backup);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(result.actualProvider).toBe("openrouter/anthropic");
  });

  test("fallback response → stamped with the backup profile key so usage tracking attributes it correctly", async () => {
    // The outer UsageTrackingProvider resolves `inferenceProfile` from the
    // ORIGINAL request options, which still carry the failed primary's
    // resolution. The stamp is what lets the usage event bill the fallback
    // serve under the backup profile.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider();
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(result.actualInferenceProfile).toBe("backup-profile");
  });

  test("fallback response with a wrapper-set actualInferenceProfile → preserved, not overwritten", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup: Provider = {
      name: "anthropic",
      sendMessage: async () => ({
        ...okResponse("backup-model"),
        actualInferenceProfile: "inner-specific-profile",
      }),
    };
    const route = makeRoute(backup);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    const result = await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
    });

    expect(result.actualInferenceProfile).toBe("inner-specific-profile");
  });

  test("native web search sentinel is dropped when the backup cannot serve it", async () => {
    // The caller appended the sentinel from the PRIMARY route's capability, so
    // a backup without server-side search would answer with a tool call
    // nothing can execute. Degraded mode loses native search, not the turn.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("gemini", { supportsNativeWebSearch: false });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent", nativeWebSearchSentinel: true },
      tools: [
        {
          name: "read_file",
          description: "d",
          input_schema: { type: "object" },
        },
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.calls()).toBe(1);
    expect(backup.seenToolNames()).toEqual(["read_file"]);
  });

  test("native web search sentinel survives when the backup serves it too", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("anthropic", {
      supportsNativeWebSearch: true,
    });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent", nativeWebSearchSentinel: true },
      tools: [
        {
          name: "read_file",
          description: "d",
          input_schema: { type: "object" },
        },
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.seenToolNames()).toEqual(["read_file", "web_search"]);
  });

  test("an app-executed web_search tool survives the fallback untouched", async () => {
    // With a search backend such as Brave or the cloud search proxy, the
    // daemon executes `web_search` itself and the caller sets no sentinel
    // marker. Filtering it by name would strip a capability the backup can
    // still serve, so the tool list has to carry over unchanged.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("gemini", { supportsNativeWebSearch: false });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent" },
      tools: [
        {
          name: "read_file",
          description: "d",
          input_schema: { type: "object" },
        },
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.seenToolNames()).toEqual(["read_file", "web_search"]);
  });

  test("a tool-less call site loses the tool_choice paired with the sentinel", async () => {
    // `AgentLoop` sets `tool_choice: { type: "auto" }` under the same condition
    // that appends the sentinel, so a call site with no tools of its own sends
    // the sentinel as its ONLY tool. Filtering it and leaving the tool_choice
    // behind puts a choice with nothing to choose from on the wire, which
    // Anthropic rejects outright: a recoverable outage would become a hard 400
    // on the backup.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("gemini", { supportsNativeWebSearch: false });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: {
        callSite: "mainAgent",
        nativeWebSearchSentinel: true,
        tool_choice: { type: "auto" },
      },
      tools: [
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.calls()).toBe(1);
    expect(backup.seenToolNames()).toEqual([]);
    expect(backup.seenConfig().tool_choice).toBeUndefined();
  });

  test("a tool_choice survives the fallback whenever a tool is left to choose", async () => {
    // The rule is deliberately narrow. A conversation-level `toolChoice` takes
    // precedence over the sentinel's `auto` in `AgentLoop`, so it is caller
    // intent a route change must not quietly discard, and the request it
    // produces is valid on every wire.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("gemini", { supportsNativeWebSearch: false });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: {
        callSite: "mainAgent",
        nativeWebSearchSentinel: true,
        tool_choice: { type: "tool", name: "read_file" },
      },
      tools: [
        {
          name: "read_file",
          description: "d",
          input_schema: { type: "object" },
        },
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.seenToolNames()).toEqual(["read_file"]);
    expect(backup.seenConfig().tool_choice).toEqual({
      type: "tool",
      name: "read_file",
    });
  });

  test("a tool_choice survives when the sentinel was never filtered", async () => {
    // A backup that serves native search keeps the whole list, so nothing about
    // the caller's config changes either.
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("anthropic", {
      supportsNativeWebSearch: true,
    });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: {
        callSite: "mainAgent",
        nativeWebSearchSentinel: true,
        tool_choice: { type: "auto" },
      },
      tools: [
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.seenToolNames()).toEqual(["web_search"]);
    expect(backup.seenConfig().tool_choice).toEqual({ type: "auto" });
  });

  test("the sentinel marker never reaches the provider wire config", async () => {
    const primary = failingProvider(
      "openai",
      () => new ProviderError("model not found", "openai", 404),
    );
    const backup = backupProvider("gemini", { supportsNativeWebSearch: false });
    const route = makeRoute(backup.provider);
    const wrapped = new RetryProvider(primary.provider, {
      resolveFallbackRoute: route.resolveFallbackRoute,
    });

    await wrapped.sendMessage(MESSAGES, {
      config: { callSite: "mainAgent", nativeWebSearchSentinel: true },
      tools: [
        {
          name: "web_search",
          description: "d",
          input_schema: { type: "object" },
        },
      ],
    });

    expect(backup.seenConfig().nativeWebSearchSentinel).toBeUndefined();
  });
});

describe("retry normalization: adaptive-only thinking models", () => {
  test("drops resolved thinking: disabled for Claude Fable", async () => {
    // GIVEN a call-site config that disables thinking for an adaptive-only
    // Fable model (the call-site tweak is applied last, so it determines the
    // resolved provider/model/thinking)
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-fable-5",
          thinking: { enabled: false },
          effort: "high",
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the disabled thinking config is dropped so Fable falls back to its
    // always-on adaptive thinking instead of 400-ing
    expect(lastConfig()?.thinking).toBeUndefined();
    // AND effort is still forwarded
    expect(lastConfig()?.effort).toBe("high");
  });

  test("drops explicit thinking: disabled from pass-through callers for Fable", async () => {
    // GIVEN a pass-through caller supplying the wire-shape disabled config
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN sending against a Fable model
    await provider.sendMessage([userMessage], {
      config: {
        model: "claude-fable-5",
        thinking: { type: "disabled" },
      },
    });

    // THEN the disabled thinking config is dropped
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("drops disabled thinking for OpenRouter-proxied Fable", async () => {
    // GIVEN a call-site config disabling thinking on the OpenRouter-proxied
    // Fable id
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "openrouter",
          model: "anthropic/claude-fable-5",
          thinking: { enabled: false },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the disabled thinking config is dropped
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("preserves adaptive thinking for Fable", async () => {
    // GIVEN a call-site config that enables thinking for a Fable model
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-fable-5",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN adaptive thinking is preserved (only disabled is dropped)
    expect(lastConfig()?.thinking).toEqual({ type: "adaptive" });
  });

  test("preserves effort when dropping stale disabled thinking for Fireworks GLM 5.3", async () => {
    // GIVEN a profile that kept `thinking: { enabled: false }` after switching
    // to an always-on GLM 5.3 model, plus an explicit effort
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "fireworks",
          model: "accounts/fireworks/models/glm-5p3",
          thinking: { enabled: false },
          effort: "high",
        },
      },
    });
    const { provider, lastConfig } = makePipeline("fireworks");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the disabled thinking is dropped BEFORE it can be encoded as
    // `effort: "none"` (which GLM 5.3 rejects), and the chosen effort survives
    expect(lastConfig()?.thinking).toBeUndefined();
    expect(lastConfig()?.effort).toBe("high");
  });

  test("does not generate the opt-out effort for GLM 5.3 Flash with disabled thinking", async () => {
    // GIVEN a pass-through caller with the wire-shape disabled config and no
    // explicit effort
    const { provider, lastConfig } = makePipeline("fireworks");

    // WHEN sending against the always-on Flash model
    await provider.sendMessage([userMessage], {
      config: {
        model: "accounts/fireworks/models/glm-5p3-flash",
        thinking: { type: "disabled" },
      },
    });

    // THEN no `effort: "none"` is synthesized: the model runs at its own
    // default instead of tripping the reasoning opt-out rejection retry
    expect(lastConfig()?.thinking).toBeUndefined();
    expect(lastConfig()?.effort).toBeUndefined();
  });

  test("still encodes the opt-out for Fireworks models that support disabling thinking", async () => {
    // GIVEN a disabled thinking config on GLM 5.2, which is not adaptive-only
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "fireworks",
          model: "accounts/fireworks/models/glm-5p2",
          thinking: { enabled: false },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("fireworks");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the opt-out is still encoded through the effort knob
    expect(lastConfig()?.effort).toBe("none");
  });

  test("preserves disabled thinking for models that support disabling it", async () => {
    // GIVEN a call-site config disabling thinking for a non-adaptive-only model
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: false },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the disabled thinking config is preserved for Opus
    expect(lastConfig()?.thinking).toEqual({ type: "disabled" });
  });

  test("drops non-1 temperature for Fable when thinking is disabled", async () => {
    // GIVEN a Fable call-site config that disables thinking and sets a non-1
    // temperature
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-fable-5",
          thinking: { enabled: false },
          temperature: 0.7,
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the disabled thinking is dropped (Fable falls back to adaptive) AND
    // the non-1 temperature is dropped, since adaptive mode requires
    // temperature: 1 — leaving it would 400 the request
    expect(lastConfig()?.thinking).toBeUndefined();
    expect(lastConfig()?.temperature).toBeUndefined();
  });

  test("drops non-1 temperature for Fable with no explicit thinking config", async () => {
    // GIVEN a pass-through caller that sets a non-1 temperature and no thinking
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN sending against a Fable model
    await provider.sendMessage([userMessage], {
      config: {
        model: "claude-fable-5",
        temperature: 0.5,
      },
    });

    // THEN the temperature is dropped: Fable is always in adaptive mode, so the
    // temperature: 1 constraint applies even without an explicit thinking config
    expect(lastConfig()?.temperature).toBeUndefined();
  });

  test("drops non-1 temperature for OpenRouter-proxied Fable", async () => {
    // GIVEN a pass-through caller on the OpenRouter-proxied Fable id
    const { provider, lastConfig } = makePipeline("openrouter");

    // WHEN sending with a non-1 temperature and no explicit thinking config
    await provider.sendMessage([userMessage], {
      config: {
        model: "anthropic/claude-fable-5",
        temperature: 0.2,
      },
    });

    // THEN the temperature is dropped for the Anthropic-fronted Fable model
    expect(lastConfig()?.temperature).toBeUndefined();
  });

  test("preserves temperature: 1 for Fable", async () => {
    // GIVEN a Fable profile with the only adaptive-mode-valid temperature
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN sending against a Fable model
    await provider.sendMessage([userMessage], {
      config: {
        model: "claude-fable-5",
        temperature: 1,
      },
    });

    // THEN temperature: 1 is preserved (it is valid in adaptive mode)
    expect(lastConfig()?.temperature).toBe(1);
  });
});

describe("retry normalization: pre-adaptive thinking models", () => {
  test("drops resolved thinking: enabled for Haiku 4.5", async () => {
    // GIVEN a call-site config that enables thinking for Haiku 4.5, which
    // rejects the adaptive wire shape the config normalizes to
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-haiku-4-5-20251001",
          thinking: { enabled: true },
          effort: "high",
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the adaptive thinking config is dropped so the request goes out
    // without thinking instead of 400-ing
    expect(lastConfig()?.thinking).toBeUndefined();
    // AND effort is still forwarded
    expect(lastConfig()?.effort).toBe("high");
  });

  test("drops explicit wire-shape adaptive thinking from pass-through callers for Haiku 4.5", async () => {
    // GIVEN a pass-through caller supplying the wire-shape adaptive config
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN sending against Haiku 4.5
    await provider.sendMessage([userMessage], {
      config: {
        model: "claude-haiku-4-5-20251001",
        thinking: { type: "adaptive" },
      },
    });

    // THEN the adaptive thinking config is dropped
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("preserves legacy budget_tokens thinking for Haiku 4.5", async () => {
    // GIVEN a pass-through caller supplying the legacy budget form, which
    // Haiku 4.5 does support
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN sending against Haiku 4.5
    await provider.sendMessage([userMessage], {
      config: {
        model: "claude-haiku-4-5-20251001",
        thinking: { type: "enabled", budget_tokens: 4096 },
      },
    });

    // THEN the legacy config is forwarded untouched
    expect(lastConfig()?.thinking).toEqual({
      type: "enabled",
      budget_tokens: 4096,
    });
  });

  test("drops adaptive thinking for OpenRouter-proxied Haiku 4.5", async () => {
    // GIVEN a call-site config enabling thinking on the OpenRouter-proxied
    // Haiku id
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "openrouter",
          model: "anthropic/claude-haiku-4.5",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN the adaptive thinking config is dropped
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("drops adaptive thinking for Opus 4.5 and Sonnet 4.5", async () => {
    for (const model of [
      "claude-opus-4-5-20251101",
      "claude-sonnet-4-5-20250929",
    ]) {
      const { provider, lastConfig } = makePipeline("anthropic");

      await provider.sendMessage([userMessage], {
        config: { model, thinking: { type: "adaptive" } },
      });

      expect(lastConfig()?.thinking).toBeUndefined();
    }
  });

  test("drops adaptive thinking for undated model aliases", async () => {
    // Anthropic serves undated aliases for dated catalog IDs, and profiles
    // and the CLI accept either form (inference.help.ts advertises
    // `--model claude-haiku-4-5`)
    for (const model of [
      "claude-haiku-4-5",
      "claude-opus-4-5",
      "claude-sonnet-4-5",
    ]) {
      const { provider, lastConfig } = makePipeline("anthropic");

      await provider.sendMessage([userMessage], {
        config: { model, thinking: { type: "adaptive" } },
      });

      expect(lastConfig()?.thinking).toBeUndefined();
    }
  });

  test("preserves adaptive thinking for models that support it", async () => {
    // GIVEN a call-site config that enables thinking for Opus 4.8
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-8",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");

    // WHEN a request resolves through the call-site config
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });

    // THEN adaptive thinking is preserved
    expect(lastConfig()?.thinking).toEqual({ type: "adaptive" });
  });
});

describe("retry normalization: thinking + forced tool_choice", () => {
  test("strips thinking when tool_choice forces a specific tool (type: 'tool')", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true, streamThinking: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    // thinking must be stripped to avoid Anthropic 400 error
    expect(lastConfig()?.thinking).toBeUndefined();
    // tool_choice must be preserved
    expect(lastConfig()?.tool_choice).toEqual({
      type: "tool",
      name: "extract_graph_diff",
    });
  });

  test("strips thinking when tool_choice type is 'any'", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "any" },
      },
    });
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("preserves thinking when tool_choice type is 'auto'", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "auto" },
      },
    });
    expect(lastConfig()?.thinking).toEqual({ type: "adaptive" });
  });

  test("preserves thinking when no tool_choice is set", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: { callSite: "memoryExtraction" },
    });
    expect(lastConfig()?.thinking).toEqual({ type: "adaptive" });
  });

  for (const [providerName, model] of [
    ["anthropic", "claude-sonnet-5-5"],
    ["anthropic", "claude-opus-5-5"],
    ["openrouter", "anthropic/claude-sonnet-5.5"],
    ["vercel-ai-gateway", "anthropic/claude-sonnet-5.5"],
  ] as const) {
    test(`downgrades forced tool_choice to auto for ${providerName} ${model}`, async () => {
      // These models always reason and reject forced tool use, so stripping
      // `thinking` is not enough: the forced choice itself has to go.
      setLlmConfig({
        callSites: {
          memoryExtraction: { provider: providerName, model },
        },
      });
      const { provider, lastConfig } = makePipeline(providerName);
      await provider.sendMessage([userMessage], {
        config: {
          callSite: "memoryExtraction",
          tool_choice: { type: "tool", name: "extract_graph_diff" },
        },
      });
      expect(lastConfig()?.tool_choice).toEqual({ type: "auto" });
    });
  }

  test("keeps forced tool_choice for an adaptive-only model off the Anthropic wire", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "fireworks",
          model: "accounts/fireworks/models/glm-5p3",
        },
      },
    });
    const { provider, lastConfig } = makePipeline("fireworks");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    expect(lastConfig()?.tool_choice).toEqual({
      type: "tool",
      name: "extract_graph_diff",
    });
  });

  test("preserves explicit thinking: disabled with forced tool_choice", async () => {
    // Callers like the retriever explicitly set thinking: { type: "disabled" }
    // alongside forced tool_choice. This should pass through unchanged since
    // disabled thinking is compatible with forced tool_choice.
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: {
        thinking: { type: "disabled" },
        tool_choice: { type: "tool", name: "select_memories" },
      },
    });
    expect(lastConfig()?.thinking).toEqual({ type: "disabled" });
  });

  test("normalizes raw { enabled: false } from pass-through callers to wire shape", async () => {
    // Pass-through callers (e.g. host.providers.llm.complete) may forward the
    // schema-shape `{ enabled: false }` without a callSite. The normalizer must
    // convert it to Anthropic's wire shape `{ type: "disabled" }`, otherwise
    // Anthropic rejects the request with a 400 on malformed `thinking`.
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: {
        thinking: { enabled: false },
        tool_choice: { type: "tool", name: "select_memories" },
      },
    });
    expect(lastConfig()?.thinking).toEqual({ type: "disabled" });
  });

  test("preserves resolved thinking: disabled with forced tool_choice", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "anthropic",
          model: "claude-opus-4-7",
          thinking: { enabled: false },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("anthropic");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    expect(lastConfig()?.thinking).toEqual({ type: "disabled" });
  });

  test("strips thinking for openrouter with anthropic model and forced tool_choice", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "openrouter",
          model: "anthropic/claude-opus-4.7",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("preserves thinking for openrouter with non-anthropic model and forced tool_choice", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "openrouter",
          model: "x-ai/grok-3-mini",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("openrouter");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    // Non-Anthropic models on OpenRouter translate thinking into the
    // `reasoning` parameter via buildExtraCreateParams — should not be stripped
    expect(lastConfig()?.thinking).toEqual({ type: "adaptive" });
  });

  test("strips thinking for vercel-ai-gateway with anthropic model and forced tool_choice", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "vercel-ai-gateway",
          model: "anthropic/claude-opus-4.6",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("vercel-ai-gateway");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    expect(lastConfig()?.thinking).toBeUndefined();
  });

  test("preserves thinking for vercel-ai-gateway with non-anthropic model and forced tool_choice", async () => {
    setLlmConfig({
      callSites: {
        memoryExtraction: {
          provider: "vercel-ai-gateway",
          model: "xai/grok-4.3",
          thinking: { enabled: true },
        },
      },
    });
    const { provider, lastConfig } = makePipeline("vercel-ai-gateway");
    await provider.sendMessage([userMessage], {
      config: {
        callSite: "memoryExtraction",
        tool_choice: { type: "tool", name: "extract_graph_diff" },
      },
    });
    // Non-Anthropic gateway models don't share Anthropic's wire constraint —
    // the guard must not strip thinking for them
    expect(lastConfig()?.thinking).toEqual({ type: "adaptive" });
  });

  test("does not strip thinking for non-thinking-aware providers", async () => {
    // For non-thinking-aware providers, thinking is already stripped by the
    // earlier provider check — this test ensures the tool_choice check
    // doesn't interfere with that path.
    const { provider, lastConfig } = makePipeline("openai");
    await provider.sendMessage([userMessage], {
      config: {
        thinking: { type: "adaptive" },
        tool_choice: { type: "tool", name: "some_tool" },
      },
    });
    // thinking is stripped by the non-thinking-aware provider check, not
    // the tool_choice check
    expect(lastConfig()?.thinking).toBeUndefined();
  });
});

const OK_RESPONSE: ProviderResponse = {
  content: [{ type: "text", text: "ok" }],
  model: "test-model",
  usage: { inputTokens: 1, outputTokens: 1 },
  stopReason: "end_turn",
};

/** Inner provider that throws the queued errors in order, then succeeds. */
function flakyProvider(errors: unknown[]): {
  provider: Provider;
  calls: () => number;
} {
  let calls = 0;
  const queue = [...errors];
  const provider: Provider = {
    name: "openai-compatible",
    sendMessage: async () => {
      calls += 1;
      const next = queue.shift();
      if (next !== undefined) {
        throw next;
      }
      return OK_RESPONSE;
    },
  };
  return { provider, calls: () => calls };
}

describe("RetryProvider network_error handling", () => {
  beforeEach(() => {
    spyOn(retryUtil, "sleep").mockResolvedValue(undefined);
  });
  afterEach(() => mock.restore());
  test("retries a transport failure stamped with reason network_error", async () => {
    const { provider, calls } = flakyProvider([
      new ProviderError(
        "OpenAI-compatible API error (unknown status): Connection error.",
        "openai-compatible",
        undefined,
        { reason: "network_error" },
      ),
    ]);
    const result = await new RetryProvider(provider).sendMessage(MESSAGES);
    expect(result).toBe(OK_RESPONSE);
    expect(calls()).toBe(2);
  });

  test("still does not retry a statusless reason-less abort-shaped error", async () => {
    // OpenAI catch-sites do not distinguish inner stream deadlines from
    // transport aborts, so their "Request was aborted." must stay
    // non-retryable (see RETRYABLE_TRANSPORT_ABORT_PATTERNS).
    const abortShaped = () =>
      new ProviderError(
        "OpenAI API error (unknown status): Request was aborted.",
        "openai",
        undefined,
      );
    const { provider, calls } = flakyProvider([
      abortShaped(),
      abortShaped(),
      abortShaped(),
      abortShaped(),
    ]);
    await expect(
      new RetryProvider(provider).sendMessage(MESSAGES),
    ).rejects.toThrow("Request was aborted");
    expect(calls()).toBe(1);
  });
});
