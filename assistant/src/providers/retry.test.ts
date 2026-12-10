import assert from "node:assert/strict";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { setConfig } from "../__tests__/helpers/set-config.js";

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

import { CODE_DEFAULT_PROFILE_ENTRIES } from "../config/default-profile-catalog.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { resetSubagentAttributionCacheForTests } from "../usage/subagent-attribution.js";
import { RetryProvider } from "./retry.js";
import type {
  Message,
  Provider,
  ProviderResponse,
  SendMessageOptions,
} from "./types.js";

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

// `getConfiguredProvider` — call-site routing coverage lives in
// `dispatch-connection-routing.test.ts`, where the connection lookup is
// fully mocked. Keeping those tests here would require mocking
// `inference/connections.js` and `persistence/db-connection.js` at the file
// level, and bun's `mock.module` leaks across files in a single suite
// run — that pollutes `inference.test.ts` (which exercises the real
// SQLite-backed `getConnection`).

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
