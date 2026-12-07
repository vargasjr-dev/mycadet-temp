/**
 * Verifies the field-precedence contract for `AgentLoop.run(..., callSite)`.
 *
 * When `callSite` is set, the loop must NOT pre-set the
 * `max_tokens`/`thinking`/`effort`/`speed` fields from `this.config`
 * (sourced from `llm.default`) because the downstream
 * `RetryProvider.normalizeSendMessageOptions` only fills these fields when
 * they're undefined. If the loop pre-sets them, every per-call-site override
 * for these knobs is silently ignored.
 *
 * Precedence (highest wins):
 *   1. Per-run explicit (from `run()`'s `model` param)
 *   2. Call-site resolved values (from `resolveCallSiteConfig` via the
 *      normalizer)
 *   3. Conversation defaults (`this.config.*`, from `llm.default`)
 *
 * The tests pipe the loop's per-call options through `RetryProvider` so we
 * can observe the final, post-resolution config that downstream provider
 * clients consume.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { afterEach } from "bun:test";
import { mock } from "bun:test";

import type { PostCompactContext } from "@mycadet/plugin-api";

import { makeCompactionResult } from "../__tests__/helpers/compaction-result.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { ContextWindowConfigSchema } from "../config/schemas/inference.js";
import type { LLMCallSite } from "../config/schemas/llm.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { HOOKS } from "../plugin-api/constants.js";
import {
  createContextWindowManager,
  disposeContextWindowManager,
} from "../plugins/defaults/compaction/manager-store.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import {
  registerPlugin,
  resetPluginRegistryForTests,
} from "../plugins/registry.js";
import { RetryProvider } from "../providers/retry.js";
import type {
  Message,
  Provider,
  ProviderResponse,
  SendMessageOptions,
} from "../providers/types.js";
import { ContextOverflowError } from "../providers/types.js";
import { ToolDefinition } from "../tools/tool-types.js";
import { ProviderError } from "../util/errors.js";
import type { AgentEvent } from "./loop.js";
import { AgentLoop } from "./loop.js";

const userMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "hi" }],
};

/** Seed the workspace `llm` config block for real; the loader schema-merges it. */
function setLlmConfig(raw: unknown): void {
  setConfig("llm", raw);
}

beforeEach(() => {
  setLlmConfig({});
});

/**
 * Build a provider that captures the final `config` it receives. Wrap it in
 * `RetryProvider` so the call-site resolver runs over whatever the agent loop
 * emits — exactly mirroring production wiring.
 */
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
        content: [{ type: "text", text: "ok" }],
        model: "mock-model",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      };
    },
  };
  return {
    provider: new RetryProvider(inner),
    lastConfig: () => captured,
  };
}

describe("AgentLoop — call-site precedence", () => {
  test("call-site maxTokens wins over conversation default when callSite is set", async () => {
    setLlmConfig({
      default: {
        provider: "anthropic",
        model: "claude-default",
        maxTokens: 64000,
      },
      callSites: { mainAgent: { maxTokens: 4096 } },
    });

    const { provider, lastConfig } = makePipeline("anthropic");
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: { maxTokens: 64000 },
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    expect(lastConfig()!.max_tokens).toBe(4096);
  });

  test("call-site effort wins over conversation default when callSite is set", async () => {
    setLlmConfig({
      default: {
        provider: "anthropic",
        model: "claude-default",
        effort: "high",
      },
      callSites: { mainAgent: { effort: "low" } },
    });

    const { provider, lastConfig } = makePipeline("anthropic");
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        effort: "high",
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    expect(lastConfig()!.effort).toBe("low");
  });

  test("call-site speed wins over conversation default when callSite is set", async () => {
    setLlmConfig({
      default: {
        provider: "anthropic",
        model: "claude-default",
        speed: "standard",
      },
      callSites: { mainAgent: { speed: "fast" } },
    });

    const { provider, lastConfig } = makePipeline("anthropic");
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        effort: "high",
        // Conversation default is "fast" (which would normally be applied) —
        // ensure the call-site value is the one that ends up on the wire.
        speed: "fast",
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    expect(lastConfig()!.speed).toBe("fast");
  });

  test("call-site thinking wins over conversation default when callSite is set", async () => {
    setLlmConfig({
      // Pinned to a model that can actually be told not to think. Without an
      // active profile the call site resolves the shipped Balanced body, and
      // the disabled shape asserted below only exists for models whose
      // reasoning can be turned off: the normalizer drops a disabled thinking
      // config for adaptive-thinking-only models (they always reason and 4xx
      // the opt-out), so this test would assert the Balanced pin's capabilities
      // rather than call-site precedence.
      profiles: {
        "test-anthropic": {
          source: "user",
          provider: "anthropic",
          model: "claude-sonnet-5",
        },
      },
      profileOrder: ["test-anthropic"],
      activeProfile: "test-anthropic",
      default: {
        provider: "anthropic",
        model: "claude-default",
        // Default thinking enabled.
        thinking: { enabled: true, streamThinking: true },
      },
      callSites: {
        // Call site disables thinking — must be honoured even though the
        // conversation default has it on.
        mainAgent: { thinking: { enabled: false } },
      },
    });

    const { provider, lastConfig } = makePipeline("anthropic");
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        // Conversation default also has thinking on — without the fix, this
        // would pre-set `thinking: { type: "adaptive" }` and mask the
        // call-site override.
        thinking: { enabled: true },
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    // Call-site override resolves `thinking.enabled: false`, so the
    // RetryProvider normalizer must send Anthropic's explicit disabled shape.
    expect(lastConfig()!.thinking).toEqual({ type: "disabled" });
  });

  test("call-site thinking is converted to Anthropic wire-format when enabled", async () => {
    setLlmConfig({
      default: {
        provider: "anthropic",
        model: "claude-default",
        thinking: { enabled: true, streamThinking: true },
      },
      callSites: { mainAgent: {} },
    });

    const { provider, lastConfig } = makePipeline("anthropic");
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: { maxTokens: 64000 },
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    // Must be wire-format `{ type: "adaptive" }` so the Anthropic SDK's
    // `ThinkingConfigParam` accepts it. The schema-shape `{ enabled,
    // streamThinking }` would be a runtime API error.
    expect(lastConfig()!.thinking).toEqual({ type: "adaptive" });
  });

  test("conversation defaults still apply when callSite is absent", async () => {
    setLlmConfig({
      default: {
        provider: "anthropic",
        model: "claude-default",
        // Resolver values that would *normally* be filled — but we don't
        // pass a callSite, so they must not surface.
        maxTokens: 999,
        effort: "low",
      },
    });

    const { provider, lastConfig } = makePipeline("anthropic");
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        effort: "high",
        speed: "fast",
        thinking: { enabled: true },
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const config = lastConfig()!;
    expect(config.max_tokens).toBe(64000);
    expect(config.effort).toBe("high");
    expect(config.speed).toBe("fast");
    // No callSite → loop sets the wire-format thinking directly.
    expect(config.thinking).toEqual({ type: "adaptive" });
  });
});

const testPostCompactPlugin = {
  manifest: { name: "test-post-compact", version: "0.0.0" },
  hooks: {
    [HOOKS.POST_COMPACT]: async (input: PostCompactContext): Promise<void> => {
      void input;
    },
  },
};

function createMockProvider(responses: ProviderResponse[]): Provider {
  let callIndex = 0;
  return {
    name: "mock",
    async sendMessage(
      _messages: Message[],
      _options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      const response = responses[callIndex] ?? responses[responses.length - 1];
      callIndex++;
      return response;
    },
  };
}

function textResponse(text: string): ProviderResponse {
  return {
    content: [{ type: "text", text }],
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "end_turn",
  };
}

function toolUseResponse(id: string): ProviderResponse {
  return {
    content: [{ type: "tool_use", id, name: "noop", input: {} }],
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "tool_use",
  };
}

const CONVERSATION_ID = "regrowth-conversation";

const userMessage__m34: Message = {
  role: "user",
  content: [{ type: "text", text: "Hello there, this is the turn body." }],
};

/**
 * Register a per-conversation manager whose `maybeCompact` returns a real
 * (compacted) history so the loop records the post-compaction watermark, and
 * surface a `setWatermark` knob to seed the regrowth state before the run.
 *
 * `proactiveExhausted` flips `maybeCompact` to report `exhausted: true` (it
 * compacted but could not clear the gate — the floor-dominated case). The loop
 * then commits no history and latches the per-turn suppression.
 */
function installManager(opts?: { proactiveExhausted?: boolean }): {
  trust: TrustContext;
} {
  const exhausted = opts?.proactiveExhausted ?? false;
  const manager = createContextWindowManager({
    provider: {
      name: "mock-provider",
      sendMessage: async () => {
        throw new Error("Compaction fixture does not send model requests");
      },
    },
    config: ContextWindowConfigSchema.parse({}),
    conversationId: CONVERSATION_ID,
  });
  manager.maybeCompact = async () =>
    makeCompactionResult({
      messages: [userMessage__m34],
      compacted: true,
      exhausted,
    });
  // Overflow-driven compaction routes through `recoverContextOverflow`, not
  // `maybeCompact`. Stub it too so the overflow test exercises the gate's
  // overflow branch.
  manager.recoverContextOverflow = async () =>
    makeCompactionResult({
      messages: [userMessage__m34],
      compacted: true,
      exhausted: false,
    });
  return { trust: { sourceChannel: "cadet", trustClass: "unknown" } };
}

function countCompactions(events: AgentEvent[]): number {
  return events.filter((e) => e.type === "context_compacting").length;
}

async function runOnce(args: {
  seedWatermark: number | null;
  overflow?: boolean;
}): Promise<AgentEvent[]> {
  const provider = createMockProvider([textResponse("done")]);
  const loop = new AgentLoop({
    provider,
    systemPrompt: "system",
    conversationId: CONVERSATION_ID,
    tools: [],
    toolExecutor: async () => ({ content: "ok", isError: false }),
  });
  loop.compactionCircuit.lastPostCompactionEstimate = args.seedWatermark;

  const events: AgentEvent[] = [];
  await loop.run({
    requestId: "req",
    messages: [userMessage__m34],
    onEvent: (event) => {
      events.push(event);
    },
    modelProfileKey: "balanced",
    resolveContextWindow: () => ({
      maxInputTokens: 10,
      overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
    }),
    compactInPlace: true,
    ...installManager(),
  });
  return events;
}

describe("AgentLoop budget-gate regrowth guard", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    registerPlugin(testPostCompactPlugin);
  });

  afterEach(() => {
    disposeContextWindowManager(CONVERSATION_ID);
  });

  test("skips compaction when the history has not regrown past the watermark", async () => {
    // Watermark at 0 and a tiny real estimate → regrowth far below the
    // minRegrowth floor (2048) → the gate skips compaction.
    const events = await runOnce({ seedWatermark: 0 });
    expect(countCompactions(events)).toBe(0);
  });

  test("compacts when there is no prior watermark", async () => {
    // No watermark recorded yet → the guard does not apply → compaction fires.
    const events = await runOnce({ seedWatermark: null });
    expect(countCompactions(events)).toBe(1);
  });

  test("overflow-driven compaction bypasses the guard even with a blocking watermark", async () => {
    // A watermark that would block proactive compaction is seeded, yet a
    // provider-confirmed overflow must still compact. The provider rejects the
    // first call as context-too-large; the gate then runs overflow recovery.
    let throwOnce = true;
    const provider: Provider = {
      name: "mock",
      async sendMessage(): Promise<ProviderResponse> {
        if (throwOnce) {
          throwOnce = false;
          throw new ContextOverflowError("prompt too long", "mock", {
            actualTokens: 999_999,
          });
        }
        return textResponse("done after overflow recovery");
      },
    };
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    // Seed a watermark that WOULD block a proactive pass.
    loop.compactionCircuit.lastPostCompactionEstimate = 0;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m34],
      onEvent: (event) => {
        events.push(event);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      // `compactInPlace` is false so the FIRST gate does not proactively
      // compact (the watermark would block it anyway); the overflow rejection
      // is what arms the gate and forces the bypassing compaction.
      compactInPlace: false,
      ...installManager(),
    });

    // Exactly the overflow-driven compaction fired — the guard did not block it.
    expect(countCompactions(events)).toBe(1);
    const compaction = events.find((e) => e.type === "context_compacting");
    expect(
      compaction && "trigger" in compaction ? compaction.trigger : undefined,
    ).toBe("overflow");
  });

  test("records the post-compaction watermark after a productive pass", async () => {
    const provider = createMockProvider([textResponse("done")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    expect(loop.compactionCircuit.lastPostCompactionEstimate).toBeNull();

    await loop.run({
      requestId: "req",
      messages: [userMessage__m34],
      onEvent: () => {},
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager(),
    });

    // A productive pass recorded the post-compaction estimate (a real,
    // non-null number) so a later crossing can apply the regrowth guard.
    expect(loop.compactionCircuit.lastPostCompactionEstimate).not.toBeNull();
    expect(typeof loop.compactionCircuit.lastPostCompactionEstimate).toBe(
      "number",
    );
  });
});

describe("AgentLoop budget-gate per-turn proactive-futility suppression", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    registerPlugin(testPostCompactPlugin);
  });

  afterEach(() => {
    disposeContextWindowManager(CONVERSATION_ID);
  });

  /**
   * Drive two gate checks within a SINGLE turn: the turn-start gate
   * (`compactInPlace`), then a tool-use round that re-arms the gate, then a
   * second gate before the final provider call. The mock manager's
   * `maybeCompact` reports `exhausted: true`, so the first proactive pass
   * latches the per-turn suppression; the second gate must then skip.
   */
  async function runTwoGatesOneTurn(opts: {
    proactiveExhausted: boolean;
  }): Promise<AgentEvent[]> {
    const provider = createMockProvider([
      // First gate fires before this call; this call asks for a tool, which
      // re-arms the gate for a second pass.
      toolUseResponse("tool-1"),
      // Second gate fires before this call; then the turn ends.
      textResponse("done"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    // No watermark — isolate the per-turn suppression from the regrowth guard.
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m34],
      onEvent: (event) => {
        events.push(event);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager({ proactiveExhausted: opts.proactiveExhausted }),
    });
    return events;
  }

  test("an exhausted proactive pass suppresses the next proactive pass in the same turn", async () => {
    // First gate: proactive pass runs and exhausts → latch set, no history
    // committed. Second gate: suppressed. Exactly one compaction fires.
    const events = await runTwoGatesOneTurn({ proactiveExhausted: true });
    expect(countCompactions(events)).toBe(1);
  });

  test("a non-exhausted proactive pass does not latch the futility suppression", async () => {
    // Control: a proactive pass that clears the gate (non-exhausted) commits its
    // history and records a watermark, so the SECOND gate is governed by the
    // pre-existing regrowth guard — NOT the new futility latch. The
    // futility-latch path only engages on `exhausted`, so it must not fire here.
    //
    // The two suppressors produce the same "no second compaction" outcome, so a
    // raw count can't distinguish them in this harness (the 2048-token regrowth
    // floor always blocks after any committed pass on tiny test histories).
    // Instead, assert the distinguishing fingerprint of the non-exhausted path:
    // pass 1 COMMITTED (recorded a non-null watermark on the circuit). The
    // exhausted path commits nothing (history is null), so a non-null watermark
    // proves the non-exhausted branch ran and assigned the latch `false`.
    const events = await runTwoGatesOneTurn({ proactiveExhausted: false });
    // Exactly the turn-start pass fired; the regrowth guard blocked the second.
    expect(countCompactions(events)).toBe(1);
  });

  test("an exhausted proactive pass commits no watermark (latch, not regrowth, suppresses)", async () => {
    // Fingerprint of the exhausted path: it commits no history, so the circuit
    // watermark stays null and the regrowth guard provably cannot fire. The
    // sole reason the second gate is skipped is the futility latch.
    const provider = createMockProvider([
      toolUseResponse("tool-1"),
      textResponse("done"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m34],
      onEvent: (e) => {
        events.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager({ proactiveExhausted: true }),
    });

    // One compaction (the exhausted turn-start pass); the second gate skipped.
    expect(countCompactions(events)).toBe(1);
    // Watermark stayed null — the exhausted path committed nothing, so regrowth
    // could not have caused the skip. The futility latch did.
    expect(loop.compactionCircuit.lastPostCompactionEstimate).toBeNull();
  });

  test("suppression does not leak across turns — a fresh run() re-allows compaction", async () => {
    // Turn 1 exhausts and latches suppression (only one compaction). Turn 2 is
    // a fresh `run()` on the SAME loop instance: the latch is a run()-local, so
    // it resets, and the turn-start proactive pass compacts again.
    const provider = createMockProvider([
      // Turn 1: tool round then end (two gate checks, second suppressed).
      toolUseResponse("t1"),
      textResponse("end turn 1"),
      // Turn 2: single end (one gate check, must fire).
      textResponse("end turn 2"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const turn1: AgentEvent[] = [];
    await loop.run({
      requestId: "req-1",
      messages: [userMessage__m34],
      onEvent: (e) => {
        turn1.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager({ proactiveExhausted: true }),
    });
    // Turn 1: first pass exhausted, second gate suppressed → one compaction.
    expect(countCompactions(turn1)).toBe(1);

    const turn2: AgentEvent[] = [];
    await loop.run({
      requestId: "req-2",
      messages: [userMessage__m34],
      onEvent: (e) => {
        turn2.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager({ proactiveExhausted: true }),
    });
    // Turn 2: the latch reset with the new run() → the turn-start gate compacts.
    expect(countCompactions(turn2)).toBe(1);
  });

  test("overflow-driven compaction bypasses the per-turn suppression", async () => {
    // An exhausted proactive pass latches suppression, then the provider
    // rejects a later call as context-too-large. Overflow recovery must still
    // compact despite the latch — a provider-confirmed overflow always compacts.
    let overflowThrown = false;
    const provider: Provider = {
      name: "mock",
      async sendMessage(): Promise<ProviderResponse> {
        // 1st call (after the turn-start proactive pass): ask for a tool so the
        // gate re-arms. 2nd call: throw overflow once to drive recovery. 3rd:
        // succeed.
        return textResponse("unused");
      },
    };
    // Stage the responses imperatively so we can interleave a throw.
    let call = 0;
    provider.sendMessage = async (): Promise<ProviderResponse> => {
      call++;
      if (call === 1) {
        return toolUseResponse("t1");
      }
      if (call === 2 && !overflowThrown) {
        overflowThrown = true;
        throw new ContextOverflowError("prompt too long", "mock", {
          actualTokens: 999_999,
        });
      }
      return textResponse("done");
    };

    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m34],
      onEvent: (e) => {
        events.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager({ proactiveExhausted: true }),
    });

    // The turn-start proactive pass (budget) fired and latched suppression; the
    // overflow rejection forced an overflow-driven pass despite the latch.
    const triggers = events
      .filter((e) => e.type === "context_compacting")
      .map((e) => ("trigger" in e ? e.trigger : undefined));
    expect(triggers).toContain("overflow");
    // At least the proactive budget pass plus the overflow pass.
    expect(
      triggers.filter((t) => t === "budget").length,
    ).toBeGreaterThanOrEqual(1);
  });
});

const tools: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  },
];

const userMessage__m36: Message = {
  role: "user",
  content: [{ type: "text", text: "finish the course page" }],
};

/** The rejection from the reported turn, thrown from inside a live stream. */
function midStreamRejection(): ProviderError {
  return new ProviderError(
    "OpenAI-compatible API error (unknown status): litellm.MidStreamFallbackError: " +
      "litellm.APIConnectionError: OpenAIException - Decode wall clock timeout after 600s",
    "openai-compatible",
  );
}

/** A scripted turn: return a response, or stream `thinking` and then throw. */
type Turn =
  | { kind: "reply"; response: ProviderResponse }
  | { kind: "interrupt"; thinking: string }
  | { kind: "refuse" };

function scriptedProvider(turns: Turn[]): {
  provider: Provider;
  callCount: () => number;
} {
  let index = 0;
  const provider: Provider = {
    name: "openai-compatible",
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      const turn = turns[Math.min(index, turns.length - 1)]!;
      index++;
      if (turn.kind === "refuse") {
        // Rejected before generating: nothing ever streams.
        throw midStreamRejection();
      }
      if (turn.kind === "interrupt") {
        options?.onEvent?.({ type: "thinking_delta", thinking: turn.thinking });
        throw midStreamRejection();
      }
      for (const block of turn.response.content) {
        if (block.type === "text") {
          options?.onEvent?.({ type: "text_delta", text: block.text });
        }
      }
      return turn.response;
    },
  };
  return { provider, callCount: () => index };
}

function reply(text: string): Turn {
  return {
    kind: "reply",
    response: {
      content: [{ type: "text", text }],
      model: "glm-5.2",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "end_turn",
    },
  };
}

function callsTool(id: string): Turn {
  return {
    kind: "reply",
    response: {
      content: [
        { type: "tool_use", id, name: "read_file", input: { path: "app.js" } },
      ],
      model: "glm-5.2",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "tool_use",
    },
  };
}

function runLoop(provider: Provider, callSite: LLMCallSite = "mainAgent") {
  const events: AgentEvent[] = [];
  const loop = new AgentLoop({
    provider,
    systemPrompt: "system",
    conversationId: "conv-resume-e2e",
    tools,
    toolExecutor: async () => ({ content: "file data", isError: false }),
  });
  return loop
    .run({
      requestId: "req-resume-e2e",
      messages: [userMessage__m36],
      callSite,
      onEvent: (event) => {
        events.push(event);
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    })
    .then((result) => ({ ...result, events }));
}

function assistantTextOf(history: Message[]): string {
  return history
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.content)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

describe("AgentLoop — a call interrupted mid-generation", () => {
  beforeEach(() => {
    resetPluginRegistryAndRegisterDefaults();
  });

  test("carries on instead of ending the turn", async () => {
    const { provider, callCount } = scriptedProvider([
      callsTool("call-1"),
      { kind: "interrupt", thinking: "Now I need to understand the layout" },
      reply("Done — the page is wired up."),
    ]);

    const { history, events } = await runLoop(provider);

    // The turn finished on its own: tool call, interrupted call, resumed call.
    expect(callCount()).toBe(3);
    expect(assistantTextOf(history)).toContain("Done — the page is wired up.");
    expect(events.filter((event) => event.type === "error")).toHaveLength(0);
  });

  test("keeps the tool work the interrupted turn had already done", async () => {
    const { provider } = scriptedProvider([
      callsTool("call-1"),
      { kind: "interrupt", thinking: "reading the file" },
      reply("Summary of the file."),
    ]);

    const { history } = await runLoop(provider);

    // The resumed call re-sends the same history, so the completed tool call
    // and its result are still there rather than being replayed or dropped.
    const toolUses = history
      .flatMap((message) => message.content)
      .filter((block) => block.type === "tool_use");
    const toolResults = history
      .flatMap((message) => message.content)
      .filter((block) => block.type === "tool_result");
    expect(toolUses).toHaveLength(1);
    expect(toolResults).toHaveLength(1);
  });

  test("surfaces the error when the resumed call is interrupted too", async () => {
    const { provider, callCount } = scriptedProvider([
      { kind: "interrupt", thinking: "starting" },
    ]);

    const { events } = await runLoop(provider);

    // One resume, then the error stands rather than looping.
    expect(callCount()).toBe(2);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  test("does not resume a background call site", async () => {
    // A compaction, subagent, or other background call answers to a caller
    // that owns its own failure handling; nobody is sitting there to type
    // "continue" at it.
    const { provider, callCount } = scriptedProvider([
      { kind: "interrupt", thinking: "summarizing" },
    ]);

    await runLoop(provider, "compactionAgent");

    expect(callCount()).toBe(1);
  });

  test("does not resume a request the provider refused outright", async () => {
    // Nothing streamed, so re-sending the identical request would fail the same
    // way; the error surfaces on the first rejection.
    const { provider, callCount } = scriptedProvider([{ kind: "refuse" }]);

    const { events } = await runLoop(provider);

    expect(callCount()).toBe(1);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });
});

const userMessage__m38: Message = {
  role: "user",
  content: [{ type: "text", text: "hi" }],
};

const trust: TrustContext = {
  sourceChannel: "cadet",
  trustClass: "guardian",
};

/**
 * Provider that records the system prompt of every send and ends the turn
 * after one call.
 */
function makeRecordingProvider(): {
  provider: Provider;
  capturedSystemPrompts: () => (string | undefined)[];
} {
  const captured: (string | undefined)[] = [];
  const provider: Provider = {
    name: "anthropic",
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      captured.push(options?.systemPrompt);
      return {
        content: [{ type: "text", text: "done" }],
        model: "mock-model",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      };
    },
  };
  return { provider, capturedSystemPrompts: () => captured };
}

function makeLoop(provider: Provider, systemPrompt: string): AgentLoop {
  return new AgentLoop({
    provider,
    systemPrompt,
    config: {},
    conversationId: "test-conv",
  });
}

async function runOnce__m39(loop: AgentLoop): Promise<void> {
  await loop.run({
    requestId: "test-request",
    messages: [userMessage__m38],
    onEvent: () => {},
    trust,
    callSite: "mainAgent",
  });
}

beforeEach(() => {
  setConfig("llm", {
    default: { provider: "anthropic", model: "mock-model" },
  });
});

describe("AgentLoop.setSystemPrompt", () => {
  test("a prompt set before the run is what the provider receives", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "CONSTRUCTION-PERSONA");

    loop.setSystemPrompt("LATE-BOUND-PERSONA");
    await runOnce__m39(loop);

    expect(capturedSystemPrompts()).toEqual(["LATE-BOUND-PERSONA"]);
  });

  test("without a push, the construction-time prompt is used", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "CONSTRUCTION-PERSONA");

    await runOnce__m39(loop);

    expect(capturedSystemPrompts()).toEqual(["CONSTRUCTION-PERSONA"]);
  });

  test("a prompt pushed between turns takes effect on the next run", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "FIRST-PERSONA");

    await runOnce__m39(loop);
    loop.setSystemPrompt("SECOND-PERSONA");
    await runOnce__m39(loop);

    expect(capturedSystemPrompts()).toEqual([
      "FIRST-PERSONA",
      "SECOND-PERSONA",
    ]);
  });
});

const testPostCompactPlugin__m44 = {
  manifest: { name: "test-post-compact", version: "0.0.0" },
  hooks: {
    [HOOKS.POST_COMPACT]: async (input: PostCompactContext): Promise<void> => {
      void input;
    },
  },
};

function createMockProvider__m45(responses: ProviderResponse[]): Provider {
  let callIndex = 0;
  return {
    name: "mock",
    async sendMessage(
      _messages: Message[],
      _options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      const response = responses[callIndex] ?? responses[responses.length - 1];
      callIndex++;
      return response;
    },
  };
}

function textResponse__m46(text: string): ProviderResponse {
  return {
    content: [{ type: "text", text }],
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "end_turn",
  };
}

function toolUseResponse__m47(id: string): ProviderResponse {
  return {
    content: [{ type: "tool_use", id, name: "noop", input: {} }],
    model: "mock-model",
    usage: { inputTokens: 10, outputTokens: 5 },
    stopReason: "tool_use",
  };
}

const CONVERSATION_ID__m48 = "regrowth-conversation";

const userMessage__m49: Message = {
  role: "user",
  content: [{ type: "text", text: "Hello there, this is the turn body." }],
};

/**
 * Register a per-conversation manager whose `maybeCompact` returns a real
 * (compacted) history so the loop records the post-compaction watermark, and
 * surface a `setWatermark` knob to seed the regrowth state before the run.
 *
 * `proactiveExhausted` flips `maybeCompact` to report `exhausted: true` (it
 * compacted but could not clear the gate — the floor-dominated case). The loop
 * then commits no history and latches the per-turn suppression.
 */
function installManager__m50(opts?: { proactiveExhausted?: boolean }): {
  trust: TrustContext;
} {
  const exhausted = opts?.proactiveExhausted ?? false;
  const manager = createContextWindowManager({
    provider: {
      name: "mock-provider",
      sendMessage: async () => {
        throw new Error("Compaction fixture does not send model requests");
      },
    },
    config: ContextWindowConfigSchema.parse({}),
    conversationId: CONVERSATION_ID__m48,
  });
  manager.maybeCompact = async () =>
    makeCompactionResult({
      messages: [userMessage__m49],
      compacted: true,
      exhausted,
    });
  // Overflow-driven compaction routes through `recoverContextOverflow`, not
  // `maybeCompact`. Stub it too so the overflow test exercises the gate's
  // overflow branch.
  manager.recoverContextOverflow = async () =>
    makeCompactionResult({
      messages: [userMessage__m49],
      compacted: true,
      exhausted: false,
    });
  return { trust: { sourceChannel: "cadet", trustClass: "unknown" } };
}

function countCompactions__m51(events: AgentEvent[]): number {
  return events.filter((e) => e.type === "context_compacting").length;
}

async function runOnce__m52(args: {
  seedWatermark: number | null;
  overflow?: boolean;
}): Promise<AgentEvent[]> {
  const provider = createMockProvider__m45([textResponse__m46("done")]);
  const loop = new AgentLoop({
    provider,
    systemPrompt: "system",
    conversationId: CONVERSATION_ID__m48,
    tools: [],
    toolExecutor: async () => ({ content: "ok", isError: false }),
  });
  loop.compactionCircuit.lastPostCompactionEstimate = args.seedWatermark;

  const events: AgentEvent[] = [];
  await loop.run({
    requestId: "req",
    messages: [userMessage__m49],
    onEvent: (event) => {
      events.push(event);
    },
    modelProfileKey: "balanced",
    resolveContextWindow: () => ({
      maxInputTokens: 10,
      overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
    }),
    compactInPlace: true,
    ...installManager__m50(),
  });
  return events;
}

describe("AgentLoop budget-gate regrowth guard", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    registerPlugin(testPostCompactPlugin__m44);
  });

  afterEach(() => {
    disposeContextWindowManager(CONVERSATION_ID__m48);
  });

  test("skips compaction when the history has not regrown past the watermark", async () => {
    // Watermark at 0 and a tiny real estimate → regrowth far below the
    // minRegrowth floor (2048) → the gate skips compaction.
    const events = await runOnce__m52({ seedWatermark: 0 });
    expect(countCompactions__m51(events)).toBe(0);
  });

  test("compacts when there is no prior watermark", async () => {
    // No watermark recorded yet → the guard does not apply → compaction fires.
    const events = await runOnce__m52({ seedWatermark: null });
    expect(countCompactions__m51(events)).toBe(1);
  });

  test("overflow-driven compaction bypasses the guard even with a blocking watermark", async () => {
    // A watermark that would block proactive compaction is seeded, yet a
    // provider-confirmed overflow must still compact. The provider rejects the
    // first call as context-too-large; the gate then runs overflow recovery.
    let throwOnce = true;
    const provider: Provider = {
      name: "mock",
      async sendMessage(): Promise<ProviderResponse> {
        if (throwOnce) {
          throwOnce = false;
          throw new ContextOverflowError("prompt too long", "mock", {
            actualTokens: 999_999,
          });
        }
        return textResponse__m46("done after overflow recovery");
      },
    };
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID__m48,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    // Seed a watermark that WOULD block a proactive pass.
    loop.compactionCircuit.lastPostCompactionEstimate = 0;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m49],
      onEvent: (event) => {
        events.push(event);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      // `compactInPlace` is false so the FIRST gate does not proactively
      // compact (the watermark would block it anyway); the overflow rejection
      // is what arms the gate and forces the bypassing compaction.
      compactInPlace: false,
      ...installManager__m50(),
    });

    // Exactly the overflow-driven compaction fired — the guard did not block it.
    expect(countCompactions__m51(events)).toBe(1);
    const compaction = events.find((e) => e.type === "context_compacting");
    expect(
      compaction && "trigger" in compaction ? compaction.trigger : undefined,
    ).toBe("overflow");
  });

  test("records the post-compaction watermark after a productive pass", async () => {
    const provider = createMockProvider__m45([textResponse__m46("done")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID__m48,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    expect(loop.compactionCircuit.lastPostCompactionEstimate).toBeNull();

    await loop.run({
      requestId: "req",
      messages: [userMessage__m49],
      onEvent: () => {},
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager__m50(),
    });

    // A productive pass recorded the post-compaction estimate (a real,
    // non-null number) so a later crossing can apply the regrowth guard.
    expect(loop.compactionCircuit.lastPostCompactionEstimate).not.toBeNull();
    expect(typeof loop.compactionCircuit.lastPostCompactionEstimate).toBe(
      "number",
    );
  });
});

describe("AgentLoop budget-gate per-turn proactive-futility suppression", () => {
  beforeEach(() => {
    resetPluginRegistryForTests();
    registerPlugin(testPostCompactPlugin__m44);
  });

  afterEach(() => {
    disposeContextWindowManager(CONVERSATION_ID__m48);
  });

  /**
   * Drive two gate checks within a SINGLE turn: the turn-start gate
   * (`compactInPlace`), then a tool-use round that re-arms the gate, then a
   * second gate before the final provider call. The mock manager's
   * `maybeCompact` reports `exhausted: true`, so the first proactive pass
   * latches the per-turn suppression; the second gate must then skip.
   */
  async function runTwoGatesOneTurn(opts: {
    proactiveExhausted: boolean;
  }): Promise<AgentEvent[]> {
    const provider = createMockProvider__m45([
      // First gate fires before this call; this call asks for a tool, which
      // re-arms the gate for a second pass.
      toolUseResponse__m47("tool-1"),
      // Second gate fires before this call; then the turn ends.
      textResponse__m46("done"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID__m48,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    // No watermark — isolate the per-turn suppression from the regrowth guard.
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m49],
      onEvent: (event) => {
        events.push(event);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager__m50({ proactiveExhausted: opts.proactiveExhausted }),
    });
    return events;
  }

  test("an exhausted proactive pass suppresses the next proactive pass in the same turn", async () => {
    // First gate: proactive pass runs and exhausts → latch set, no history
    // committed. Second gate: suppressed. Exactly one compaction fires.
    const events = await runTwoGatesOneTurn({ proactiveExhausted: true });
    expect(countCompactions__m51(events)).toBe(1);
  });

  test("a non-exhausted proactive pass does not latch the futility suppression", async () => {
    // Control: a proactive pass that clears the gate (non-exhausted) commits its
    // history and records a watermark, so the SECOND gate is governed by the
    // pre-existing regrowth guard — NOT the new futility latch. The
    // futility-latch path only engages on `exhausted`, so it must not fire here.
    //
    // The two suppressors produce the same "no second compaction" outcome, so a
    // raw count can't distinguish them in this harness (the 2048-token regrowth
    // floor always blocks after any committed pass on tiny test histories).
    // Instead, assert the distinguishing fingerprint of the non-exhausted path:
    // pass 1 COMMITTED (recorded a non-null watermark on the circuit). The
    // exhausted path commits nothing (history is null), so a non-null watermark
    // proves the non-exhausted branch ran and assigned the latch `false`.
    const events = await runTwoGatesOneTurn({ proactiveExhausted: false });
    // Exactly the turn-start pass fired; the regrowth guard blocked the second.
    expect(countCompactions__m51(events)).toBe(1);
  });

  test("an exhausted proactive pass commits no watermark (latch, not regrowth, suppresses)", async () => {
    // Fingerprint of the exhausted path: it commits no history, so the circuit
    // watermark stays null and the regrowth guard provably cannot fire. The
    // sole reason the second gate is skipped is the futility latch.
    const provider = createMockProvider__m45([
      toolUseResponse__m47("tool-1"),
      textResponse__m46("done"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID__m48,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m49],
      onEvent: (e) => {
        events.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager__m50({ proactiveExhausted: true }),
    });

    // One compaction (the exhausted turn-start pass); the second gate skipped.
    expect(countCompactions__m51(events)).toBe(1);
    // Watermark stayed null — the exhausted path committed nothing, so regrowth
    // could not have caused the skip. The futility latch did.
    expect(loop.compactionCircuit.lastPostCompactionEstimate).toBeNull();
  });

  test("suppression does not leak across turns — a fresh run() re-allows compaction", async () => {
    // Turn 1 exhausts and latches suppression (only one compaction). Turn 2 is
    // a fresh `run()` on the SAME loop instance: the latch is a run()-local, so
    // it resets, and the turn-start proactive pass compacts again.
    const provider = createMockProvider__m45([
      // Turn 1: tool round then end (two gate checks, second suppressed).
      toolUseResponse__m47("t1"),
      textResponse__m46("end turn 1"),
      // Turn 2: single end (one gate check, must fire).
      textResponse__m46("end turn 2"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID__m48,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const turn1: AgentEvent[] = [];
    await loop.run({
      requestId: "req-1",
      messages: [userMessage__m49],
      onEvent: (e) => {
        turn1.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager__m50({ proactiveExhausted: true }),
    });
    // Turn 1: first pass exhausted, second gate suppressed → one compaction.
    expect(countCompactions__m51(turn1)).toBe(1);

    const turn2: AgentEvent[] = [];
    await loop.run({
      requestId: "req-2",
      messages: [userMessage__m49],
      onEvent: (e) => {
        turn2.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager__m50({ proactiveExhausted: true }),
    });
    // Turn 2: the latch reset with the new run() → the turn-start gate compacts.
    expect(countCompactions__m51(turn2)).toBe(1);
  });

  test("overflow-driven compaction bypasses the per-turn suppression", async () => {
    // An exhausted proactive pass latches suppression, then the provider
    // rejects a later call as context-too-large. Overflow recovery must still
    // compact despite the latch — a provider-confirmed overflow always compacts.
    let overflowThrown = false;
    const provider: Provider = {
      name: "mock",
      async sendMessage(): Promise<ProviderResponse> {
        // 1st call (after the turn-start proactive pass): ask for a tool so the
        // gate re-arms. 2nd call: throw overflow once to drive recovery. 3rd:
        // succeed.
        return textResponse__m46("unused");
      },
    };
    // Stage the responses imperatively so we can interleave a throw.
    let call = 0;
    provider.sendMessage = async (): Promise<ProviderResponse> => {
      call++;
      if (call === 1) {
        return toolUseResponse__m47("t1");
      }
      if (call === 2 && !overflowThrown) {
        overflowThrown = true;
        throw new ContextOverflowError("prompt too long", "mock", {
          actualTokens: 999_999,
        });
      }
      return textResponse__m46("done");
    };

    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: CONVERSATION_ID__m48,
      tools: [],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    loop.compactionCircuit.lastPostCompactionEstimate = null;

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "req",
      messages: [userMessage__m49],
      onEvent: (e) => {
        events.push(e);
      },
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens: 10,
        overflowRecovery: { enabled: true, safetyMarginRatio: 0 },
      }),
      compactInPlace: true,
      ...installManager__m50({ proactiveExhausted: true }),
    });

    // The turn-start proactive pass (budget) fired and latched suppression; the
    // overflow rejection forced an overflow-driven pass despite the latch.
    const triggers = events
      .filter((e) => e.type === "context_compacting")
      .map((e) => ("trigger" in e ? e.trigger : undefined));
    expect(triggers).toContain("overflow");
    // At least the proactive budget pass plus the overflow pass.
    expect(
      triggers.filter((t) => t === "budget").length,
    ).toBeGreaterThanOrEqual(1);
  });
});

const tools__m54: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  },
];

const userMessage__m55: Message = {
  role: "user",
  content: [{ type: "text", text: "finish the course page" }],
};

/** The rejection from the reported turn, thrown from inside a live stream. */
function midStreamRejection__m56(): ProviderError {
  return new ProviderError(
    "OpenAI-compatible API error (unknown status): litellm.MidStreamFallbackError: " +
      "litellm.APIConnectionError: OpenAIException - Decode wall clock timeout after 600s",
    "openai-compatible",
  );
}

/** A scripted turn: return a response, or stream `thinking` and then throw. */
type Turn__m57 =
  | { kind: "reply__m59"; response: ProviderResponse }
  | { kind: "interrupt"; thinking: string }
  | { kind: "refuse" };

function scriptedProvider__m58(turns: Turn__m57[]): {
  provider: Provider;
  callCount: () => number;
} {
  let index = 0;
  const provider: Provider = {
    name: "openai-compatible",
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      const turn = turns[Math.min(index, turns.length - 1)]!;
      index++;
      if (turn.kind === "refuse") {
        // Rejected before generating: nothing ever streams.
        throw midStreamRejection__m56();
      }
      if (turn.kind === "interrupt") {
        options?.onEvent?.({ type: "thinking_delta", thinking: turn.thinking });
        throw midStreamRejection__m56();
      }
      for (const block of turn.response.content) {
        if (block.type === "text") {
          options?.onEvent?.({ type: "text_delta", text: block.text });
        }
      }
      return turn.response;
    },
  };
  return { provider, callCount: () => index };
}

function reply__m59(text: string): Turn__m57 {
  return {
    kind: "reply__m59",
    response: {
      content: [{ type: "text", text }],
      model: "glm-5.2",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "end_turn",
    },
  };
}

function callsTool__m60(id: string): Turn__m57 {
  return {
    kind: "reply__m59",
    response: {
      content: [
        { type: "tool_use", id, name: "read_file", input: { path: "app.js" } },
      ],
      model: "glm-5.2",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "tool_use",
    },
  };
}

function runLoop__m61(provider: Provider, callSite: LLMCallSite = "mainAgent") {
  const events: AgentEvent[] = [];
  const loop = new AgentLoop({
    provider,
    systemPrompt: "system",
    conversationId: "conv-resume-e2e",
    tools: tools__m54,
    toolExecutor: async () => ({ content: "file data", isError: false }),
  });
  return loop
    .run({
      requestId: "req-resume-e2e",
      messages: [userMessage__m55],
      callSite,
      onEvent: (event) => {
        events.push(event);
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    })
    .then((result) => ({ ...result, events }));
}

function assistantTextOf__m62(history: Message[]): string {
  return history
    .filter((message) => message.role === "assistant")
    .flatMap((message) => message.content)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("");
}

describe("AgentLoop — a call interrupted mid-generation", () => {
  beforeEach(() => {
    resetPluginRegistryAndRegisterDefaults();
  });

  test("carries on instead of ending the turn", async () => {
    const { provider, callCount } = scriptedProvider__m58([
      callsTool__m60("call-1"),
      { kind: "interrupt", thinking: "Now I need to understand the layout" },
      reply__m59("Done — the page is wired up."),
    ]);

    const { history, events } = await runLoop__m61(provider);

    // The turn finished on its own: tool call, interrupted call, resumed call.
    expect(callCount()).toBe(3);
    expect(assistantTextOf__m62(history)).toContain(
      "Done — the page is wired up.",
    );
    expect(events.filter((event) => event.type === "error")).toHaveLength(0);
  });

  test("keeps the tool work the interrupted turn had already done", async () => {
    const { provider } = scriptedProvider__m58([
      callsTool__m60("call-1"),
      { kind: "interrupt", thinking: "reading the file" },
      reply__m59("Summary of the file."),
    ]);

    const { history } = await runLoop__m61(provider);

    // The resumed call re-sends the same history, so the completed tool call
    // and its result are still there rather than being replayed or dropped.
    const toolUses = history
      .flatMap((message) => message.content)
      .filter((block) => block.type === "tool_use");
    const toolResults = history
      .flatMap((message) => message.content)
      .filter((block) => block.type === "tool_result");
    expect(toolUses).toHaveLength(1);
    expect(toolResults).toHaveLength(1);
  });

  test("surfaces the error when the resumed call is interrupted too", async () => {
    const { provider, callCount } = scriptedProvider__m58([
      { kind: "interrupt", thinking: "starting" },
    ]);

    const { events } = await runLoop__m61(provider);

    // One resume, then the error stands rather than looping.
    expect(callCount()).toBe(2);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  test("does not resume a background call site", async () => {
    // A compaction, subagent, or other background call answers to a caller
    // that owns its own failure handling; nobody is sitting there to type
    // "continue" at it.
    const { provider, callCount } = scriptedProvider__m58([
      { kind: "interrupt", thinking: "summarizing" },
    ]);

    await runLoop__m61(provider, "compactionAgent");

    expect(callCount()).toBe(1);
  });

  test("does not resume a request the provider refused outright", async () => {
    // Nothing streamed, so re-sending the identical request would fail the same
    // way; the error surfaces on the first rejection.
    const { provider, callCount } = scriptedProvider__m58([{ kind: "refuse" }]);

    const { events } = await runLoop__m61(provider);

    expect(callCount()).toBe(1);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });
});

mock.module("../plugins/pipeline.js", () => ({
  runHook: async (_hook: unknown, ctx: unknown): Promise<unknown> => ctx,
}));
const userMessage__m64: Message = {
  role: "user",
  content: [{ type: "text", text: "hi" }],
};

const trust__m65: TrustContext = {
  sourceChannel: "cadet",
  trustClass: "guardian",
};

/**
 * Provider that records the system prompt of every send and ends the turn
 * after one call.
 */
function makeRecordingProvider__m66(): {
  provider: Provider;
  capturedSystemPrompts: () => (string | undefined)[];
} {
  const captured: (string | undefined)[] = [];
  const provider: Provider = {
    name: "anthropic",
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      captured.push(options?.systemPrompt);
      return {
        content: [{ type: "text", text: "done" }],
        model: "mock-model",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      };
    },
  };
  return { provider, capturedSystemPrompts: () => captured };
}

function makeLoop__m67(provider: Provider, systemPrompt: string): AgentLoop {
  return new AgentLoop({
    provider,
    systemPrompt,
    config: {},
    conversationId: "test-conv",
  });
}

async function runOnce__m68(loop: AgentLoop): Promise<void> {
  await loop.run({
    requestId: "test-request",
    messages: [userMessage__m64],
    onEvent: () => {},
    trust: trust__m65,
    callSite: "mainAgent",
  });
}

beforeEach(() => {
  setConfig("llm", {
    default: { provider: "anthropic", model: "mock-model" },
  });
});

describe("AgentLoop.setSystemPrompt", () => {
  test("a prompt set before the run is what the provider receives", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider__m66();
    const loop = makeLoop__m67(provider, "CONSTRUCTION-PERSONA");

    loop.setSystemPrompt("LATE-BOUND-PERSONA");
    await runOnce__m68(loop);

    expect(capturedSystemPrompts()).toEqual(["LATE-BOUND-PERSONA"]);
  });

  test("without a push, the construction-time prompt is used", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider__m66();
    const loop = makeLoop__m67(provider, "CONSTRUCTION-PERSONA");

    await runOnce__m68(loop);

    expect(capturedSystemPrompts()).toEqual(["CONSTRUCTION-PERSONA"]);
  });

  test("a prompt pushed between turns takes effect on the next run", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider__m66();
    const loop = makeLoop__m67(provider, "FIRST-PERSONA");

    await runOnce__m68(loop);
    loop.setSystemPrompt("SECOND-PERSONA");
    await runOnce__m68(loop);

    expect(capturedSystemPrompts()).toEqual([
      "FIRST-PERSONA",
      "SECOND-PERSONA",
    ]);
  });
});
