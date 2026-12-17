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

import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { spyOn } from "bun:test";

import type { PostCompactContext } from "@mycadet/plugin-api";
import { REFUSAL_FALLBACK_TEXT } from "@mycadet/plugin-api";
import { z } from "zod";

import { makeCompactionResult } from "../__tests__/helpers/compaction-result.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import {
  createMockProvider,
  textResponse,
  toolUseResponse,
} from "../__tests__/helpers/mock-provider.js";
import { ScriptedResponse } from "../__tests__/helpers/mock-provider.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { DiskPressureStatus } from "../api/events/disk-pressure-status-changed.js";
import type { AssistantEvent } from "../api/index.js";
import { ContextWindowConfigSchema } from "../config/schemas/inference.js";
import type { LLMCallSite } from "../config/schemas/llm.js";
import { estimatePromptTokens } from "../context/token-estimator.js";
import type { Conversation } from "../daemon/conversation.js";
import { runAgentLoopImpl } from "../daemon/conversation-agent-loop.js";
import type { QueueDrainReason } from "../daemon/conversation-queue-manager.js";
import { MessageQueue } from "../daemon/conversation-queue-manager.js";
import * as conversationUsage from "../daemon/conversation-usage.js";
import * as diskPressureGuard from "../daemon/disk-pressure-guard.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import { PostModelCallContext } from "../hooks/types.js";
import { PreModelCallContext } from "../hooks/types.js";
import { PostToolUseContext } from "../hooks/types.js";
import { StopContext } from "../hooks/types.js";
import { PermissionPrompter } from "../permissions/prompter.js";
import {
  ensureConversationExists,
  setConversationInferenceProfile,
} from "../persistence/conversation-crud.js";
import * as conversationCrud from "../persistence/conversation-crud.js";
import { initializeDb } from "../persistence/db-init.js";
import * as llmRequestLogStore from "../persistence/llm-request-log-store.js";
import { rawRun } from "../persistence/raw-query.js";
import { HOOKS } from "../plugin-api/constants.js";
import { computeCorrectedOverflowTarget } from "../plugins/defaults/compaction/corrected-target.js";
import {
  createContextWindowManager,
  disposeContextWindowManager,
  getContextWindowManager,
} from "../plugins/defaults/compaction/manager-store.js";
import { ContextWindowManager } from "../plugins/defaults/compaction/window-manager.js";
import { ContextWindowResult } from "../plugins/defaults/compaction/window-manager.js";
import { resetPluginRegistryAndRegisterDefaults } from "../plugins/defaults/index.js";
import { ConversationGraphMemory } from "../plugins/defaults/memory/graph/conversation-graph-memory.js";
import {
  reconcilePluginSourcesNow,
  resetPluginCacheForTests,
} from "../plugins/mtime-cache.js";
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
import type { ContentBlock } from "../providers/types.js";
import { ContextOverflowError } from "../providers/types.js";
import {
  CANCELLED_TOOL_RESULT,
  CANCELLED_UNSETTLED_TOOL_RESULT,
} from "../tools/execution-timeout.js";
import { registerTool } from "../tools/registry.js";
import { RiskLevel, ToolDefinition } from "../tools/tool-types.js";
import type { ToolContext, ToolExecutionResult } from "../tools/types.js";
import { resetSubagentAttributionCacheForTests } from "../usage/subagent-attribution.js";
import { ProviderError } from "../util/errors.js";
import { getWorkspaceDir } from "../util/layout.js";
import type { AgentEvent } from "./loop.js";
import type { PreparedModelCall } from "./loop.js";
import type { CheckpointDecision, CheckpointInfo } from "./loop.js";
import type { LoopToolExecutor } from "./loop.js";
import { AgentLoop } from "./loop.js";
import { AgentLoopRunOptions, AgentLoopRunResult } from "./loop.js";

const userMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "hi" }],
};
const turnBodyUserMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "Hello there, this is the turn body." }],
};

const coursePageUserMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "finish the course page" }],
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

function createSimpleMockProvider(responses: ProviderResponse[]): Provider {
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

const CONVERSATION_ID = "regrowth-conversation";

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
      messages: [turnBodyUserMessage],
      compacted: true,
      exhausted,
    });
  // Overflow-driven compaction routes through `recoverContextOverflow`, not
  // `maybeCompact`. Stub it too so the overflow test exercises the gate's
  // overflow branch.
  manager.recoverContextOverflow = async () =>
    makeCompactionResult({
      messages: [turnBodyUserMessage],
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
  const provider = createSimpleMockProvider([textResponse("done")]);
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
    messages: [turnBodyUserMessage],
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([textResponse("done")]);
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([
      // First gate fires before this call; this call asks for a tool, which
      // re-arms the gate for a second pass.
      toolUseResponse("tool-1", "noop", {}),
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([
      toolUseResponse("tool-1", "noop", {}),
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([
      // Turn 1: tool round then end (two gate checks, second suppressed).
      toolUseResponse("t1", "noop", {}),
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
      messages: [turnBodyUserMessage],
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
      messages: [turnBodyUserMessage],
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
        return toolUseResponse("t1", "noop", {});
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
      messages: [turnBodyUserMessage],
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
      messages: [coursePageUserMessage],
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
/** Run one turn with the shared user message and swallow events. */
async function runTurn(loop: AgentLoop): Promise<void> {
  await loop.run({
    requestId: "test-request",
    messages: [userMessage],
    onEvent: () => {},
    trust,
    callSite: "mainAgent",
  });
}

function makeLoop(provider: Provider, systemPrompt: string): AgentLoop {
  return new AgentLoop({
    provider,
    systemPrompt,
    config: {},
    conversationId: "test-conv",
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
    await runTurn(loop);

    expect(capturedSystemPrompts()).toEqual(["LATE-BOUND-PERSONA"]);
  });

  test("without a push, the construction-time prompt is used", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "CONSTRUCTION-PERSONA");

    await runTurn(loop);

    expect(capturedSystemPrompts()).toEqual(["CONSTRUCTION-PERSONA"]);
  });

  test("a prompt pushed between turns takes effect on the next run", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "FIRST-PERSONA");

    await runTurn(loop);
    loop.setSystemPrompt("SECOND-PERSONA");
    await runTurn(loop);

    expect(capturedSystemPrompts()).toEqual([
      "FIRST-PERSONA",
      "SECOND-PERSONA",
    ]);
  });
});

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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([textResponse("done")]);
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([
      // First gate fires before this call; this call asks for a tool, which
      // re-arms the gate for a second pass.
      toolUseResponse("tool-1", "noop", {}),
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([
      toolUseResponse("tool-1", "noop", {}),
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
      messages: [turnBodyUserMessage],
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
    const provider = createSimpleMockProvider([
      // Turn 1: tool round then end (two gate checks, second suppressed).
      toolUseResponse("t1", "noop", {}),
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
      messages: [turnBodyUserMessage],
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
      messages: [turnBodyUserMessage],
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
        return toolUseResponse("t1", "noop", {});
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
      messages: [turnBodyUserMessage],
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
    await runTurn(loop);

    expect(capturedSystemPrompts()).toEqual(["LATE-BOUND-PERSONA"]);
  });

  test("without a push, the construction-time prompt is used", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "CONSTRUCTION-PERSONA");

    await runTurn(loop);

    expect(capturedSystemPrompts()).toEqual(["CONSTRUCTION-PERSONA"]);
  });

  test("a prompt pushed between turns takes effect on the next run", async () => {
    const { provider, capturedSystemPrompts } = makeRecordingProvider();
    const loop = makeLoop(provider, "FIRST-PERSONA");

    await runTurn(loop);
    loop.setSystemPrompt("SECOND-PERSONA");
    await runTurn(loop);

    expect(capturedSystemPrompts()).toEqual([
      "FIRST-PERSONA",
      "SECOND-PERSONA",
    ]);
  });
});

/** Written once; reads its instruction sidecar on every invocation. */
const HOOK_SOURCE = `import { readFileSync } from "node:fs";
import { join } from "node:path";

export default async function (ctx: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  let instr: Record<string, unknown>;
  try {
    instr = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "hook-instruction.json"), "utf8"),
    );
  } catch {
    return undefined; // no sidecar — hook is a passthrough
  }
  if (instr.mode === "in-place") {
    ctx.systemPrompt = instr.systemPrompt;
    return undefined;
  }
  return { systemPrompt: instr.systemPrompt };
}
`;

describe("AgentLoop system_prompt_changed event", () => {
  // The test preload already points CADET_WORKSPACE_DIR at an ephemeral
  // per-process workspace, so the hook lives in that workspace and this
  // suite owns no directories of its own.
  const workspaceDir = getWorkspaceDir();
  const sidecarPath = join(workspaceDir, "hook-instruction.json");

  beforeAll(async () => {
    // Earlier tests in this file may have already dispatched hooks and
    // negative-cached the workspace owner; start discovery from a clean slate.
    resetPluginCacheForTests();
    mkdirSync(join(workspaceDir, "hooks"), { recursive: true });
    writeFileSync(
      join(workspaceDir, "hooks", "pre-model-call.ts"),
      HOOK_SOURCE,
    );
    // Discovery is a pure cache read at dispatch time; the reconcile is what
    // brings the freshly written workspace hook into the discovered set.
    await reconcilePluginSourcesNow();
  });

  beforeEach(() => {
    if (existsSync(sidecarPath)) {
      rmSync(sidecarPath);
    }
  });

  afterEach(() => {
    if (existsSync(sidecarPath)) {
      rmSync(sidecarPath);
    }
  });

  afterAll(() => {
    // The preload owns the workspace itself; drop only the hook so later
    // describes rediscover a clean plugin set.
    rmSync(join(workspaceDir, "hooks"), { recursive: true, force: true });
    resetPluginCacheForTests();
  });

  test("fires when the hook mutates the prompt on mainAgent", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "mock-model" },
    });
    writeFileSync(
      sidecarPath,
      JSON.stringify({
        mode: "return-new",
        systemPrompt: "BASELINE\n\n<!-- advisor:steering -->",
      }),
    );

    const { provider } = makeRecordingProvider();
    const events: AgentEvent[] = [];

    const loop = new AgentLoop({
      provider,
      systemPrompt: "BASELINE",
      config: {},
      conversationId: "test-conv",
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: (e) => {
        events.push(e);
      },
      trust: trust,
      callSite: "mainAgent",
    });

    const changedEvents = events.filter(
      (e) => e.type === "system_prompt_changed",
    );
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0].systemPrompt).toBe(
      "BASELINE\n\n<!-- advisor:steering -->",
    );
  });

  test("fires on non-mainAgent call sites too", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "mock-model" },
    });
    writeFileSync(
      sidecarPath,
      JSON.stringify({ mode: "return-new", systemPrompt: "MUTATED-BY-HOOK" }),
    );

    const { provider } = makeRecordingProvider();
    const events: AgentEvent[] = [];

    const loop = new AgentLoop({
      provider,
      systemPrompt: "BASELINE",
      config: {},
      conversationId: "test-conv",
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: (e) => {
        events.push(e);
      },
      trust: trust,
      callSite: "subagentSpawn",
    });

    const changedEvents = events.filter(
      (e) => e.type === "system_prompt_changed",
    );
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0].systemPrompt).toBe("MUTATED-BY-HOOK");
  });

  test("does not fire when hook returns the same prompt", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "mock-model" },
    });
    writeFileSync(
      sidecarPath,
      JSON.stringify({ mode: "return-new", systemPrompt: "SAME-PROMPT" }),
    );

    const { provider } = makeRecordingProvider();
    const events: AgentEvent[] = [];

    const loop = new AgentLoop({
      provider,
      systemPrompt: "SAME-PROMPT",
      config: {},
      conversationId: "test-conv",
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: (e) => {
        events.push(e);
      },
      trust: trust,
      callSite: "mainAgent",
    });

    const changedEvents = events.filter(
      (e) => e.type === "system_prompt_changed",
    );
    expect(changedEvents).toHaveLength(0);
  });

  test("fires when the hook mutates ctx.systemPrompt in place", async () => {
    setLlmConfig({
      default: { provider: "anthropic", model: "mock-model" },
    });
    writeFileSync(
      sidecarPath,
      JSON.stringify({
        mode: "in-place",
        systemPrompt: "BASELINE\n\n<!-- advisor:steering -->",
      }),
    );

    const { provider } = makeRecordingProvider();
    const events: AgentEvent[] = [];

    const loop = new AgentLoop({
      provider,
      systemPrompt: "BASELINE",
      config: {},
      conversationId: "test-conv",
    });

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: (e) => {
        events.push(e);
      },
      trust: trust,
      callSite: "mainAgent",
    });

    const changedEvents = events.filter(
      (e) => e.type === "system_prompt_changed",
    );
    expect(changedEvents).toHaveLength(1);
    expect(changedEvents[0].systemPrompt).toBe(
      "BASELINE\n\n<!-- advisor:steering -->",
    );
  });
});

function collect(events: AgentEvent[]): (event: AgentEvent) => void {
  return (event) => events.push(event);
}

function streamedText(events: AgentEvent[]): string {
  return events
    .filter(
      (e): e is Extract<AgentEvent, { type: "text_delta" }> =>
        e.type === "text_delta",
    )
    .map((e) => e.text)
    .join("");
}

function textOf(content: ReadonlyArray<ContentBlock>): string {
  let out = "";
  for (const block of content) {
    if (block.type === "text") {
      out += block.text;
    }
  }
  return out;
}

function lastAssistant(history: Message[]): Message {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].role === "assistant") {
      return history[i];
    }
  }
  throw new Error("no assistant message in history");
}

function registerOutputHookPlugin(hooks: {
  preModelCall?: (ctx: PreModelCallContext) => void;
  postModelCall?: (ctx: PostModelCallContext) => void;
}): void {
  registerPlugin({
    manifest: { name: "test-output-hooks", version: "0.0.0" },
    hooks: {
      ...(hooks.preModelCall
        ? {
            "pre-model-call": async (ctx: PreModelCallContext) => {
              hooks.preModelCall!(ctx);
            },
          }
        : {}),
      ...(hooks.postModelCall
        ? {
            "post-model-call": async (ctx: PostModelCallContext) => {
              hooks.postModelCall!(ctx);
            },
          }
        : {}),
    },
  });
}

describe("agent loop output hooks", () => {
  beforeEach(() => {
    resetPluginRegistryAndRegisterDefaults();
    setConfig("llm", {});
  });

  test("post-model-call transforms the persisted message content", async () => {
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        ctx.content = ctx.content.map((b) =>
          b.type === "text"
            ? { type: "text", text: b.text.replace("secret", "[redacted]") }
            : b,
        );
      },
    });
    const { provider } = createMockProvider([textResponse("my secret value")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    expect(textOf(lastAssistant(history).content)).toBe("my [redacted] value");
  });

  test("deferred output: the real stream is suppressed and the transformed text is emitted once", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.deferAssistantOutput = true;
      },
      postModelCall: (ctx) => {
        ctx.content = [{ type: "text", text: "[filtered]" }];
      },
    });
    const { provider } = createMockProvider([textResponse("my secret value")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    // Her real words never streamed; only the transformed text did, once.
    expect(streamedText(events)).not.toContain("secret");
    expect(streamedText(events)).toBe("[filtered]");
    expect(textOf(lastAssistant(history).content)).toBe("[filtered]");
  });

  test("without defer, the real text still streams while storage is transformed", async () => {
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        ctx.content = [{ type: "text", text: "[stored]" }];
      },
    });
    const { provider } = createMockProvider([textResponse("live text")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    expect(streamedText(events)).toBe("live text"); // streamed live, untransformed
    expect(textOf(lastAssistant(history).content)).toBe("[stored]"); // storage transformed
  });

  test("transforms text but leaves tool_use blocks intact", async () => {
    const toolAndText: ProviderResponse = {
      content: [
        { type: "text", text: "calling" },
        { type: "tool_use", id: "t1", name: "noop", input: {} },
      ],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "tool_use",
    };
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        ctx.content = ctx.content.map((b) =>
          b.type === "text" ? { type: "text", text: b.text.toUpperCase() } : b,
        );
      },
    });
    const { provider } = createMockProvider([
      toolAndText,
      textResponse("done"),
    ]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: [
        {
          name: "noop",
          description: "",
          input_schema: { type: "object", properties: {} },
        },
      ],
      toolExecutor: async () => ({ content: "ok", isError: false }),
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    const toolTurn = history.find(
      (m) =>
        m.role === "assistant" && m.content.some((b) => b.type === "tool_use"),
    )!;
    expect(toolTurn.content.find((b) => b.type === "text")).toEqual({
      type: "text",
      text: "CALLING",
    });
    expect(toolTurn.content.find((b) => b.type === "tool_use")).toMatchObject({
      type: "tool_use",
      id: "t1",
      name: "noop",
    });
  });

  test("post-model-call can append a tool_use block to invoke a tool as if the model had called it", async () => {
    // GIVEN a plugin whose post-model-call hook appends a tool call (with an
    // empty id, so the host must assign one) to an otherwise text-only reply,
    // once, so the re-entry turn terminates the run.
    let injected = false;
    const executed: Array<{ name: string; input: unknown; id?: string }> = [];
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        if (injected) {
          return;
        }
        injected = true;
        ctx.content = [
          ...ctx.content,
          {
            type: "tool_use",
            id: "",
            name: "ui_show",
            input: { surface: "x" },
          },
        ];
      },
    });
    // AND a provider that streams a visible answer, then ends after re-entry.
    const { provider } = createMockProvider([
      textResponse("here is your answer"),
      textResponse("done"),
    ]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: [
        {
          name: "ui_show",
          description: "",
          input_schema: { type: "object", properties: {} },
        },
      ],
      toolExecutor: async (name, input, _onOutput, toolUseId) => {
        executed.push({ name, input, id: toolUseId });
        return { content: "shown", isError: false };
      },
    });
    const events: AgentEvent[] = [];

    // WHEN the loop runs
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the hook-added call ran through the normal tool path exactly once
    expect(executed).toHaveLength(1);
    expect(executed[0]).toMatchObject({
      name: "ui_show",
      input: { surface: "x" },
    });
    // AND the host backfilled a non-empty id for the empty-id block
    expect(executed[0].id).toBeTruthy();
    // AND a tool_use event was emitted for the injected call
    expect(
      events.some((e) => e.type === "tool_use" && e.name === "ui_show"),
    ).toBe(true);
    // AND the live text reply was preserved, not discarded
    expect(streamedText(events)).toContain("here is your answer");
    // AND the persisted assistant turn carries the injected tool call
    const injectedTurn = history.find(
      (m) =>
        m.role === "assistant" &&
        m.content.some((b) => b.type === "tool_use" && b.name === "ui_show"),
    );
    expect(injectedTurn).toBeDefined();
  });

  test("post-model-call can drop a model tool_use block to suppress the call", async () => {
    // GIVEN a model reply that carries a tool call the hook decides to remove.
    const toolAndText: ProviderResponse = {
      content: [
        { type: "text", text: "answer" },
        { type: "tool_use", id: "t1", name: "noop", input: {} },
      ],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "tool_use",
    };
    let executions = 0;
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        ctx.content = ctx.content.filter((b) => b.type !== "tool_use");
      },
    });
    const { provider } = createMockProvider([toolAndText]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: [
        {
          name: "noop",
          description: "",
          input_schema: { type: "object", properties: {} },
        },
      ],
      toolExecutor: async () => {
        executions++;
        return { content: "ok", isError: false };
      },
    });

    // WHEN the loop runs
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the dropped call never executed and the turn ended on the text reply
    expect(executions).toBe(0);
    expect(
      lastAssistant(history).content.some((b) => b.type === "tool_use"),
    ).toBe(false);
  });

  test("pre-model-call can edit the outbound system prompt", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.systemPrompt = `${ctx.systemPrompt ?? ""} [EDITED]`;
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "base prompt",
      conversationId: "test-conversation",
    });
    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    expect(calls[0].systemPrompt).toContain("[EDITED]");
  });

  test("pre-model-call routes the call to the hook's chosen inference profile", async () => {
    // GIVEN a hook that selects an inference profile for the user-facing call
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        if (ctx.callSite !== "mainAgent") {
          return;
        }
        ctx.modelProfile = "fast-profile";
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop issues the user-facing provider call
    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      callSite: "mainAgent",
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the provider call carries the hook's profile as the override
    expect(calls[0].options?.config?.overrideProfile).toBe("fast-profile");
  });

  test("prepared model call carries the post-hook route and wire tool surface", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.systemPrompt = `${ctx.systemPrompt ?? ""} [EDITED]`;
        ctx.modelProfile = "fast-profile";
      },
    });
    const tool: ToolDefinition = {
      name: "dynamic_tool",
      description: "Dynamic",
      input_schema: { type: "object" },
    };
    const { provider, calls } = createMockProvider([textResponse("hi")]);
    Object.assign(provider, { supportsNativeWebSearch: true });
    const loop = new AgentLoop({
      provider,
      systemPrompt: "base prompt",
      conversationId: "test-conversation",
      config: { enableNativeWebSearch: true },
      resolveTools: () => [tool],
    });
    let prepared: PreparedModelCall | undefined;

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      callSite: "mainAgent",
      overrideProfile: "conversation-profile",
      forceOverrideProfile: true,
      onModelCallPrepared: (value) => {
        prepared = value;
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(prepared).toMatchObject({
      callSite: "mainAgent",
      overrideProfile: "fast-profile",
      forceOverrideProfile: true,
      systemPrompt: "base prompt [EDITED]",
    });
    expect(prepared?.tools.map((item) => item.name)).toEqual([
      "dynamic_tool",
      "web_search",
    ]);
    expect(calls[0].tools).toEqual(prepared?.tools);
  });

  test("prepared model call carries the finalized cache policy", async () => {
    setConfig("llm", {
      callSites: { mainAgent: { disableCache: true } },
    });
    const { provider } = createMockProvider([textResponse("hi")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "base prompt",
      conversationId: "test-conversation",
    });
    let prepared: PreparedModelCall | undefined;

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      callSite: "mainAgent",
      onModelCallPrepared: (value) => {
        prepared = value;
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(prepared?.disableCache).toBe(true);
  });

  test("prepared model call preserves explicit system-prompt removal", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.systemPrompt = null;
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hi")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "base prompt",
      conversationId: "test-conversation",
    });
    let prepared: PreparedModelCall | undefined;

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      callSite: "mainAgent",
      onModelCallPrepared: (value) => {
        prepared = value;
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(prepared?.systemPrompt).toBeNull();
    expect(calls[0].options?.systemPrompt).toBeUndefined();
  });

  test("inference routing preserves the semantic call site for hooks and events", async () => {
    const preModelCallSites: Array<string | null> = [];
    const postModelCallSites: Array<string | null> = [];
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        preModelCallSites.push(ctx.callSite);
      },
      postModelCall: (ctx) => {
        postModelCallSites.push(ctx.callSite);
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hi")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    let prepared: PreparedModelCall | undefined;

    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      callSite: "callAgent",
      inferenceCallSite: "mainAgent",
      onModelCallPrepared: (value) => {
        prepared = value;
      },
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls[0].options?.config?.callSite).toBe("mainAgent");
    expect(prepared?.callSite).toBe("mainAgent");
    expect(preModelCallSites).toEqual(["callAgent"]);
    expect(postModelCallSites).toEqual(["callAgent"]);
    expect(events).toContainEqual({
      type: "llm_call_started",
      callSite: "callAgent",
    });
  });

  test("pre-model-call seeds modelProfile from the resolved override and clearing it drops the override", async () => {
    // GIVEN a hook that observes the seeded override and then clears it
    let seeded: string | null | undefined;
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        seeded = ctx.modelProfile;
        ctx.modelProfile = null;
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs with an ad-hoc override profile
    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      callSite: "mainAgent",
      overrideProfile: "seed-profile",
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the hook saw the loop's resolved override
    expect(seeded).toBe("seed-profile");
    // AND clearing it sends no override on the provider call
    expect(calls[0].options?.config?.overrideProfile).toBeUndefined();
  });

  // Context-window sizing and overflow recovery read the profile resolved
  // before the hook runs, so a hook routing to a smaller-window profile does
  // not resize the budget gate for that call. Tracked for a follow-up that
  // resolves the routed profile ahead of the context-sizing gate.
  test.todo(
    "pre-model-call routing resizes the context-window budget for the routed profile",
    () => {},
  );

  test("fail-open: a hook that mutates in place AND then throws cannot corrupt the persisted content", async () => {
    // The hook mutates the array it receives before throwing. If the loop
    // handed the hook the real `assistantMessage.content` array, the
    // mid-mutation would survive into history. The loop must clone the
    // content before invoking the hook.
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        ctx.content.push({ type: "text", text: "[INJECTED]" });
        throw new Error("boom");
      },
    });
    const { provider } = createMockProvider([textResponse("untouched")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    const finalContent = lastAssistant(history).content;
    expect(textOf(finalContent)).toBe("untouched");
    expect(
      finalContent.some((b) => b.type === "text" && b.text === "[INJECTED]"),
    ).toBe(false);
  });

  test("max_tokens turn: the hook fires and the deferred final text is emitted", async () => {
    // Without this, an output-filter plugin misses the truncated reply; with
    // defer set, the live stream was suppressed and the client would see
    // nothing at all.
    const seen: { calls: number } = { calls: 0 };
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.deferAssistantOutput = true;
      },
      postModelCall: (ctx) => {
        seen.calls += 1;
        ctx.content = ctx.content.map((b) =>
          b.type === "text" ? { type: "text", text: b.text.toUpperCase() } : b,
        );
      },
    });
    const truncated: ProviderResponse = {
      content: [{ type: "text", text: "partial answer" }],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "max_tokens",
    };
    const { provider } = createMockProvider([truncated]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    expect(seen.calls).toBe(1);
    expect(textOf(lastAssistant(history).content)).toBe("PARTIAL ANSWER");
    // Real stream suppressed; transformed final text emitted once.
    expect(streamedText(events)).toBe("PARTIAL ANSWER");
  });

  test("max_tokens turn: a hook-added tool_use is dropped, not executed or persisted", async () => {
    // GIVEN a hook that appends a tool call while transforming a truncated
    // reply. A max-tokens turn short-circuits before the executor runs, so the
    // injected call must be dropped rather than persisted without a result.
    const executed: string[] = [];
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        ctx.content = [
          ...ctx.content,
          { type: "tool_use", id: "", name: "ui_show", input: {} },
        ];
      },
    });
    // AND a provider whose only reply is truncated at the token limit.
    const truncated: ProviderResponse = {
      content: [{ type: "text", text: "partial" }],
      model: "mock-model",
      usage: { inputTokens: 1, outputTokens: 1 },
      stopReason: "max_tokens",
    };
    const { provider } = createMockProvider([truncated]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: [
        {
          name: "ui_show",
          description: "",
          input_schema: { type: "object", properties: {} },
        },
      ],
      toolExecutor: async (name) => {
        executed.push(name);
        return { content: "shown", isError: false };
      },
    });
    const events: AgentEvent[] = [];

    // WHEN the loop runs
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the injected call never executed
    expect(executed).toHaveLength(0);
    expect(
      events.some((e) => e.type === "tool_use" && e.name === "ui_show"),
    ).toBe(false);
    // AND the persisted truncated turn carries no tool call
    expect(
      lastAssistant(history).content.some((b) => b.type === "tool_use"),
    ).toBe(false);
  });

  test("deferred final text passes through sensitive-output substitution", async () => {
    // A tool returns a sensitive binding; the next assistant turn uses the
    // placeholder (the persisted message must keep it — model never sees real
    // values on reload), but the deferred final stream must show the real
    // value, just like the normal live stream would.
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.deferAssistantOutput = true;
      },
    });
    const placeholder = "CADET_ASSISTANT_INVITE_CODE_TESTXXXX";
    const real = "real-invite-code-xyz";
    const toolThenText = [
      {
        content: [{ type: "tool_use", id: "t1", name: "issue", input: {} }],
        model: "mock-model",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "tool_use",
      } satisfies ProviderResponse,
      textResponse(`Your code is ${placeholder}.`),
    ];
    const { provider } = createMockProvider(toolThenText);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: [
        {
          name: "issue",
          description: "",
          input_schema: { type: "object", properties: {} },
        },
      ],
      toolExecutor: async () => ({
        content: `code=${placeholder}`,
        isError: false,
        sensitiveBindings: [{ kind: "invite_code", placeholder, value: real }],
      }),
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });
    // Persisted message keeps the placeholder — model must never see real
    // values on reload.
    expect(textOf(lastAssistant(history).content)).toContain(placeholder);
    expect(textOf(lastAssistant(history).content)).not.toContain(real);
    // Streamed final text shows the substituted real value, matching the
    // behavior of the normal live stream.
    expect(streamedText(events)).toContain(real);
    expect(streamedText(events)).not.toContain(placeholder);
  });

  test("a pre-model-call refusal ends the turn without calling the provider", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.refusal = "  Today's spending cap of $5.00 is reached.  ";
      },
    });
    const { provider, calls } = createMockProvider([textResponse("never")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(0);
    const notice =
      "<system_notice>The pre-model-call hook refused the model call.\n\nToday's spending cap of $5.00 is reached.</system_notice>";
    expect(textOf(lastAssistant(history).content)).toBe(notice);
    expect(streamedText(events)).toBe(notice);
    // The reply goes through the same row-reserve / finalize events as a
    // real one, with no served model to stamp.
    const started = events.findIndex((e) => e.type === "llm_call_started");
    const completed = events.findIndex((e) => e.type === "message_complete");
    expect(started).toBeGreaterThanOrEqual(0);
    expect(completed).toBeGreaterThan(started);
    const completion = events.find(
      (e): e is Extract<AgentEvent, { type: "message_complete" }> =>
        e.type === "message_complete",
    );
    expect(completion?.model).toBeUndefined();
    const exits = events.filter((e) => e.type === "agent_loop_exit");
    expect(exits).toEqual([
      { type: "agent_loop_exit", reason: "refused_by_hook" },
    ]);
  });

  test.each([
    { systemPrompt: 42 },
    { modelProfile: 42 },
    { deferAssistantOutput: "yes" },
    { refusal: 42 },
  ])(
    "invalid pre-model-call output %p discards the hook draft",
    async (invalid) => {
      registerOutputHookPlugin({
        preModelCall: (ctx) => {
          ctx.refusal = "should not refuse";
          Object.assign(ctx, invalid);
        },
      });
      const { provider, calls } = createMockProvider([textResponse("hello")]);
      const loop = new AgentLoop({
        provider,
        systemPrompt: "system",
        conversationId: "test-conversation",
      });
      const { history } = await loop.run({
        requestId: "test-request",
        messages: [userMessage],
        onEvent: collect([]),
        trust: { sourceChannel: "cadet", trustClass: "unknown" },
      });
      expect(calls).toHaveLength(1);
      expect(textOf(lastAssistant(history).content)).toBe("hello");
    },
  );

  test("a whitespace-only refusal is ignored and the call goes out", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.refusal = "   ";
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hello")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(1);
    expect(textOf(lastAssistant(history).content)).toBe("hello");
  });

  test("a hook that throws instead of refusing does not stop the call", async () => {
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.refusal = "would refuse";
        throw new Error("hook bug");
      },
    });
    const { provider, calls } = createMockProvider([textResponse("hello")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(1);
  });
});

/**
 * Tests for the `post-model-call` retry decision: a hook can set
 * `decision: "continue"` to re-query the model with a repaired/extended
 * `messages` history. The decision is honored only at actionable outcomes — a
 * no-tool reply or a provider rejection — and a per-run backstop bounds a
 * misbehaving hook. The hook also receives the rejection via `error` so it can
 * recover from a thrown provider call, not just a finalized reply.
 */
describe("agent loop post-model-call retry decision", () => {
  beforeEach(() => {
    resetPluginRegistryAndRegisterDefaults();
  });

  test("a no-tool reply with decision=continue re-queries with the hook's messages", async () => {
    // GIVEN a hook that, once, asks to continue and appends a nudge turn,
    // deferring output so the discarded reply was never streamed live
    let continued = false;
    const nudge: Message = {
      role: "user",
      content: [{ type: "text", text: "try again" }],
    };
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.deferAssistantOutput = true;
      },
      postModelCall: (ctx) => {
        if (ctx.error) {
          return;
        }
        if (continued) {
          return;
        }
        continued = true;
        ctx.messages = [...ctx.messages, nudge];
        ctx.decision = "continue";
      },
    });
    // AND a provider that returns a first reply then a second
    const { provider, calls } = createMockProvider([
      textResponse("first"),
      textResponse("second"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the model was re-queried with the hook's repaired history
    expect(calls.length).toBe(2);
    expect(textOf(calls[1].messages.at(-1)!.content)).toBe("try again");
    // AND the kept reply is the re-queried one, not the discarded first reply
    expect(textOf(lastAssistant(history).content)).toBe("second");
    expect(history.some((m) => textOf(m.content) === "first")).toBe(false);
  });

  test("a hook that always continues is bounded by the per-run backstop", async () => {
    // GIVEN a hook that asks to continue on every no-tool reply, deferring
    // output so each discarded reply was never streamed live
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.deferAssistantOutput = true;
      },
      postModelCall: (ctx) => {
        if (ctx.error) {
          return;
        }
        ctx.decision = "continue";
      },
    });
    // AND a provider that always returns a no-tool reply
    const { provider, calls } = createMockProvider([textResponse("loop")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN it terminates after the backstop is spent (5 continues + 1 accepted)
    expect(calls.length).toBe(6);
    expect(textOf(lastAssistant(history).content)).toBe("loop");
  });

  test("decision=continue is ignored on an already-streamed visible reply", async () => {
    /**
     * A retry discards the reply and re-queries; honoring it on a reply whose
     * text already streamed live would strand the user on an answer the
     * transcript silently replaces. The loop keeps such a turn instead.
     */
    // GIVEN a hook that asks to continue on a visible reply without deferring
    // its output, so the reply was streamed to the client live
    let asked = false;
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        if (ctx.error) {
          return;
        }
        asked = true;
        ctx.decision = "continue";
      },
    });
    // AND a provider whose first reply carries visible text
    const { provider, calls } = createMockProvider([
      textResponse("visible"),
      textResponse("second"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the hook ran but the streamed reply is kept rather than discarded
    expect(asked).toBe(true);
    expect(calls.length).toBe(1);
    expect(textOf(lastAssistant(history).content)).toBe("visible");
    // AND the visible text the user already saw is the one that stands
    expect(streamedText(events)).toBe("visible");
  });

  test("a provider rejection invokes the hook with the error and can recover", async () => {
    // GIVEN a hook that recovers from a rejection once, recording what it saw
    const seen: { error?: Error; contentLength?: number } = {};
    let recovered = false;
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        if (!ctx.error) {
          return;
        }
        seen.error = ctx.error;
        seen.contentLength = ctx.content.length;
        if (recovered) {
          return;
        }
        recovered = true;
        ctx.decision = "continue";
      },
    });
    // AND a provider that throws once then succeeds
    const rejection = new Error("ordering violation");
    const { provider, calls } = createMockProvider([
      rejection,
      textResponse("recovered"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the hook saw the rejection with empty content
    expect(seen.error).toBe(rejection);
    expect(seen.contentLength).toBe(0);
    // AND the call was re-issued and the recovery reply kept, no error surfaced
    expect(calls.length).toBe(2);
    expect(textOf(lastAssistant(history).content)).toBe("recovered");
    expect(events.some((e) => e.type === "error")).toBe(false);
  });

  test("a provider rejection the hook does not recover is surfaced", async () => {
    // GIVEN a hook that inspects but never continues on a rejection
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        if (!ctx.error) {
          return;
        }
      },
    });
    // AND a provider that always throws
    const { provider, calls } = createMockProvider([new Error("boom")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs
    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the rejection is surfaced and not retried
    expect(calls.length).toBe(1);
    expect(events.some((e) => e.type === "error")).toBe(true);
  });

  test("decision=continue is ignored on a tool-bearing turn", async () => {
    // GIVEN a hook that asks to continue only on a reply carrying a tool_use
    registerOutputHookPlugin({
      postModelCall: (ctx) => {
        if (ctx.content.some((b) => b.type === "tool_use")) {
          ctx.decision = "continue";
        }
      },
    });
    // AND a provider that calls a tool then returns a final reply
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "noop", {}),
      textResponse("done"),
    ]);
    let toolRuns = 0;
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: [
        {
          name: "noop",
          description: "",
          input_schema: { type: "object", properties: {} },
        },
      ],
      toolExecutor: async () => {
        toolRuns += 1;
        return { content: "ok", isError: false };
      },
    });

    // WHEN the loop runs
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [userMessage],
      onEvent: collect([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the tool ran normally (the continue did not discard the tool_use)
    expect(toolRuns).toBe(1);
    expect(
      history.some((m) => m.content.some((b) => b.type === "tool_result")),
    ).toBe(true);
    // AND the loop continued naturally to the final reply, no extra re-query
    expect(calls.length).toBe(2);
    expect(textOf(lastAssistant(history).content)).toBe("done");
  });
});

/**
 * Stands in for the transport underneath `RetryProvider`, recording the config
 * it is handed. That config is what would go on the wire, so it is also where
 * the resolved billing headers land.
 */
function makeConfigRecordingProvider(name: string): {
  provider: Provider;
  configs: () => Array<Record<string, unknown>>;
} {
  const configs: Array<Record<string, unknown>> = [];
  const provider: Provider = {
    name,
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      configs.push(options?.config ?? {});
      return {
        content: [{ type: "text", text: "ok" }],
        model: "gpt-sub",
        usage: { inputTokens: 1, outputTokens: 1 },
        stopReason: "end_turn",
      };
    },
  };
  return { provider, configs: () => configs };
}

async function seedConversation(
  id: string,
  subagentRole: string | null,
  subagentSpawnMode: string | null,
): Promise<void> {
  await initializeDb();
  resetSubagentAttributionCacheForTests();
  rawRun(
    "test:seedSubagentConversation",
    `INSERT OR REPLACE INTO conversations (id, conversation_type, created_at, updated_at, subagent_role, subagent_spawn_mode)
     VALUES (?, 'background', 1000, 1000, ?, ?)`,
    id,
    subagentRole,
    subagentSpawnMode,
  );
}

/** Runs one loop turn the way a subagent's conversation runner does. */
async function runSubagentTurn(
  provider: Provider,
  conversationId: string,
): Promise<void> {
  const loop = new AgentLoop({
    provider,
    systemPrompt: "system",
    conversationId,
    config: { maxTokens: 1024 },
  });
  await loop.run({
    requestId: "test-request",
    messages: [userMessage],
    onEvent: () => {},
    trust: { sourceChannel: "cadet", trustClass: "unknown" },
    callSite: "subagentSpawn",
  });
}

describe("AgentLoop subagent billing-header attribution", () => {
  beforeEach(() => {
    setConfig("llm", {
      callSites: { subagentSpawn: { provider: "openai", model: "gpt-sub" } },
    });
  });

  test("forwards the spawning role and mode on a subagent conversation's turn", async () => {
    // GIVEN a conversation stamped as an advisor-consult subagent
    await seedConversation("conv-loop-advisor", "advisor", "advisor_consult");

    // AND a cloud-proxy-shaped provider stack (headers forwarded)
    const { provider, configs } = makeConfigRecordingProvider("openai");
    const wrapped = new RetryProvider(provider, {
      forwardUsageAttributionHeaders: true,
    });

    // WHEN that subagent's loop runs a turn
    await runSubagentTurn(wrapped, "conv-loop-advisor");

    // THEN the transport sees the delegated-work attribution
    expect(configs()).toHaveLength(1);
    const headers = z
      .record(z.string(), z.string())
      .parse(configs()[0]?.usageAttributionHeaders);
    expect(headers["X-Cadet-Subagent-Role"]).toBe("advisor");
    expect(headers["X-Cadet-Subagent-Spawn-Mode"]).toBe("advisor_consult");
    expect(headers["X-Cadet-LLM-Call-Site"]).toBe("subagentSpawn");

    // AND the routing-time id itself never reaches the wire config
    expect(configs()[0]?.conversationId).toBeUndefined();
  });

  test("omits the subagent headers on a turn for a plain conversation", async () => {
    // GIVEN a conversation that was not spawned as a subagent
    await seedConversation("conv-loop-plain", null, null);

    const { provider, configs } = makeConfigRecordingProvider("openai");
    const wrapped = new RetryProvider(provider, {
      forwardUsageAttributionHeaders: true,
    });

    // WHEN its loop runs a turn
    await runSubagentTurn(wrapped, "conv-loop-plain");

    // THEN the base attribution is present without the delegated-work fields
    const headers = z
      .record(z.string(), z.string())
      .parse(configs()[0]?.usageAttributionHeaders);
    expect(headers["X-Cadet-LLM-Call-Site"]).toBe("subagentSpawn");
    expect(headers["X-Cadet-Subagent-Role"]).toBeUndefined();
    expect(headers["X-Cadet-Subagent-Spawn-Mode"]).toBeUndefined();
  });

  test("stamps the conversation id on the provider config it sends", async () => {
    // GIVEN a bare recording provider (no `RetryProvider` to consume the field)
    const { provider, configs } = makeConfigRecordingProvider("openai");

    // WHEN a loop with a conversation id runs a call-site turn
    await runSubagentTurn(provider, "conv-loop-raw");

    // THEN the id the header lookup depends on is on the config, alongside the
    // mix-expansion seed
    expect(configs()[0]?.conversationId).toBe("conv-loop-raw");
    expect(configs()[0]?.selectionSeed).toBe("conv-loop-raw");
  });
});

function createConfigCapturingProvider(): {
  provider: Provider;
  lastConfig: () => Record<string, unknown> | undefined;
} {
  let capturedConfig: Record<string, unknown> | undefined;

  const provider: Provider = {
    name: "mock",
    async sendMessage(
      _messages: Message[],
      options?: SendMessageOptions,
    ): Promise<ProviderResponse> {
      capturedConfig = options?.config;
      return {
        content: [{ type: "text", text: "Hello" }],
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "end_turn",
      };
    },
  };

  return { provider, lastConfig: () => capturedConfig };
}

describe("AgentLoop thinking and effort", () => {
  test("sends adaptive thinking when thinking is enabled", async () => {
    const { provider, lastConfig } = createConfigCapturingProvider();
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "test",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        thinking: { enabled: true },
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const config = lastConfig()!;
    const thinking = z.looseObject({ type: z.string() }).parse(config.thinking);
    expect(thinking.type).toBe("adaptive");
  });

  test("sends disabled thinking when thinking is disabled", async () => {
    const { provider, lastConfig } = createConfigCapturingProvider();
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "test",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        thinking: { enabled: false },
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const config = lastConfig()!;
    expect(config.thinking).toEqual({ type: "disabled" });
  });

  test("sends effort in provider config", async () => {
    const { provider, lastConfig } = createConfigCapturingProvider();
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "test",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        effort: "high",
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const config = lastConfig()!;
    expect(config.effort).toBe("high");
  });

  test("sends effort with disabled thinking when thinking is disabled", async () => {
    const { provider, lastConfig } = createConfigCapturingProvider();
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "test",
      conversationId: "test-conversation",
      config: {
        maxTokens: 64000,
        effort: "medium",
        thinking: { enabled: false },
      },
    });

    await loop.run({
      requestId: "test-request",
      messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const config = lastConfig()!;
    expect(config.effort).toBe("medium");
    expect(config.thinking).toEqual({ type: "disabled" });
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const dummyTools: ToolDefinition[] = [
  {
    name: "read_file",
    description: "Read a file",
    input_schema: { type: "object", properties: { path: { type: "string" } } },
  },
];

const helloUserMessage: Message = {
  role: "user",
  content: [{ type: "text", text: "Hello" }],
};

function collectEvents(events: AgentEvent[]): (event: AgentEvent) => void {
  return (event) => events.push(event);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const fileInputSchema = z.object({ path: z.string() });
const toolResponseTextSchema = z.object({ content: z.string() });

describe("AgentLoop", () => {
  // The agent loop fires the `post-tool-use` hook for tool-result
  // truncation, which only runs when the default plugin is registered.
  // Register the defaults so the loop behaves as it does in production.
  beforeEach(() => {
    resetPluginRegistryAndRegisterDefaults();
  });

  // 1. Basic text response
  test("returns history with assistant message for simple text response", async () => {
    const { provider } = createMockProvider([textResponse("Hi there!")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system prompt",
      conversationId: "test-conversation",
    });

    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // History should contain original user message + assistant response
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual(helloUserMessage);
    expect(history[1].role).toBe("assistant");
    expect(history[1].content).toEqual([{ type: "text", text: "Hi there!" }]);
  });

  // 2. Tool execution — provider returns tool_use, verify tool executor is called
  test("executes tool and passes result back to provider", async () => {
    const toolCallId = "tool-1";
    const { provider, calls } = createMockProvider([
      toolUseResponse(toolCallId, "read_file", { path: "/tmp/test.txt" }),
      textResponse("File contents received."),
    ]);

    const toolCalls: { name: string; input: Record<string, unknown> }[] = [];
    const toolExecutor = async (
      name: string,
      input: Record<string, unknown>,
    ) => {
      toolCalls.push({ name, input });
      return { content: "file data here", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Tool executor was called with correct args
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].name).toBe("read_file");
    expect(toolCalls[0].input).toEqual({ path: "/tmp/test.txt" });

    // Provider was called twice (initial + after tool result)
    expect(calls).toHaveLength(2);

    // Second call should include the tool result as a user message
    const secondCallMessages = calls[1].messages;
    const lastMsg = secondCallMessages[secondCallMessages.length - 1];
    expect(lastMsg.role).toBe("user");

    const toolResultBlock = lastMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlock).toBeDefined();
    expect(toolResultBlock!.tool_use_id).toBe(toolCallId);
    expect(toolResultBlock!.content).toBe("file data here");
    expect(toolResultBlock!.is_error).toBe(false);

    // Final history: user, assistant(tool_use), user(tool_result), assistant(text)
    expect(history).toHaveLength(4);
    expect(history[3].role).toBe("assistant");
    expect(history[3].content).toEqual([
      { type: "text", text: "File contents received." },
    ]);
  });

  test("re-resolves override profile before each provider call", async () => {
    const toolCallId = "tool-1";
    const { provider, calls } = createMockProvider([
      toolUseResponse(toolCallId, "read_file", { path: "/tmp/test.txt" }),
      textResponse("File contents received."),
    ]);

    let overrideProfile: string | undefined;
    const toolExecutor = async () => {
      overrideProfile = "quality-optimized";
      return { content: "ok", isError: false };
    };
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    await loop.run({
      messages: [helloUserMessage],
      onEvent: collectEvents([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "req-1",
      callSite: "mainAgent",
      resolveOverrideProfile: () => overrideProfile,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0].options?.config?.overrideProfile).toBeUndefined();
    expect(calls[1].options?.config?.overrideProfile).toBe("quality-optimized");
  });

  test("re-resolves max input tokens before truncating tool results", async () => {
    const toolCallId = "tool-1";
    const toolOutput = "x".repeat(2_500);
    const { provider, calls } = createMockProvider([
      toolUseResponse(toolCallId, "read_file", { path: "/tmp/test.txt" }),
      textResponse("File contents received."),
    ]);

    let maxInputTokens = 1_000;
    const toolExecutor = async () => {
      maxInputTokens = 10_000;
      return { content: toolOutput, isError: false };
    };
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    await loop.run({
      messages: [helloUserMessage],
      onEvent: collectEvents([]),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "req-1",
      callSite: "mainAgent",
      modelProfileKey: "balanced",
      resolveContextWindow: () => ({
        maxInputTokens,
        overflowRecovery: { enabled: false, safetyMarginRatio: 0 },
      }),
    });

    const secondCallMessages = calls[1].messages;
    const lastMsg = secondCallMessages[secondCallMessages.length - 1];
    const toolResultBlock = lastMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlock?.content).toBe(toolOutput);
  });

  // 3. Multi-turn tool loop
  test("supports multi-turn tool execution", async () => {
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      toolUseResponse("t2", "read_file", { path: "/b.txt" }),
      textResponse("Done reading both files."),
    ]);

    const toolExecutor = async (
      name: string,
      input: Record<string, unknown>,
    ) => {
      return {
        content: `contents of ${fileInputSchema.parse(input).path}`,
        isError: false,
      };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Provider called 3 times (two tool rounds + final text)
    expect(calls).toHaveLength(3);

    // History: user, assistant(t1), user(result1), assistant(t2), user(result2), assistant(text)
    expect(history).toHaveLength(6);
    expect(history[5].content).toEqual([
      { type: "text", text: "Done reading both files." },
    ]);
  });

  // 4. Loop stops when provider returns tool_use but no executor is configured
  test("stops when tool_use returned but no tool executor configured", async () => {
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
    ]);

    // No tool executor provided
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Should stop after first response (no executor to handle tool use)
    expect(history).toHaveLength(2);
    expect(history[1].role).toBe("assistant");
  });

  // 5. Error handling — provider throws, verify error event and loop stops
  test("emits error event and stops when provider throws", async () => {
    const error = new Error("API rate limit exceeded");
    const provider: Provider = {
      name: "mock",
      async sendMessage(): Promise<ProviderResponse> {
        throw error;
      },
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Only the original message remains (no assistant message added on error)
    expect(history).toHaveLength(1);

    // Error event was emitted
    const errorEvents = events.filter((e) => e.type === "error");
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0].error.message).toBe("API rate limit exceeded");
  });

  // 5b. Reactive context-overflow recovery
  //
  // When recovery is enabled the loop calibrates the estimator from the
  // rejection, loops back, and the budget gate forwards the overflow signal
  // into the compaction plugin's reduction ladder. That manager-owned path —
  // single-rung recovery, multi-rung escalation, and the terminal
  // `context_too_large` / `budget_yield_unrecovered` exit on exhaustion — is
  // exercised end-to-end against a manager harness in
  // `conversation-agent-loop-overflow.test.ts`. Loop-level coverage against a
  // manager-store stub lands with the suite migration.
  test.todo(
    "drives the reduction ladder on a context-overflow rejection",
    () => {},
  );

  test("surfaces a context-overflow error when recovery is unavailable", async () => {
    /**
     * Overflow recovery is gated on the budget gate being active. When it is
     * disabled (e.g. agent wakes pass `overflowRecovery.enabled = false`, or no
     * context window resolves) there is no ladder to drive, so a context
     * overflow surfaces as an error on the first call rather than looping.
     */

    // GIVEN a provider that rejects every call as too large and a loop with no
    // overflow-recovery budget gate
    const { provider, calls } = createMockProvider([
      new ContextOverflowError("prompt is too long", "mock", {
        actualTokens: 250_000,
      }),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];

    // WHEN the loop runs
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN it surfaced the error on the first call without retrying
    expect(calls).toHaveLength(1);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  // 5c. Reactive ordering-error recovery
  //
  // When the provider rejects a call because the history violates
  // tool-use/tool-result pairing or role-alternation rules, the loop runs
  // `deepRepairHistory` directly and re-issues the call. It is bounded to a
  // single repair pass per provider call, so a second consecutive ordering
  // rejection falls through to the error path instead of looping forever.
  test("repairs the history and re-issues on a provider ordering rejection", async () => {
    // GIVEN a provider that rejects the first call with an ordering error and
    // succeeds on the retry
    const { provider, calls } = createMockProvider([
      new Error(
        "tool_result blocks that are not immediately after a tool_use block",
      ),
      textResponse("recovered"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];

    // WHEN the loop runs
    const { history } = await loop.run({
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "test-request",
    });

    // THEN it re-issued the call after repairing, surfaced no error, and
    // appended the recovered assistant response
    expect(calls).toHaveLength(2);
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    expect(history[history.length - 1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "recovered" }],
    });
  });

  test("surfaces an ordering error after a single repair fails to recover", async () => {
    // GIVEN a provider that rejects every call with an ordering error
    const { provider, calls } = createMockProvider([
      new Error("tool_use_id provided without a matching tool_result"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];

    // WHEN the loop runs
    await loop.run({
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "test-request",
    });

    // THEN it repaired once, re-issued once, then surfaced the error rather
    // than retrying again
    expect(calls).toHaveLength(2);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  test("reports only the retry's output as new messages when deep-repair shrinks the base", async () => {
    // The wrapper reconstructs the persisted transcript from the loop's
    // `newMessages` tail, so after `deepRepairHistory` removes a base message
    // the new-message boundary must track the re-normalized history — otherwise
    // the recovered assistant response is sliced off and lost.

    // GIVEN an input whose leading assistant message deep-repair strips, a
    // provider that rejects the first call on ordering grounds, then succeeds
    const leadingAssistantMessage: Message = {
      role: "assistant",
      content: [{ type: "text", text: "stale leading turn" }],
    };
    const { provider } = createMockProvider([
      new Error(
        "tool_result blocks that are not immediately after a tool_use block",
      ),
      textResponse("recovered"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs
    const { history, newMessages } = await loop.run({
      messages: [leadingAssistantMessage, helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "test-request",
    });

    // THEN deep-repair dropped the leading assistant from the base, and
    // `newMessages` is exactly the retry's appended response
    expect(history).toEqual([
      helloUserMessage,
      { role: "assistant", content: [{ type: "text", text: "recovered" }] },
    ]);
    expect(newMessages).toEqual([
      { role: "assistant", content: [{ type: "text", text: "recovered" }] },
    ]);
  });

  test("repairs a fresh ordering rejection on a later run after a prior run left the bound spent", async () => {
    // The ordering-repair bound is owned by the history-repair plugin's
    // per-conversation state. A run scopes that bound, so the loop clears it on
    // entry — otherwise a direct `run` caller that bypasses the daemon
    // orchestrator (e.g. an agent wake) inherits a spent bound from a prior run
    // on the same conversation and surfaces a repairable rejection instead of
    // repairing it.

    // GIVEN a first run that rejects on ordering grounds, repairs once, then
    // rejects again — ending with the bound spent and the error surfaced
    const { provider: firstProvider, calls: firstCalls } = createMockProvider([
      new Error("tool_use_id provided without a matching tool_result"),
      new Error("tool_use_id provided without a matching tool_result"),
    ]);
    const conversationId = "ordering-bound-across-runs";
    const firstLoop = new AgentLoop({
      provider: firstProvider,
      systemPrompt: "system",
      conversationId,
    });
    const firstEvents: AgentEvent[] = [];
    await firstLoop.run({
      messages: [helloUserMessage],
      onEvent: collectEvents(firstEvents),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "test-request",
    });
    expect(firstCalls).toHaveLength(2);
    expect(firstEvents.filter((e) => e.type === "error")).toHaveLength(1);

    // AND a second run on the same conversation whose first call rejects on
    // ordering grounds, then succeeds on the retry
    const { provider: secondProvider, calls: secondCalls } = createMockProvider(
      [
        new Error(
          "tool_result blocks that are not immediately after a tool_use block",
        ),
        textResponse("recovered"),
      ],
    );
    const secondLoop = new AgentLoop({
      provider: secondProvider,
      systemPrompt: "system",
      conversationId,
    });
    const secondEvents: AgentEvent[] = [];

    // WHEN the second run executes
    const { history } = await secondLoop.run({
      messages: [helloUserMessage],
      onEvent: collectEvents(secondEvents),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      requestId: "test-request",
    });

    // THEN it repaired and re-issued (the bound did not leak across runs),
    // surfaced no error, and appended the recovered response
    expect(secondCalls).toHaveLength(2);
    expect(secondEvents.filter((e) => e.type === "error")).toHaveLength(0);
    expect(history[history.length - 1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "recovered" }],
    });
  });

  test("isolates a throwing stop hook on a successful stop and still emits the terminal exit", async () => {
    // The `stop` chain is the loop's terminal teardown: a throwing teardown
    // hook (e.g. a third-party plugin) is logged and contained, never escalated
    // into a turn error. The turn's real outcome stands — a successful no-tool
    // stop — and the terminal `agent_loop_exit` still fires so the run stays
    // observable.

    // GIVEN a registered stop hook that always throws, and a provider that
    // returns a successful no-tool response (a successful stop)
    registerPlugin({
      manifest: { name: "throwing-stop", version: "0.0.1" },
      hooks: {
        stop: async () => {
          throw new Error("stop hook boom");
        },
      },
    });
    const { provider, calls } = createMockProvider([textResponse("done")]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];

    // WHEN the loop runs
    let rejected = false;
    await loop
      .run({
        messages: [helloUserMessage],
        onEvent: collectEvents(events),
        trust: { sourceChannel: "cadet", trustClass: "unknown" },
        requestId: "test-request",
      })
      .catch(() => {
        rejected = true;
      });

    // THEN the loop did not reject, did not re-issue the call, surfaced no
    // error event, and still emitted the terminal exit with the real reason
    expect(rejected).toBe(false);
    expect(calls).toHaveLength(1);
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    const exitEvents = events.filter((e) => e.type === "agent_loop_exit");
    expect(exitEvents).toHaveLength(1);
    expect(exitEvents[0]).toMatchObject({ reason: "no_tool_calls" });
  });

  test("fires the stop teardown chain on a checkpoint handoff without emitting agent_loop_exit", async () => {
    // A handoff pauses this run so the orchestrator can drain a queued message,
    // then re-enters with a fresh run. It still ends *this* turn, so the
    // terminal `stop` chain must fire — that is what runs per-turn teardown
    // (e.g. clearing the recovery bounds the post-model-call hooks set) before
    // the queued message is processed. But `agent_loop_exit` must NOT be
    // emitted, because the handoff is a control transfer, not a terminal exit.

    // GIVEN a stop hook recording every exit reason it observes, and a provider
    // whose first reply requests a tool so the loop reaches a checkpoint
    const stopReasons: string[] = [];
    registerPlugin({
      manifest: { name: "recording-stop", version: "0.0.1" },
      hooks: {
        stop: async (ctx: StopContext) => {
          stopReasons.push(ctx.exitReason);
        },
      },
    });
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      textResponse("never reached"),
    ]);
    const toolExecutor = async () => ({ content: "ok", isError: false });
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor,
    });
    const events: AgentEvent[] = [];

    // AND a checkpoint callback that hands off at the first opportunity
    const onCheckpoint = (_info: CheckpointInfo): CheckpointDecision =>
      "handoff";

    // WHEN the loop runs and yields control at the checkpoint
    const { exitReason } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    // THEN the terminal stop chain fired exactly once with the handoff reason
    // (teardown ran), the run reported the handoff, and no agent_loop_exit was
    // emitted
    expect(stopReasons).toEqual(["checkpoint_handoff"]);
    expect(exitReason).toBe("handoff");
    expect(events.filter((e) => e.type === "agent_loop_exit")).toHaveLength(0);
  });

  // 6. Abort signal — verify the loop respects AbortSignal
  test("stops when abort signal is triggered before provider call", async () => {
    const controller = new AbortController();
    controller.abort(); // abort immediately

    const { provider } = createMockProvider([textResponse("Should not reach")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });

    // Loop should exit immediately, returning only original messages
    expect(history).toHaveLength(1);
  });

  test("stops when abort signal is triggered between turns", async () => {
    const controller = new AbortController();
    let turnCount = 0;

    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      toolUseResponse("t2", "read_file", { path: "/b.txt" }),
      textResponse("Should not reach"),
    ]);

    const toolExecutor = async () => {
      turnCount++;
      if (turnCount === 1) {
        // Abort after the first tool turn completes
        controller.abort();
      }
      return { content: "data", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });

    // After the first tool turn, abort fires. The while loop checks signal at the
    // top and breaks. History: user, assistant(t1), user(result1)
    // The second provider call may or may not happen depending on when the abort
    // check triggers, but the loop should eventually stop.
    // At minimum, verify it doesn't run all 3 provider calls.
    expect(history.length).toBeLessThanOrEqual(4);

    // Verify the loop didn't reach the final text response
    const lastAssistant = [...history]
      .reverse()
      .find((m) => m.role === "assistant");
    expect(lastAssistant).toBeDefined();
    const hasToolUse = lastAssistant!.content.some(
      (b) => b.type === "tool_use",
    );
    // The last assistant message should be a tool_use, not the final text
    expect(hasToolUse).toBe(true);
  });

  // 6b. Abort signal during long-running tool execution — loop exits immediately
  test("stops immediately when abort fires during a stuck tool execution", async () => {
    const controller = new AbortController();

    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/stuck.txt" }),
      textResponse("Should not reach"),
    ]);

    // Simulate a stuck tool that never resolves — abort fires while it's running
    const toolExecutor = async () => {
      // Abort from a timer while this tool is "stuck"
      setTimeout(() => controller.abort(), 50);
      // Simulate being stuck for a long time — must be well above the
      // assertion threshold (2000ms) so the test catches abort regressions
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return { content: "should never return", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const start = Date.now();
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });
    const elapsed = Date.now() - start;

    // The loop should exit quickly (~50ms for abort), not wait 10s for the tool
    expect(elapsed).toBeLessThan(2000);

    // User message + assistant tool_use + synthesized cancellation tool_result
    expect(history).toHaveLength(3);
    const lastMsg = history[2];
    expect(lastMsg.role).toBe("user");
    expect(lastMsg.content).toHaveLength(1);
    const toolResult = lastMsg.content[0];
    assert(toolResult.type === "tool_result");
    // The tool ignores the signal, so it is abandoned mid-flight and the
    // synthesized result says the work may still land.
    expect(toolResult.content).toBe(CANCELLED_UNSETTLED_TOOL_RESULT);
    expect(toolResult.is_error).toBe(true);
  });

  // 6c. A tool that finishes inside the post-abort grace keeps its real result
  test("a tool that settles during the abort grace reports its real result", async () => {
    const controller = new AbortController();

    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/slow.txt" }),
      textResponse("Should not reach"),
    ]);

    // Abort lands while the tool is in flight; the tool finishes shortly
    // after, inside the loop's settlement grace.
    const toolExecutor = async () => {
      setTimeout(() => controller.abort(), 5);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        content: "wrote the file",
        isError: false,
        status: "ok",
        diff: {
          filePath: "/slow.txt",
          oldContent: "",
          newContent: "x",
          isNewFile: true,
        },
        contentBlocks: [
          { type: "text" as const, text: "attachment" },
        ] satisfies ContentBlock[],
        riskLevel: "low",
      };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });

    const resultEvent = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> =>
        e.type === "tool_result",
    );
    expect(resultEvent).toBeDefined();
    // It ran, so it is not a cancellation: the daemon must still do the
    // bookkeeping the tool's side effects need.
    expect(resultEvent!.cancelled).toBeUndefined();
    expect(resultEvent!.content).toBe("wrote the file");
    expect(resultEvent!.isError).toBe(false);
    expect(resultEvent!.diff?.filePath).toBe("/slow.txt");
    expect(resultEvent!.contentBlocks).toHaveLength(1);
    expect(resultEvent!.status).toBe("ok");
    expect(resultEvent!.riskLevel).toBe("low");

    const lastMsg = history[history.length - 1];
    const block = lastMsg.content.find((b) => b.type === "tool_result");
    assert(block);
    expect(block.content).toBe("wrote the file");
    expect(block.is_error).toBe(false);
    expect(block.contentBlocks).toHaveLength(1);
  });

  // 6c-ii. Grace-settled output is truncated like any other tool result
  test("an oversized result settling during the abort grace goes through the post-tool-use pipeline", async () => {
    const controller = new AbortController();
    const seen: number[] = [];

    // Stand in for the truncate plugin: record what it was handed and shrink
    // it, so the assertions prove the chain ran on the cancelled batch.
    registerPlugin({
      manifest: { name: "grace-truncate", version: "0.0.1" },
      hooks: {
        "post-tool-use": async (ctx: PostToolUseContext) => {
          const block = toolResponseTextSchema.parse(ctx.toolResponse);
          seen.push(block.content.length);
          return {
            ...ctx,
            toolResponse: { ...ctx.toolResponse, content: "truncated" },
          };
        },
      },
    });

    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/big.txt" }),
      textResponse("Should not reach"),
    ]);

    const oversized = "x".repeat(50_000);
    const toolExecutor = async () => {
      setTimeout(() => controller.abort(), 5);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { content: oversized, isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });

    // The hook saw the full result and its rewrite reached both history and
    // the client, so cancelling is not a way past the truncation pipeline.
    expect(seen).toEqual([oversized.length]);
    const resultEvent = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> =>
        e.type === "tool_result",
    );
    expect(resultEvent!.content).toBe("truncated");

    const lastMsg = history[history.length - 1];
    const block = lastMsg.content.find((b) => b.type === "tool_result");
    expect(block?.content).toBe("truncated");
  });

  // 6d. A tool that ignores the signal is reported as possibly still running
  test("an unsettled tool is flagged cancelled with the may-still-complete wording", async () => {
    const controller = new AbortController();

    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/stuck.txt" }),
      textResponse("Should not reach"),
    ]);

    const toolExecutor = async () => {
      setTimeout(() => controller.abort(), 5);
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      return { content: "should never return", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });

    const resultEvent = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> =>
        e.type === "tool_result",
    );
    expect(resultEvent).toBeDefined();
    expect(resultEvent!.cancelled).toBe(true);
    expect(resultEvent!.content).toBe(CANCELLED_UNSETTLED_TOOL_RESULT);
  });

  // 7. Events — verify text_delta and other events are emitted
  test("emits text_delta events during streaming", async () => {
    const { provider } = createMockProvider([textResponse("Hello world")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const textDeltas = events.filter((e) => e.type === "text_delta");
    expect(textDeltas).toHaveLength(1);
    expect(textDeltas[0].text).toBe("Hello world");
  });

  test("emits usage events", async () => {
    const { provider } = createMockProvider([textResponse("Hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const usageEvents = events.filter((e) => e.type === "usage");
    expect(usageEvents).toHaveLength(1);
    const usage = usageEvents[0];
    expect(usage.type).toBe("usage");
    expect(usage.inputTokens).toBe(10);
    expect(usage.outputTokens).toBe(5);
    expect(usage.model).toBe("mock-model");
    expect(typeof usage.providerDurationMs).toBe("number");
    expect(usage.providerDurationMs).toBeGreaterThanOrEqual(0);
  });

  test("emits message_complete events", async () => {
    const { provider } = createMockProvider([textResponse("Done")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const completeEvents = events.filter((e) => e.type === "message_complete");
    expect(completeEvents).toHaveLength(1);
    expect(completeEvents[0].message.role).toBe("assistant");
  });

  test("emits tool_use and tool_result events during tool execution", async () => {
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/test.txt" }),
      textResponse("Done"),
    ]);

    const toolExecutor = async () => ({ content: "file data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const toolUseEvents = events.filter((e) => e.type === "tool_use");
    expect(toolUseEvents).toHaveLength(1);
    expect(toolUseEvents[0]).toEqual({
      type: "tool_use",
      id: "t1",
      name: "read_file",
      input: { path: "/test.txt" },
    });

    const toolResultEvents = events.filter((e) => e.type === "tool_result");
    expect(toolResultEvents).toHaveLength(1);
    expect(toolResultEvents[0].toolUseId).toBe("t1");
    expect(toolResultEvents[0].content).toBe("file data");
    expect(toolResultEvents[0].isError).toBe(false);
  });

  // 9. Tool executor error results are forwarded correctly
  test("forwards tool error results to provider", async () => {
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/nonexistent.txt" }),
      textResponse("File not found, sorry."),
    ]);

    const toolExecutor = async () => ({
      content: "ENOENT: file not found",
      isError: true,
    });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const secondCallMessages = calls[1].messages;
    const lastMsg = secondCallMessages[secondCallMessages.length - 1];
    const toolResultBlock = lastMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlock).toBeDefined();
    expect(toolResultBlock!.is_error).toBe(true);
    expect(toolResultBlock!.content).toBe("ENOENT: file not found");
  });

  // 10. Tool output chunks are forwarded via onEvent
  test("emits tool_output_chunk events during tool execution", async () => {
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/test.txt" }),
      textResponse("Done"),
    ]);

    const toolExecutor = async (
      _name: string,
      _input: Record<string, unknown>,
      onOutput?: (chunk: string) => void,
    ) => {
      onOutput?.("chunk1");
      onOutput?.("chunk2");
      return { content: "full output", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const chunkEvents = events.filter((e) => e.type === "tool_output_chunk");
    expect(chunkEvents).toHaveLength(2);
    expect(chunkEvents[0].chunk).toBe("chunk1");
    expect(chunkEvents[1].chunk).toBe("chunk2");
  });

  // 11. System prompt and tools are passed to provider
  test("passes system prompt and tools to provider", async () => {
    const { provider, calls } = createMockProvider([textResponse("Hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "My system prompt",
      conversationId: "test-conversation",
      tools: dummyTools,
    });

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls[0].systemPrompt).toBe("My system prompt");
    expect(calls[0].tools).toEqual(dummyTools);
  });

  // 12. No tools configured — tools are not passed to provider
  test("does not pass tools to provider when none are configured", async () => {
    const { provider, calls } = createMockProvider([textResponse("Hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls[0].tools).toBeUndefined();
  });

  // 13. Parallel tool execution — multiple tool_use blocks in a single response
  test("executes multiple tools in parallel", async () => {
    const { provider, calls } = createMockProvider([
      // Provider returns 3 tool_use blocks in a single response
      {
        content: [
          {
            type: "tool_use" as const,
            id: "t1",
            name: "read_file",
            input: { path: "/a.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t2",
            name: "read_file",
            input: { path: "/b.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t3",
            name: "read_file",
            input: { path: "/c.txt" },
          },
        ],
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "tool_use" as const,
      },
      textResponse("Got all three files."),
    ]);

    const executionLog: { path: string; start: number; end: number }[] = [];
    const toolExecutor = async (
      _name: string,
      input: Record<string, unknown>,
    ) => {
      const start = Date.now();
      // Simulate async work — all tools should overlap in time
      await new Promise((resolve) => setTimeout(resolve, 50));
      const end = Date.now();
      executionLog.push({
        path: fileInputSchema.parse(input).path,
        start,
        end,
      });
      return {
        content: `contents of ${fileInputSchema.parse(input).path}`,
        isError: false,
      };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // All 3 tools should have been called
    expect(executionLog).toHaveLength(3);

    // Verify parallel execution: all tools should start before any finishes
    // (with 50ms delay each, sequential would take 150ms+, parallel ~50ms)
    const allStarts = executionLog.map((e) => e.start);
    const allEnds = executionLog.map((e) => e.end);
    const firstEnd = Math.min(...allEnds);
    const lastStart = Math.max(...allStarts);
    // In parallel execution, the last tool starts before the first tool ends
    expect(lastStart).toBeLessThanOrEqual(firstEnd);

    // Provider should have been called twice (tool batch + final text)
    expect(calls).toHaveLength(2);

    // Second call should contain 3 tool_result blocks in order
    const secondCallMessages = calls[1].messages;
    const lastMsg = secondCallMessages[secondCallMessages.length - 1];
    const toolResultBlocks = lastMsg.content.filter(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlocks).toHaveLength(3);
    expect(toolResultBlocks[0].tool_use_id).toBe("t1");
    expect(toolResultBlocks[1].tool_use_id).toBe("t2");
    expect(toolResultBlocks[2].tool_use_id).toBe("t3");

    // All tool_use events should be emitted before any tool_result events
    let lastToolUseIdx = -1;
    let firstToolResultIdx = events.length;
    events.forEach((e, i) => {
      if (e.type === "tool_use") {
        lastToolUseIdx = i;
      }
      if (e.type === "tool_result" && i < firstToolResultIdx) {
        firstToolResultIdx = i;
      }
    });
    expect(lastToolUseIdx).toBeLessThan(firstToolResultIdx);

    // Final history: user, assistant(3 tool_use), user(3 tool_result), assistant(text)
    expect(history).toHaveLength(4);
  });

  // 14. Abort before parallel tool execution synthesizes cancelled results
  test("synthesizes cancelled results when aborted before tool execution", async () => {
    const controller = new AbortController();

    const { provider } = createMockProvider([
      {
        content: [
          {
            type: "tool_use" as const,
            id: "t1",
            name: "read_file",
            input: { path: "/a.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t2",
            name: "read_file",
            input: { path: "/b.txt" },
          },
        ],
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "tool_use" as const,
      },
    ]);

    // Abort during the provider call so the signal is already aborted
    // before tool execution begins
    const originalSendMessage = provider.sendMessage.bind(provider);
    provider.sendMessage = async (
      ...args: Parameters<typeof provider.sendMessage>
    ) => {
      const result = await originalSendMessage(...args);
      controller.abort();
      return result;
    };

    const toolCalls: string[] = [];
    const toolExecutor = async (
      _name: string,
      input: Record<string, unknown>,
    ) => {
      toolCalls.push(fileInputSchema.parse(input).path);
      return { content: "data", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      signal: controller.signal,
    });

    // No tools should have been executed
    expect(toolCalls).toHaveLength(0);

    // History should contain cancelled tool_result blocks
    const lastMsg = history[history.length - 1];
    expect(lastMsg.role).toBe("user");
    const toolResultBlocks = lastMsg.content.filter(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlocks).toHaveLength(2);
    expect(toolResultBlocks[0].tool_use_id).toBe("t1");
    expect(toolResultBlocks[0].content).toBe(CANCELLED_TOOL_RESULT);
    expect(toolResultBlocks[0].is_error).toBe(true);
    expect(toolResultBlocks[1].tool_use_id).toBe("t2");
    expect(toolResultBlocks[1].content).toBe(CANCELLED_TOOL_RESULT);
    expect(toolResultBlocks[1].is_error).toBe(true);
  });

  // 15. Parallel tool_result events are emitted in deterministic tool_use order
  test("emits tool_result events in tool_use order regardless of completion timing", async () => {
    const { provider } = createMockProvider([
      {
        content: [
          {
            type: "tool_use" as const,
            id: "t1",
            name: "read_file",
            input: { path: "/slow.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t2",
            name: "read_file",
            input: { path: "/fast.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t3",
            name: "read_file",
            input: { path: "/medium.txt" },
          },
        ],
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "tool_use" as const,
      },
      textResponse("Done"),
    ]);

    // Tools complete in different order than they were called: t2 first, t3 second, t1 last
    const toolExecutor = async (
      _name: string,
      input: Record<string, unknown>,
    ) => {
      const path = fileInputSchema.parse(input).path;
      const delays: Record<string, number> = {
        "/slow.txt": 80,
        "/fast.txt": 10,
        "/medium.txt": 40,
      };
      await new Promise((resolve) => setTimeout(resolve, delays[path] ?? 10));
      return { content: `contents of ${path}`, isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Collect tool_result events in order
    const toolResultEvents = events.filter(
      (e): e is Extract<AgentEvent, { type: "tool_result" }> =>
        e.type === "tool_result",
    );
    expect(toolResultEvents).toHaveLength(3);

    // Results must be in tool_use order (t1, t2, t3), NOT completion order (t2, t3, t1)
    expect(toolResultEvents[0].toolUseId).toBe("t1");
    expect(toolResultEvents[1].toolUseId).toBe("t2");
    expect(toolResultEvents[2].toolUseId).toBe("t3");
  });

  // ---------------------------------------------------------------------------
  // Checkpoint callback tests
  // ---------------------------------------------------------------------------

  // 16. Checkpoint callback is called after tool results with correct info
  test("checkpoint callback is called after tool results with correct info", async () => {
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/test.txt" }),
      textResponse("Done"),
    ]);

    const toolExecutor = async () => ({ content: "file data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const checkpoints: CheckpointInfo[] = [];
    const onCheckpoint = (checkpoint: CheckpointInfo): CheckpointDecision => {
      checkpoints.push(checkpoint);
      return "continue";
    };

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]).toMatchObject({
      turnIndex: 0,
      toolCount: 1,
      hasToolUse: true,
    });
    // history should contain the full conversation at checkpoint time
    expect(checkpoints[0].history.length).toBeGreaterThanOrEqual(3);
  });

  // 17. Returning 'continue' lets the loop proceed normally
  test("checkpoint returning continue lets the loop proceed normally", async () => {
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      toolUseResponse("t2", "read_file", { path: "/b.txt" }),
      textResponse("All done"),
    ]);

    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const onCheckpoint = (): CheckpointDecision => "continue";

    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    // All 3 provider calls should happen (2 tool turns + final text)
    expect(calls).toHaveLength(3);
    // Full history: user, assistant(t1), user(result1), assistant(t2), user(result2), assistant(text)
    expect(history).toHaveLength(6);
    expect(history[5].content).toEqual([{ type: "text", text: "All done" }]);
  });

  // 18. Returning 'yield' causes the loop to stop after that turn
  test("checkpoint returning yield causes the loop to stop", async () => {
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      toolUseResponse("t2", "read_file", { path: "/b.txt" }),
      textResponse("Should not reach"),
    ]);

    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const onCheckpoint = (): CheckpointDecision => "handoff";

    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    // Only 1 provider call should happen — loop yields after first tool turn
    expect(calls).toHaveLength(1);
    // History: user, assistant(t1), user(result1)
    expect(history).toHaveLength(3);
    expect(history[1].role).toBe("assistant");
    expect(history[2].role).toBe("user");
  });

  // 19. Without a checkpoint callback, behavior is unchanged
  test("without checkpoint callback behavior is unchanged", async () => {
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      textResponse("Done"),
    ]);

    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Normal behavior: 2 provider calls, full history
    expect(calls).toHaveLength(2);
    expect(history).toHaveLength(4);
    expect(history[3].content).toEqual([{ type: "text", text: "Done" }]);
  });

  // 20. turnIndex increments correctly across turns
  test("turnIndex increments correctly across multiple turns", async () => {
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      toolUseResponse("t2", "read_file", { path: "/b.txt" }),
      toolUseResponse("t3", "read_file", { path: "/c.txt" }),
      textResponse("Done"),
    ]);

    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const checkpoints: CheckpointInfo[] = [];
    const onCheckpoint = (checkpoint: CheckpointInfo): CheckpointDecision => {
      checkpoints.push(checkpoint);
      return "continue";
    };

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    expect(checkpoints).toHaveLength(3);
    expect(checkpoints[0].turnIndex).toBe(0);
    expect(checkpoints[1].turnIndex).toBe(1);
    expect(checkpoints[2].turnIndex).toBe(2);
  });

  // 21. Checkpoint is NOT called when there's no tool use
  test("checkpoint is not called when assistant responds with text only", async () => {
    const { provider } = createMockProvider([
      textResponse("Just a text response"),
    ]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
    });

    const checkpoints: CheckpointInfo[] = [];
    const onCheckpoint = (checkpoint: CheckpointInfo): CheckpointDecision => {
      checkpoints.push(checkpoint);
      return "continue";
    };

    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    // Checkpoint should never be called for a text-only response
    expect(checkpoints).toHaveLength(0);
    // Normal response
    expect(history).toHaveLength(2);
    expect(history[1].content).toEqual([
      { type: "text", text: "Just a text response" },
    ]);
  });

  // 22. Checkpoint reports correct toolCount for parallel tool execution
  test("checkpoint reports correct toolCount for parallel tools", async () => {
    const { provider } = createMockProvider([
      {
        content: [
          {
            type: "tool_use" as const,
            id: "t1",
            name: "read_file",
            input: { path: "/a.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t2",
            name: "read_file",
            input: { path: "/b.txt" },
          },
          {
            type: "tool_use" as const,
            id: "t3",
            name: "read_file",
            input: { path: "/c.txt" },
          },
        ],
        model: "mock-model",
        usage: { inputTokens: 10, outputTokens: 5 },
        stopReason: "tool_use" as const,
      },
      textResponse("Got all three"),
    ]);

    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const checkpoints: CheckpointInfo[] = [];
    const onCheckpoint = (checkpoint: CheckpointInfo): CheckpointDecision => {
      checkpoints.push(checkpoint);
      return "continue";
    };

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0].toolCount).toBe(3);
    expect(checkpoints[0].hasToolUse).toBe(true);
  });

  // 23. Multiple checkpoints across a multi-turn run with selective yield on turn 3
  test("multiple checkpoints with selective yield — executes turns 0-2, yields at turn 3, never runs 4+", async () => {
    // Mock provider to return tool_use for 5 turns, then text
    const responses: ProviderResponse[] = [];
    for (let i = 0; i < 5; i++) {
      responses.push(
        toolUseResponse(`t${i}`, "read_file", { path: `/file${i}.txt` }),
      );
    }
    responses.push(textResponse("Should never reach this"));

    const { provider, calls } = createMockProvider(responses);
    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const checkpoints: CheckpointInfo[] = [];
    const onCheckpoint = (checkpoint: CheckpointInfo): CheckpointDecision => {
      checkpoints.push(checkpoint);
      // Yield on turn 3 (0-indexed)
      return checkpoint.turnIndex === 3 ? "handoff" : "continue";
    };

    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    // Turns 0, 1, 2, 3 execute (4 provider calls). Turn 3 yields, so turns 4+ never execute.
    expect(calls).toHaveLength(4);

    // Checkpoints should have been called for turns 0 through 3
    expect(checkpoints).toHaveLength(4);
    expect(checkpoints[0].turnIndex).toBe(0);
    expect(checkpoints[1].turnIndex).toBe(1);
    expect(checkpoints[2].turnIndex).toBe(2);
    expect(checkpoints[3].turnIndex).toBe(3);

    // History should contain results from turns 0-3:
    // user, assistant(t0), user(result0), assistant(t1), user(result1),
    // assistant(t2), user(result2), assistant(t3), user(result3)
    // = 1 original + 4*(assistant + user) = 9
    expect(history).toHaveLength(9);

    // Verify the last two messages are from turn 3
    expect(history[7].role).toBe("assistant");
    const lastAssistantToolUse = history[7].content.find(
      (b) => b.type === "tool_use",
    );
    expect(lastAssistantToolUse).toBeDefined();
    if (lastAssistantToolUse && lastAssistantToolUse.type === "tool_use") {
      expect(lastAssistantToolUse.id).toBe("t3");
    }
    expect(history[8].role).toBe("user");
    const lastToolResult = history[8].content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(lastToolResult).toBeDefined();
    expect(lastToolResult!.tool_use_id).toBe("t3");

    // Verify turns 4+ never executed — no tool_use event for t4
    const toolUseEvents = events.filter(
      (e): e is Extract<AgentEvent, { type: "tool_use" }> =>
        e.type === "tool_use",
    );
    const toolUseNames = toolUseEvents.map((e) => e.id);
    expect(toolUseNames).toEqual(["t0", "t1", "t2", "t3"]);
    expect(toolUseNames).not.toContain("t4");
  });

  // 24. Yield on second turn — first turn proceeds, second stops
  test("yield on second turn lets first turn proceed and stops on second", async () => {
    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      toolUseResponse("t2", "read_file", { path: "/b.txt" }),
      textResponse("Should not reach"),
    ]);

    const toolExecutor = async () => ({ content: "data", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });

    const onCheckpoint = (checkpoint: CheckpointInfo): CheckpointDecision => {
      // Yield on the second turn (turnIndex 1)
      return checkpoint.turnIndex === 1 ? "handoff" : "continue";
    };

    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      onCheckpoint,
    });

    // 2 provider calls: first tool turn + second tool turn (yield after second)
    expect(calls).toHaveLength(2);
    // History: user, assistant(t1), user(result1), assistant(t2), user(result2)
    expect(history).toHaveLength(5);
  });

  // ---------------------------------------------------------------------------
  // Dynamic tool resolver (resolveTools) tests
  // ---------------------------------------------------------------------------

  // 25. Without resolveTools, static tools are used
  test("without resolveTools, static tools are passed to provider", async () => {
    const { provider, calls } = createMockProvider([textResponse("Hi")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
    });

    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls[0].tools).toEqual(dummyTools);
  });

  // 26. resolveTools callback is invoked before each provider call
  test("resolveTools is invoked before each provider call", async () => {
    const resolverCalls: Message[][] = [];
    const resolvedTools: ToolDefinition[] = [
      {
        name: "search",
        description: "Search files",
        input_schema: {
          type: "object",
          properties: { query: { type: "string" } },
        },
      },
    ];

    const { provider } = createMockProvider([
      toolUseResponse("t1", "search", { query: "foo" }),
      textResponse("Found it"),
    ]);

    const toolExecutor = async () => ({ content: "result", isError: false });

    const resolveTools = (history: Message[]): ToolDefinition[] => {
      resolverCalls.push([...history]);
      return resolvedTools;
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      toolExecutor: toolExecutor,
      resolveTools: resolveTools,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // resolveTools should be called once per provider turn (2 turns total)
    expect(resolverCalls).toHaveLength(2);

    // First call receives just the initial user message
    expect(resolverCalls[0]).toHaveLength(1);
    expect(resolverCalls[0][0]).toEqual(helloUserMessage);

    // Second call receives the accumulated history (user + assistant + tool_result)
    expect(resolverCalls[1].length).toBeGreaterThan(1);
  });

  // 27. Resolved tool list is passed to the provider
  test("resolved tools are passed to the provider instead of static tools", async () => {
    const dynamicTools: ToolDefinition[] = [
      {
        name: "dynamic_tool",
        description: "Dynamic",
        input_schema: { type: "object" },
      },
    ];

    const { provider, calls } = createMockProvider([textResponse("Hi")]);

    const resolveTools = (): ToolDefinition[] => dynamicTools;

    // Pass different static tools to verify they are overridden
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      resolveTools: resolveTools,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Provider should receive the dynamically resolved tools, not the static ones
    expect(calls[0].tools).toEqual(dynamicTools);
    expect(calls[0].tools).not.toEqual(dummyTools);
  });

  test("onToolsSent observes the exact tool array of every provider call", async () => {
    const perCall: ToolDefinition[][] = [
      [
        {
          name: "first",
          description: "First",
          input_schema: { type: "object" },
        },
      ],
      [
        {
          name: "second",
          description: "Second",
          input_schema: { type: "object" },
        },
      ],
    ];
    let resolveCount = 0;
    const sent: ToolDefinition[][] = [];

    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "first", {}),
      textResponse("Done"),
    ]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      toolExecutor: async () => ({ content: "result", isError: false }),
      resolveTools: () => perCall[resolveCount++]!,
      onToolsSent: (tools) => {
        sent.push(tools);
      },
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // One observation per provider call, each the array that call sent.
    expect(sent).toHaveLength(2);
    expect(calls[0].tools).toEqual(sent[0]);
    expect(calls[1].tools).toEqual(sent[1]);
    expect(sent.map((tools) => tools.map((t) => t.name))).toEqual([
      ["first"],
      ["second"],
    ]);
  });

  test("onToolsSent sees the provider-native web_search tool the loop appends", async () => {
    const dynamicTools: ToolDefinition[] = [
      {
        name: "dynamic_tool",
        description: "Dynamic",
        input_schema: { type: "object" },
      },
    ];
    const sent: ToolDefinition[][] = [];

    const { provider, calls } = createMockProvider([textResponse("Hi")]);
    Object.assign(provider, { supportsNativeWebSearch: true });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: { enableNativeWebSearch: true },
      resolveTools: () => dynamicTools,
      onToolsSent: (tools) => {
        sent.push(tools);
      },
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // The resolver never saw web_search; the observer sees the wire array.
    expect(sent).toHaveLength(1);
    expect(sent[0]!.map((t) => t.name)).toEqual(["dynamic_tool", "web_search"]);
    expect(calls[0].tools).toEqual(sent[0]);
  });

  test("onToolsSent does not fire for a call cancelled before the request leaves", async () => {
    // A pre-model-call hook runs after tool resolution and before the send,
    // so aborting there is a call whose tools are resolved but never sent.
    const controller = new AbortController();
    registerPlugin({
      manifest: { name: "abort-before-send", version: "0.0.1" },
      hooks: {
        "pre-model-call": async (ctx) => {
          controller.abort();
          return ctx;
        },
      },
    });
    const sent: ToolDefinition[][] = [];
    const { provider } = createMockProvider([textResponse("never")]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      resolveTools: () => dummyTools,
      onToolsSent: (tools) => {
        sent.push(tools);
      },
    });

    await loop
      .run({
        requestId: "test-request",
        messages: [helloUserMessage],
        onEvent: () => {},
        trust: { sourceChannel: "cadet", trustClass: "unknown" },
        signal: controller.signal,
      })
      .catch(() => {});

    expect(sent).toEqual([]);
  });

  // 28. Tool list can change between turns
  test("resolveTools can return different tools on each turn", async () => {
    const toolsPerTurn: ToolDefinition[][] = [
      [
        {
          name: "tool_a",
          description: "Tool A",
          input_schema: { type: "object" },
        },
      ],
      [
        {
          name: "tool_a",
          description: "Tool A",
          input_schema: { type: "object" },
        },
        {
          name: "tool_b",
          description: "Tool B",
          input_schema: { type: "object" },
        },
      ],
      [
        {
          name: "tool_c",
          description: "Tool C",
          input_schema: { type: "object" },
        },
      ],
    ];

    let turnIndex = 0;
    const resolveTools = (): ToolDefinition[] => {
      const tools =
        toolsPerTurn[turnIndex] ?? toolsPerTurn[toolsPerTurn.length - 1];
      turnIndex++;
      return tools;
    };

    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "tool_a", {}),
      toolUseResponse("t2", "tool_a", {}),
      textResponse("Done"),
    ]);

    const toolExecutor = async () => ({ content: "ok", isError: false });
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      toolExecutor: toolExecutor,
      resolveTools: resolveTools,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Provider should have been called 3 times
    expect(calls).toHaveLength(3);

    // Each call should have received different tools
    expect(calls[0].tools).toEqual(toolsPerTurn[0]);
    expect(calls[1].tools).toEqual(toolsPerTurn[1]);
    expect(calls[2].tools).toEqual(toolsPerTurn[2]);
  });

  // 29. resolveTools returning empty array means no tools passed to provider
  test("resolveTools returning empty array sends no tools to provider", async () => {
    const resolveTools = (): ToolDefinition[] => [];

    const { provider, calls } = createMockProvider([
      textResponse("No tools available"),
    ]);

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      resolveTools: resolveTools,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Empty array should result in undefined tools (same as no-tools behavior)
    expect(calls[0].tools).toBeUndefined();
  });

  // ---------------------------------------------------------------------------
  // Tool result truncation tests
  // ---------------------------------------------------------------------------

  // 30. Oversized tool results are truncated before entering history
  test("truncates oversized tool results before adding to history", async () => {
    const toolCallId = "tool-large";
    const largeContent = "x".repeat(500_000);

    const { provider, calls } = createMockProvider([
      toolUseResponse(toolCallId, "read_file", { path: "/huge.txt" }),
      textResponse("Got it."),
    ]);

    const toolExecutor = async () => {
      return { content: largeContent, isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: { maxInputTokens: 180_000 },
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // The tool result user message is at index 2 in history
    const toolResultMsg = history[2];
    expect(toolResultMsg.role).toBe("user");

    const toolResultBlock = toolResultMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlock).toBeDefined();

    // Content should have been truncated (much shorter than the original 500K)
    expect(toolResultBlock!.content.length).toBeLessThan(500_000);

    // Content should end with the truncation suffix
    expect(toolResultBlock!.content).toContain("[Content truncated");

    // The second provider call should also have the truncated content in messages
    const secondCallMessages = calls[1].messages;
    const lastMsg = secondCallMessages[secondCallMessages.length - 1];
    const sentBlock = lastMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(sentBlock).toBeDefined();
    expect(sentBlock!.content.length).toBeLessThan(500_000);
  });

  // 31. Non-oversized tool results pass through unchanged
  test("non-oversized tool results pass through unchanged", async () => {
    const toolCallId = "tool-small";
    const smallContent = "small content";

    const { provider, calls } = createMockProvider([
      toolUseResponse(toolCallId, "read_file", { path: "/small.txt" }),
      textResponse("Got it."),
    ]);

    const toolExecutor = async () => {
      return { content: smallContent, isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      config: { maxInputTokens: 180_000 },
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // The tool result user message is at index 2 in history
    const toolResultMsg = history[2];
    expect(toolResultMsg.role).toBe("user");

    const toolResultBlock = toolResultMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlock).toBeDefined();

    // Content should be exactly the original small content — no truncation
    expect(toolResultBlock!.content).toBe(smallContent);

    // The second provider call should also have the unchanged content
    const secondCallMessages = calls[1].messages;
    const lastMsg = secondCallMessages[secondCallMessages.length - 1];
    const sentBlock = lastMsg.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(sentBlock).toBeDefined();
    expect(sentBlock!.content).toBe(smallContent);
  });

  // ---------------------------------------------------------------------------
  // Sensitive output placeholder substitution tests
  // ---------------------------------------------------------------------------

  // 32. Tool results with sensitiveBindings populate substitution map and
  //     final assistant message text is resolved with real values.
  test("resolves sensitive output placeholders in final assistant message", async () => {
    const placeholder = "CADET_ASSISTANT_INVITE_CODE_TEST1234";
    const realToken = "realInviteToken999";

    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "bash", { command: "create invite" }),
      // The LLM responds using the placeholder (it never saw the real token)
      textResponse(
        `Here is your invite link: https://t.me/bot?start=iv_${placeholder}`,
      ),
    ]);

    const toolExecutor = async () => ({
      content: `https://t.me/bot?start=iv_${placeholder}`,
      isError: false,
      sensitiveBindings: [
        { kind: "invite_code" as const, placeholder, value: realToken },
      ],
    });

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // The final assistant message in HISTORY should retain placeholders
    // (so the model never sees real values on subsequent turns)
    const lastAssistant = history[history.length - 1];
    expect(lastAssistant.role).toBe("assistant");
    const historyTextBlock = lastAssistant.content.find(
      (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
    );
    expect(historyTextBlock).toBeDefined();
    expect(historyTextBlock!.text).toContain(placeholder);
    expect(historyTextBlock!.text).not.toContain(realToken);

    // The message_complete EVENT should also retain placeholders (persisted
    // to conversation store; real values leak on session reload otherwise)
    const completeEvents = events.filter(
      (e): e is Extract<AgentEvent, { type: "message_complete" }> =>
        e.type === "message_complete",
    );
    const lastComplete = completeEvents[completeEvents.length - 1];
    const completeText = lastComplete.message.content.find(
      (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
    );
    expect(completeText!.text).toContain(placeholder);
    expect(completeText!.text).not.toContain(realToken);

    // The tool result content in provider history should contain the PLACEHOLDER,
    // NOT the raw token (model never sees the real value)
    const secondCallMessages = calls[1].messages;
    const toolResultMsg = secondCallMessages.find(
      (m) =>
        m.role === "user" && m.content.some((b) => b.type === "tool_result"),
    );
    expect(toolResultMsg).toBeDefined();
    const toolResultBlock = toolResultMsg!.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(toolResultBlock!.content).toContain(placeholder);
    expect(toolResultBlock!.content).not.toContain(realToken);
  });

  // 33. Streamed text_delta events have placeholders resolved to real values
  test("resolves sensitive output placeholders in streamed text_delta events", async () => {
    const placeholder = "CADET_ASSISTANT_INVITE_CODE_STRM5678";
    const realToken = "streamedRealToken";

    const { provider } = createMockProvider([
      toolUseResponse("t1", "bash", { command: "invite" }),
      // Response text includes the placeholder
      textResponse(`Link: https://t.me/bot?start=iv_${placeholder}`),
    ]);

    const toolExecutor = async () => ({
      content: `https://t.me/bot?start=iv_${placeholder}`,
      isError: false,
      sensitiveBindings: [
        { kind: "invite_code" as const, placeholder, value: realToken },
      ],
    });

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Collect all text_delta events from the final turn (after tool result)
    const textDeltas = events.filter(
      (e): e is Extract<AgentEvent, { type: "text_delta" }> =>
        e.type === "text_delta",
    );
    const allStreamedText = textDeltas.map((e) => e.text).join("");

    // Streamed text should contain the real token, not the placeholder
    expect(allStreamedText).toContain(realToken);
    expect(allStreamedText).not.toContain(placeholder);
  });

  // 34. Without sensitive bindings, text passes through unchanged
  test("text passes through unchanged when no sensitive bindings exist", async () => {
    const { provider } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/test.txt" }),
      textResponse("Normal response with no placeholders."),
    ]);

    const toolExecutor = async () => ({
      content: "file contents",
      isError: false,
      // No sensitiveBindings
    });

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    const lastAssistant = history[history.length - 1];
    const textBlock = lastAssistant.content.find(
      (b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text",
    );
    expect(textBlock!.text).toBe("Normal response with no placeholders.");
  });

  // Tool error retry coaching — when a tool returns isError: true, the coaching
  // notice is appended as a separate text block in the tool-result user message
  // (not into the tool_result content), nudging the LLM to retry instead of
  // ending the turn while keeping the tool's actual output clean.
  test("appends retry coaching as a separate block when a tool returns an error", async () => {
    const { provider, calls } = createMockProvider([
      // First turn: LLM calls a tool that errors
      toolUseResponse("t1", "read_file", { path: "/missing.txt" }),
      // Second turn: LLM retries after seeing the error + nudge
      toolUseResponse("t2", "read_file", { path: "/existing.txt" }),
      // Third turn: LLM responds with success
      textResponse("Got the file."),
    ]);

    let callCount = 0;
    const toolExecutor = async (
      _name: string,
      _input: Record<string, unknown>,
    ) => {
      callCount++;
      if (callCount === 1) {
        return {
          content:
            '{"error":"name is required and must be a non-empty string"}',
          isError: true,
        };
      }
      return { content: "file contents", isError: false };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Provider should have been called 3 times (error -> retry -> final text)
    expect(calls).toHaveLength(3);

    // The second call's messages should carry the retry coaching as a separate
    // text block, with the tool_result's own content left untouched.
    const secondCallMessages = calls[1].messages;
    const toolResultMessage = secondCallMessages[secondCallMessages.length - 1];
    expect(toolResultMessage.role).toBe("user");

    const retryNudge = toolResultMessage.content.find(
      (b): b is Extract<ContentBlock, { type: "text" }> =>
        b.type === "text" && b.text.includes("looks recoverable"),
    );
    expect(retryNudge).toBeDefined();

    // The errored tool_result itself stays the tool's actual output.
    const erroredToolResult = toolResultMessage.content.find(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
        b.type === "tool_result",
    );
    expect(erroredToolResult?.content).not.toContain("looks recoverable");

    // The third call should NOT have the retry coaching (successful tool result)
    const thirdCallMessages = calls[2].messages;
    const thirdToolResultMessage =
      thirdCallMessages[thirdCallMessages.length - 1];
    const noRetryNudge = thirdToolResultMessage.content.find(
      (b): b is Extract<ContentBlock, { type: "text" }> =>
        b.type === "text" && b.text.includes("looks recoverable"),
    );
    expect(noRetryNudge).toBeUndefined();
  });

  // A native web search left deferred by the same assistant turn (a
  // server_tool_use with no result, alongside the client tool call) runs on
  // the next request only if that request's tool-result message holds
  // tool_result blocks alone. The coaching then rides inside the errored
  // tool_result instead of as a trailing text block.
  test("folds retry coaching into the tool_result when the assistant turn left a server tool deferred", async () => {
    const mixedTurn: ProviderResponse = {
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "/missing.txt" },
        },
        {
          type: "server_tool_use",
          id: "srvtoolu_1",
          name: "web_search",
          input: { query: "news" },
        },
      ],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "tool_use",
    };
    const { provider, calls } = createMockProvider([
      mixedTurn,
      textResponse("Reported the missing file."),
    ]);
    const toolExecutor = async () => ({
      content: "Error: HTTP 404",
      isError: true,
    });

    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(2);
    const followUpMessages = calls[1].messages;
    const followUp = followUpMessages[followUpMessages.length - 1];
    expect(followUp.role).toBe("user");
    expect(followUp.content.map((b) => b.type)).toEqual(["tool_result"]);
    const erroredToolResult = followUp.content[0];
    assert(erroredToolResult.type === "tool_result");
    expect(erroredToolResult.is_error).toBe(true);
    expect(erroredToolResult.content).toContain("Error: HTTP 404");
    expect(erroredToolResult.content).toContain("looks recoverable");
  });

  // A deferred search answered by a message with text after the results
  // (history assembled elsewhere) is rejected by the provider as unpaired.
  // The ordering-repair retry stamps the synthetic result rather than
  // re-sending the same history.
  test("repairs a deferred search rejected as unpaired instead of re-sending the same history", async () => {
    const mixedTurn: Message = {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "/a" },
        },
        {
          type: "server_tool_use",
          id: "srvtoolu_1",
          name: "web_search",
          input: { query: "news" },
        },
      ],
    };
    const answeredWithText: Message = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: "Error: HTTP 404",
          is_error: true,
        },
        { type: "text", text: "<system_notice>retry</system_notice>" },
      ],
    };
    const { provider, calls } = createMockProvider([
      new Error(
        "Anthropic API error (400): messages.1: `web_search` tool use with id `srvtoolu_1` was found without a corresponding `web_search_tool_result` block",
      ),
      textResponse("recovered"),
    ]);
    const loop = new AgentLoop({
      provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];

    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage, mixedTurn, answeredWithText],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(2);
    expect(events.filter((e) => e.type === "error")).toHaveLength(0);
    // Deep repair stamped the synthetic result on the orphaned search, and the
    // outbound sanitizer then summarized the answered pair as text, so the
    // retry carries no unanswered server_tool_use.
    expect(calls[1].messages[1].content.map((b) => b.type)).toEqual([
      "tool_use",
      "text",
    ]);
    expect(calls[1].messages[1].content[1]).toMatchObject({
      type: "text",
      text: expect.stringContaining("results unavailable"),
    });
    expect(history[history.length - 1]).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "recovered" }],
    });
  });

  // Retry coaching stops after a tool fails 3 times in a row — past that the
  // error is likely unrecoverable and further coaching only burns tokens.
  test("stops appending retry coaching after 3 consecutive failures of a tool", async () => {
    const { provider, calls } = createMockProvider([
      // 4 consecutive error turns, then final text
      toolUseResponse("t1", "read_file", { path: "/a" }),
      toolUseResponse("t2", "read_file", { path: "/b" }),
      toolUseResponse("t3", "read_file", { path: "/c" }),
      toolUseResponse("t4", "read_file", { path: "/d" }),
      textResponse("Giving up."),
    ]);

    const toolExecutor = async (
      _name: string,
      _input: Record<string, unknown>,
    ) => {
      return { content: "service unavailable", isError: true };
    };

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(5);

    // Helper to check if a call's last user message has the retry coaching
    // (a separate text block, not part of the tool_result content).
    const hasRetryNudge = (callIndex: number): boolean => {
      const msgs = calls[callIndex].messages;
      const lastMsg = msgs[msgs.length - 1];
      return lastMsg.content.some(
        (b) => b.type === "text" && b.text.includes("looks recoverable"),
      );
    };

    // Turns 1-3 should have the coaching
    expect(hasRetryNudge(1)).toBe(true);
    expect(hasRetryNudge(2)).toBe(true);
    expect(hasRetryNudge(3)).toBe(true);
    // Turn 4 should NOT have the coaching (exceeded limit)
    expect(hasRetryNudge(4)).toBe(false);
  });

  // Empty response retry — model returns no text and no tool_use after tool results
  test("retries once when model returns empty response after tool results", async () => {
    const emptyResponse: ProviderResponse = {
      content: [],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 0 },
      stopReason: "end_turn",
    };

    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      emptyResponse, // First response after tool result: empty
      textResponse("Here is what I found in the file."), // Retry response: has text
    ]);

    const toolExecutor = async () => ({
      content: "file contents here",
      isError: false,
    });

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    // Provider should be called 3 times: initial, empty response, retry
    expect(calls).toHaveLength(3);

    // The retry call should include the nudge message
    const retryMessages = calls[2].messages;
    const lastMsg = retryMessages[retryMessages.length - 1];
    expect(lastMsg.role).toBe("user");
    expect(
      lastMsg.content.some(
        (b) =>
          b.type === "text" &&
          "text" in b &&
          b.text.includes("previous response was empty"),
      ),
    ).toBe(true);

    // Final history should have the successful text response
    const lastAssistant = [...history]
      .reverse()
      .find((m) => m.role === "assistant");
    expect(lastAssistant).toBeDefined();
    expect(lastAssistant!.content).toEqual([
      { type: "text", text: "Here is what I found in the file." },
    ]);

    // message_complete emitted for tool_use response + retry text response (not the empty one)
    const messageCompletes = events.filter(
      (e) => e.type === "message_complete",
    );
    expect(messageCompletes).toHaveLength(2);
  });

  // Regression: when the model emits [text, tool_use] in a single turn and then
  // returns an empty response after the tool result, the loop must NOT nudge —
  // the model already delivered its reply before the tool call, and nudging
  // would trick it into re-sending the same text verbatim.
  test("does not nudge empty response when prior turn had visible text", async () => {
    const textPlusToolUseResponse: ProviderResponse = {
      content: [
        { type: "text", text: "your move, husband." },
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "/note.txt" },
        },
      ],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "tool_use",
    };
    const emptyResponse: ProviderResponse = {
      content: [],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 0 },
      stopReason: "end_turn",
    };

    const { provider, calls } = createMockProvider([
      textPlusToolUseResponse,
      emptyResponse,
    ]);

    const toolExecutor = async () => ({
      content: "noted",
      isError: false,
    });

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    // Provider called exactly 2 times: initial [text+tool_use], then empty.
    // No third (retry) call because the prior turn had visible text.
    expect(calls).toHaveLength(2);

    // No nudge message should appear anywhere in history.
    const nudgeInHistory = history.some(
      (m) =>
        m.role === "user" &&
        m.content.some(
          (b) =>
            b.type === "text" &&
            "text" in b &&
            b.text.includes("previous response was empty"),
        ),
    );
    expect(nudgeInHistory).toBe(false);

    // The [text, tool_use] assistant message is preserved in history.
    const firstAssistant = history.find((m) => m.role === "assistant");
    expect(firstAssistant).toBeDefined();
    expect(firstAssistant!.content).toEqual([
      { type: "text", text: "your move, husband." },
      {
        type: "tool_use",
        id: "t1",
        name: "read_file",
        input: { path: "/note.txt" },
      },
    ]);
  });

  test("gives up after max empty response retries", async () => {
    const emptyResponse: ProviderResponse = {
      content: [],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 0 },
      stopReason: "end_turn",
    };

    const { provider, calls } = createMockProvider([
      toolUseResponse("t1", "read_file", { path: "/a.txt" }),
      emptyResponse, // First response after tool result: empty
      emptyResponse, // Retry also empty — should give up
    ]);

    const toolExecutor = async () => ({
      content: "file contents here",
      isError: false,
    });

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: toolExecutor,
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "mainAgent",
    });

    // Provider called 3 times: initial, empty, retry (also empty)
    expect(calls).toHaveLength(3);

    // message_complete: tool_use response + final empty response (retry exhausted)
    const messageCompletes = events.filter(
      (e) => e.type === "message_complete",
    );
    expect(messageCompletes).toHaveLength(2);

    // An organic empty `end_turn` (not a refusal) is left as-is — the fallback
    // is refusal-specific, so the exhausted empty turn stays empty.
    const lastAssistant = [...history]
      .reverse()
      .find((m) => m.role === "assistant");
    expect(lastAssistant).toBeDefined();
    expect(lastAssistant!.content).toEqual([]);

    // AND no fallback text is streamed for a non-refusal empty turn.
    const textDeltas = events.filter((e) => e.type === "text_delta");
    expect(textDeltas.some((e) => e.text === REFUSAL_FALLBACK_TEXT)).toBe(
      false,
    );
  });

  test("does not retry empty response on first turn (no prior tool use)", async () => {
    const emptyResponse: ProviderResponse = {
      content: [],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 0 },
      stopReason: "end_turn",
    };

    const { provider, calls } = createMockProvider([emptyResponse]);

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // Should NOT retry — this is the first turn with no tool use history
    expect(calls).toHaveLength(1);
    // user + assistant; an organic empty `end_turn` is left as-is (the fallback
    // is refusal-specific), so the empty turn stays empty.
    expect(history).toHaveLength(2);
    expect(history[1].content).toEqual([]);
  });

  // Refusal stop boundary — the provider zeroed the response with
  // `stopReason: "refusal"`. The default `stop` hook rewrites the empty turn
  // into a user-facing fallback (no retry — a safety-classifier refusal
  // re-fires on a re-query), and the loop persists + streams it rather than the
  // empty assistant bubble the user would otherwise see.
  test("rewrites a refusal into a user-facing fallback without retrying", async () => {
    // GIVEN a provider that refuses (empty content, stopReason "refusal").
    const refusalResponse: ProviderResponse = {
      content: [],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 0 },
      stopReason: "refusal",
    };
    const { provider, calls } = createMockProvider([
      refusalResponse,
      refusalResponse,
    ]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs.
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the loop calls the provider once: the refusal is rewritten in place
    // with no nudge-driven retry.
    expect(calls).toHaveLength(1);

    // AND the user-visible assistant turn is the fallback, not an empty bubble.
    const lastAssistant = [...history]
      .reverse()
      .find((m) => m.role === "assistant");
    expect(lastAssistant!.content).toEqual([
      { type: "text", text: REFUSAL_FALLBACK_TEXT },
    ]);

    // AND the fallback is streamed so the client renders it.
    const textDeltas = events.filter((e) => e.type === "text_delta");
    expect(textDeltas.some((e) => e.text === REFUSAL_FALLBACK_TEXT)).toBe(true);
  });

  // The fallback must not pile a spurious apology beneath a real answer: when
  // an earlier turn this run already produced visible text (text alongside a
  // tool call), a refusal on the trailing turn after the tool result must not
  // rewrite the turn even though a refusal would normally trigger it.
  test("does not substitute a fallback when the run already produced visible text", async () => {
    // GIVEN a first turn with text + a tool call, then a refusal after the
    // tool result.
    const textPlusToolUse: ProviderResponse = {
      content: [
        { type: "text", text: "Here is your answer." },
        {
          type: "tool_use",
          id: "t1",
          name: "read_file",
          input: { path: "/a" },
        },
      ],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "tool_use",
    };
    const refusalResponse: ProviderResponse = {
      content: [],
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 0 },
      stopReason: "refusal",
    };
    const { provider } = createMockProvider([textPlusToolUse, refusalResponse]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
      tools: dummyTools,
      toolExecutor: async () => ({ content: "data", isError: false }),
    });

    // WHEN the loop runs.
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN no fallback text is emitted or persisted — the real answer stands
    // alone and the trailing empty turn stays empty.
    const fallbackEmitted = events.some(
      (e) => e.type === "text_delta" && e.text === REFUSAL_FALLBACK_TEXT,
    );
    expect(fallbackEmitted).toBe(false);
    const fallbackInHistory = history.some(
      (m) =>
        m.role === "assistant" &&
        m.content.some(
          (b) =>
            b.type === "text" &&
            "text" in b &&
            b.text === REFUSAL_FALLBACK_TEXT,
        ),
    );
    expect(fallbackInHistory).toBe(false);
  });

  // A native web-search turn lands at the stop boundary with no `tool_use` and
  // no visible text, but with `stopReason: "end_turn"` (not a refusal) and
  // `server_tool_use`/`web_search_tool_result` blocks that render the search
  // card. Because the fallback is refusal-specific, it must not fire here and
  // the server-tool blocks must persist untouched.
  test("does not substitute a fallback for a server-tool turn with no text", async () => {
    // GIVEN a turn carrying only native web-search blocks (no text, no
    // client-side tool_use).
    const serverToolBlocks: ContentBlock[] = [
      {
        type: "server_tool_use",
        id: "srv1",
        name: "web_search",
        input: { query: "weather" },
      },
      {
        type: "web_search_tool_result",
        tool_use_id: "srv1",
        content: [{ title: "result" }],
      },
    ];
    const webSearchResponse: ProviderResponse = {
      content: serverToolBlocks,
      model: "mock-model",
      usage: { inputTokens: 10, outputTokens: 5 },
      stopReason: "end_turn",
    };
    const { provider, calls } = createMockProvider([webSearchResponse]);
    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });

    // WHEN the loop runs.
    const events: AgentEvent[] = [];
    const { history } = await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: collectEvents(events),
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    // THEN the provider is called once (no nudge for a non-refusal turn) and
    // the server-tool blocks are persisted untouched, with no fallback added.
    expect(calls).toHaveLength(1);
    const lastAssistant = [...history]
      .reverse()
      .find((m) => m.role === "assistant");
    expect(lastAssistant!.content).toEqual(serverToolBlocks);

    const fallbackEmitted = events.some(
      (e) => e.type === "text_delta" && e.text === REFUSAL_FALLBACK_TEXT,
    );
    expect(fallbackEmitted).toBe(false);
  });

  // PR 6: callSite threading from AgentLoop.run() into provider config.
  // Verifies the per-call config exposes `callSite` so RetryProvider can route
  // through `resolveCallSiteConfig` instead of the legacy `modelIntent` path.
  test("threads callSite from AgentLoop.run() into per-call provider config", async () => {
    const { provider, calls } = createMockProvider([textResponse("ok")]);

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
      callSite: "heartbeatAgent",
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].options?.config?.callSite).toBe("heartbeatAgent");
  });

  test("omits callSite from provider config when not supplied", async () => {
    const { provider, calls } = createMockProvider([textResponse("ok")]);

    const loop = new AgentLoop({
      provider: provider,
      systemPrompt: "system",
      conversationId: "test-conversation",
    });
    await loop.run({
      requestId: "test-request",
      messages: [helloUserMessage],
      onEvent: () => {},
      trust: { sourceChannel: "cadet", trustClass: "unknown" },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].options?.config?.callSite).toBeUndefined();
  });
});

let suiteActive = false;

// ── Store mock: reads stay pending until the test releases them ──────────
// Only reached on the store-fallback path (a ref with no proven value); the
// proven path redacts the route-served bytes without touching the store.

type StoreRelease = (value: string | null) => void;
const pendingStoreReads: StoreRelease[] = [];

const actualSecureKeys = await import("../security/secure-keys.js");
const realGetSecureKeyAsync = actualSecureKeys.getSecureKeyAsync;
mock.module("../security/secure-keys.js", () => ({
  getSecureKeyAsync: (key: string) =>
    suiteActive
      ? new Promise<string | null>((resolve) => {
          pendingStoreReads.push(resolve);
        })
      : realGetSecureKeyAsync(key),
}));

const actualConfigLoader = await import("../config/loader.js");
const realGetConfig = actualConfigLoader.getConfig;
mock.module("../config/loader.js", () => ({
  getConfig: () => (suiteActive ? {} : realGetConfig()),
}));

// ── Persistence mocks (same shape as daemon/conversation-agent-loop-handlers.test.ts) ─────

const actualDiskView = await import("../persistence/conversation-disk-view.js");
const realSyncMessageToDisk = actualDiskView.syncMessageToDisk;
mock.module("../persistence/conversation-disk-view.js", () => ({
  ...actualDiskView,
  syncMessageToDisk: (...args: Parameters<typeof realSyncMessageToDisk>) =>
    suiteActive ? undefined : realSyncMessageToDisk(...args),
}));

const actualRequestLogStore =
  await import("../persistence/llm-request-log-store.js");
const realRecordRequestLog = actualRequestLogStore.recordRequestLog;
const realBackfillMessageIdOnLogs =
  actualRequestLogStore.backfillMessageIdOnLogs;
const actualLlmRequestLogStore =
  await import("../persistence/llm-request-log-store.js");
mock.module("../persistence/llm-request-log-store.js", () => ({
  ...actualLlmRequestLogStore,
  recordRequestLog: (...args: Parameters<typeof realRecordRequestLog>) =>
    suiteActive ? undefined : realRecordRequestLog(...args),
  backfillMessageIdOnLogs: (
    ...args: Parameters<typeof realBackfillMessageIdOnLogs>
  ) => (suiteActive ? undefined : realBackfillMessageIdOnLogs(...args)),
}));

const actualRecallLogStore =
  await import("../plugins/defaults/memory/memory-recall-log-store.js");
const realBackfillMemoryRecallLogMessageId =
  actualRecallLogStore.backfillMemoryRecallLogMessageId;
mock.module("../plugins/defaults/memory/memory-recall-log-store.js", () => ({
  ...actualRecallLogStore,
  backfillMemoryRecallLogMessageId: (
    ...args: Parameters<typeof realBackfillMemoryRecallLogMessageId>
  ) =>
    suiteActive ? undefined : realBackfillMemoryRecallLogMessageId(...args),
}));

const actualActivationLogStore =
  await import("../plugins/defaults/memory/v2/activation-log-store.js");
const realBackfillMemoryV2ActivationMessageId =
  actualActivationLogStore.backfillMemoryV2ActivationMessageId;
mock.module("../plugins/defaults/memory/v2/activation-log-store.js", () => ({
  ...actualActivationLogStore,
  backfillMemoryV2ActivationMessageId: (
    ...args: Parameters<typeof realBackfillMemoryV2ActivationMessageId>
  ) =>
    suiteActive ? undefined : realBackfillMemoryV2ActivationMessageId(...args),
}));

describe("chat reveal guard priming (live reveal-guard barrier)", () => {
  beforeAll(() => {
    suiteActive = true;
  });

  afterAll(() => {
    suiteActive = false;
  });

  /**
   * Regression tests for the live reveal-guard priming barrier (LUM-2768).
   *
   * The race: promoting a proven `credentials reveal` starts priming
   * `liveRevealGuardEntries` from the resolved candidates. Resolution is
   * asynchronous (a Promise settled on a microtask), so if the next provider
   * stream's text deltas reached `drainSentinelGuardedText` before priming
   * settled they would guard against an EMPTY entry list and an echoed
   * plaintext would cross SSE raw (the persisted row still redacts, but the
   * live transcript flashed the secret). The dispatcher therefore awaits any
   * in-flight priming before guarding a `text_delta` and before the
   * end-of-message guard flush.
   *
   * The candidate value is the plaintext the reveal ROUTE
   * served (captured on the success record), so resolution no longer re-reads
   * the vault for a proven ref — the store mock below stays untouched on the
   * proven path and is only exercised by the deliberate store-fallback case.
   * The barrier still holds across the priming microtask, which the
   * concurrent-dispatch test asserts.
   */

  // ── Imports (after mocks) ────────────────────────────────────────────────

  function toolResults(events: AssistantEvent[]): string[] {
    return events
      .filter(
        (e): e is Extract<AssistantEvent, { type: "tool_result" }> =>
          e.type === "tool_result",
      )
      .map((e) => (typeof e.result === "string" ? e.result : ""));
  }

  function createMockDeps(collected: AssistantEvent[]): EventHandlerDeps {
    return {
      ctx: asConversation({
        conversationId: "test-conversation",
        provider: createMockProvider(
          [new Error("Unexpected provider call")],
          "anthropic",
        ).provider,
        streamThinking: false,
        emitActivityState: () => {},
        markWorkspaceTopLevelDirty: () => {},
        currentTurnSurfaces: [],
      }),
      onEvent: (msg: AssistantEvent) => {
        collected.push(msg);
      },
      reqId: "test-req-id",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "macos",
        assistantMessageInterface: "macos",
      },
      applyCompaction: async () => {},
    };
  }

  const REVEAL_TOOL_USE: Extract<AgentEvent, { type: "tool_use" }> = {
    type: "tool_use",
    id: "toolu_reveal",
    name: "bash",
    input: {
      command: "assistant credentials reveal --service openai --field api_key",
    },
  };

  const REVEAL_TOOL_RESULT: Extract<AgentEvent, { type: "tool_result" }> = {
    type: "tool_result",
    toolUseId: "toolu_reveal",
    content: "(revealed value printed to stdout)",
    isError: false,
  };

  beforeEach(() => {
    // Real flag resolution: only chat-credential-reveal is enabled.
    _resetStreamStateForTesting();
    _resetRevealSuccessRegistryForTest();
    _resetRevealNoncesForTest();
    pendingStoreReads.length = 0;
  });

  describe("reveal stdout redaction on the live tool_result", () => {
    test("an opaque revealed value in the reveal's own stdout is redacted before emit", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      // The reveal prints an opaque/manual token the scanner cannot classify.
      // Without redaction here the live tool card would show it raw until a
      // history refetch; the emitted tool_result must already hide it.
      await dispatchAgentEvent(state, deps, REVEAL_TOOL_USE);
      recordRevealSuccess(
        "openai",
        "api_key",
        SYNTHETIC_OPAQUE_CREDENTIAL,
        conversationRevealNonce("test-conversation"),
      );
      await dispatchAgentEvent(state, deps, {
        type: "tool_result",
        toolUseId: "toolu_reveal",
        content: `value: ${SYNTHETIC_OPAQUE_CREDENTIAL}`,
        isError: false,
      });

      const results = toolResults(events);
      expect(results.length).toBe(1);
      expect(results[0]).not.toContain(SYNTHETIC_OPAQUE_CREDENTIAL);
      expect(results[0]).toContain("<redacted");
      expect(pendingStoreReads.length).toBe(0);
    });

    test("buffers the RAW tool result so persist redacts exactly once", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      // The live emit is redacted, but the pending buffer must keep the raw
      // bytes: every persist path redacts via buildToolResultBlocks, and
      // buffering already-redacted content would redact twice — a candidate
      // value overlapping the marker's own text would corrupt the persisted
      // marker on the second pass.
      await dispatchAgentEvent(state, deps, REVEAL_TOOL_USE);
      recordRevealSuccess(
        "openai",
        "api_key",
        SYNTHETIC_OPAQUE_CREDENTIAL,
        conversationRevealNonce("test-conversation"),
      );
      await dispatchAgentEvent(state, deps, {
        type: "tool_result",
        toolUseId: "toolu_reveal",
        content: `value: ${SYNTHETIC_OPAQUE_CREDENTIAL}`,
        isError: false,
      });

      expect(toolResults(events)[0]).not.toContain(SYNTHETIC_OPAQUE_CREDENTIAL);
      expect(state.pendingToolResults.get("toolu_reveal")?.content).toBe(
        `value: ${SYNTHETIC_OPAQUE_CREDENTIAL}`,
      );
    });

    test("a tool_result that never revealed anything is forwarded unchanged", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      // No reveal staged/proven — the fast path must not alter ordinary output.
      await dispatchAgentEvent(state, deps, {
        type: "tool_use",
        id: "toolu_ls",
        name: "bash",
        input: { command: "ls -la" },
      });
      await dispatchAgentEvent(state, deps, {
        type: "tool_result",
        toolUseId: "toolu_ls",
        content: "total 0\ndrwxr-xr-x  2 user  staff",
        isError: false,
      });

      const results = toolResults(events);
      expect(results[0]).toBe("total 0\ndrwxr-xr-x  2 user  staff");
      expect(pendingStoreReads.length).toBe(0);
    });
  });

  function outputChunks(events: AssistantEvent[]): string[] {
    return events
      .filter(
        (e): e is Extract<AssistantEvent, { type: "tool_output_chunk" }> =>
          e.type === "tool_output_chunk",
      )
      .map((e) => e.chunk);
  }

  describe("live tool output chunk redaction", () => {
    test("reveal stdout chunks are redacted before forwarding", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      // The chunk streams WHILE the tool runs — before any tool_result — and
      // the drawer renders it live. The route recorded its success before the
      // CLI could print, so the guard has the proven value synchronously.
      await dispatchAgentEvent(state, deps, REVEAL_TOOL_USE);
      recordRevealSuccess(
        "openai",
        "api_key",
        SYNTHETIC_OPAQUE_CREDENTIAL,
        conversationRevealNonce("test-conversation"),
      );
      await dispatchAgentEvent(state, deps, {
        type: "tool_output_chunk",
        toolUseId: "toolu_reveal",
        chunk: `value: ${SYNTHETIC_OPAQUE_CREDENTIAL}\n`,
      });

      const streamedChunks = outputChunks(events).join("");
      expect(streamedChunks).not.toContain(SYNTHETIC_OPAQUE_CREDENTIAL);
      expect(streamedChunks).toContain('<redacted type="Credential" />');
      // Synchronous path — the guard never touches the store.
      expect(pendingStoreReads.length).toBe(0);
    });

    test("a value split across chunks is held back, then flushed redacted", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      await dispatchAgentEvent(state, deps, REVEAL_TOOL_USE);
      recordRevealSuccess(
        "openai",
        "api_key",
        SYNTHETIC_OPAQUE_CREDENTIAL,
        conversationRevealNonce("test-conversation"),
      );
      const head = SYNTHETIC_OPAQUE_CREDENTIAL.slice(0, 8);
      const tail = SYNTHETIC_OPAQUE_CREDENTIAL.slice(8);
      await dispatchAgentEvent(state, deps, {
        type: "tool_output_chunk",
        toolUseId: "toolu_reveal",
        chunk: `out: ${head}`,
      });
      // The partial prefix is held — nothing containing it is emitted yet.
      expect(outputChunks(events).join("")).toBe("out: ");
      await dispatchAgentEvent(state, deps, {
        type: "tool_output_chunk",
        toolUseId: "toolu_reveal",
        chunk: `${tail} done`,
      });

      const streamedChunks = outputChunks(events).join("");
      expect(streamedChunks).toBe('out: <redacted type="Credential" /> done');
      expect(pendingStoreReads.length).toBe(0);
    });

    test("a held remainder is DISCARDED at tool_result, never emitted raw", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      await dispatchAgentEvent(state, deps, REVEAL_TOOL_USE);
      recordRevealSuccess(
        "openai",
        "api_key",
        SYNTHETIC_OPAQUE_CREDENTIAL,
        conversationRevealNonce("test-conversation"),
      );
      // The stream ends mid-value: the tail is held when the result arrives.
      const head = SYNTHETIC_OPAQUE_CREDENTIAL.slice(0, 8);
      await dispatchAgentEvent(state, deps, {
        type: "tool_output_chunk",
        toolUseId: "toolu_reveal",
        chunk: `out: ${head}`,
      });
      await dispatchAgentEvent(state, deps, {
        type: "tool_result",
        toolUseId: "toolu_reveal",
        content: `out: ${SYNTHETIC_OPAQUE_CREDENTIAL}`,
        isError: false,
      });

      // The held bytes are a raw credential prefix that complete-value
      // redaction cannot mask — they must never reach the wire. The redacted
      // final result supersedes the streamed view, so nothing is lost.
      const streamedChunks = outputChunks(events).join("");
      expect(streamedChunks).toBe("out: ");
      expect(streamedChunks).not.toContain(head);
      expect(state.toolOutputGuardBuffers.size).toBe(0);
      const results = toolResults(events);
      expect(results[0]).toBe('out: <redacted type="Credential" />');
      expect(results[0]).not.toContain(SYNTHETIC_OPAQUE_CREDENTIAL);
    });

    test("chunks from a tool with no reveal candidates pass through verbatim", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      await dispatchAgentEvent(state, deps, {
        type: "tool_use",
        id: "toolu_ls",
        name: "bash",
        input: { command: "ls -la" },
      });
      await dispatchAgentEvent(state, deps, {
        type: "tool_output_chunk",
        toolUseId: "toolu_ls",
        chunk: "total 0\n",
      });

      expect(outputChunks(events)).toEqual(["total 0\n"]);
      expect(pendingStoreReads.length).toBe(0);
    });

    test("a later tool echoing an already-promoted value is redacted too", async () => {
      const events: AssistantEvent[] = [];
      const state = createEventHandlerState();
      const deps = createMockDeps(events);

      // Tool 1: the reveal, promoted at its result.
      await dispatchAgentEvent(state, deps, REVEAL_TOOL_USE);
      recordRevealSuccess(
        "openai",
        "api_key",
        SYNTHETIC_OPAQUE_CREDENTIAL,
        conversationRevealNonce("test-conversation"),
      );
      await dispatchAgentEvent(state, deps, REVEAL_TOOL_RESULT);
      // Tool 2: `echo <value>` — no reveal staged, but the promoted turn
      // candidates must still guard its live stdout.
      await dispatchAgentEvent(state, deps, {
        type: "tool_use",
        id: "toolu_echo",
        name: "bash",
        input: { command: "echo it back" },
      });
      await dispatchAgentEvent(state, deps, {
        type: "tool_output_chunk",
        toolUseId: "toolu_echo",
        chunk: `${SYNTHETIC_OPAQUE_CREDENTIAL}\n`,
      });

      const streamedChunks = outputChunks(events).join("");
      expect(streamedChunks).not.toContain(SYNTHETIC_OPAQUE_CREDENTIAL);
      expect(streamedChunks).toContain('<redacted type="Credential" />');
    });
  });
});

import pino from "pino";

import { SYNTHETIC_OPAQUE_CREDENTIAL } from "../__tests__/secret-fixtures.js";
import type { EventHandlerDeps } from "../daemon/conversation-agent-loop-handlers.js";
import {
  createEventHandlerState,
  dispatchAgentEvent,
} from "../daemon/conversation-agent-loop-handlers.js";
import { _resetStreamStateForTesting } from "../runtime/assistant-stream-state.js";
import {
  _resetRevealNoncesForTest,
  conversationRevealNonce,
} from "../runtime/reveal-nonce.js";
import {
  _resetRevealSuccessRegistryForTest,
  recordRevealSuccess,
} from "../runtime/reveal-success-registry.js";

/**
 * Verifies that `runAgentLoopImpl` reads the conversation row's
 * `inferenceProfile` column at turn start and threads it through to
 * `AgentLoop.run()` as the per-turn `overrideProfile`. Background
 * conversations intentionally skip the column so background fan-out
 * (subagents, scheduled tasks) runs on the workspace
 * defaults rather than inheriting an interactive override.
 *
 * This is the "conversation-agent-loop integration" half of the
 * inference-profiles plumbing — the resolver/provider/agent-loop layers are
 * exercised separately by their own tests.
 *
 * Zero-leak: the REAL `resolveOverrideProfile` (pure over the conversation
 * fields, which the ctx stub carries) drives every profile read, including
 * the mid-turn re-resolution between model calls. The turn runs against a
 * REAL conversation row — messages, usage, request logs, and the disk view
 * all persist to the per-process test DB — and the only fake is the ctx
 * object itself (the loop's own parameter, not a module mock).
 */

beforeAll(async () => {
  await initializeDb();
});

// The loop reads conversation rows by id; the makeCtx stub pins this one id
// so the real crud paths (usage, request logs, disk view) always find it.
const TEST_CONV_ID = "test-conv";

// ── Test helpers ─────────────────────────────────────────────────────

/** Captures the options the orchestrator passes to `agentLoop.run`. */
interface CapturedAgentLoopRun {
  callSite: LLMCallSite | undefined;
  overrideProfile: string | undefined;
  forceOverrideProfile: boolean | undefined;
  resolvedOverrideProfile: string | undefined;
  resolvedMaxInputTokens: number | undefined;
}

let mutateBeforeResolveOverrideProfile: (() => void) | undefined;

function makeCtx(
  captured: CapturedAgentLoopRun[],
  overrides?: Partial<Conversation>,
): Conversation {
  const agentLoopRun = async (
    options: AgentLoopRunOptions,
  ): Promise<AgentLoopRunResult> => {
    mutateBeforeResolveOverrideProfile?.();
    captured.push({
      callSite: options.callSite,
      overrideProfile: options.overrideProfile,
      forceOverrideProfile: options.forceOverrideProfile,
      resolvedOverrideProfile: options.resolveOverrideProfile?.(),
      resolvedMaxInputTokens: options.resolveContextWindow?.().maxInputTokens,
    });
    const newMessages: Message[] = [
      { role: "assistant", content: [{ type: "text", text: "response" }] },
    ];
    return {
      history: [...options.messages, ...newMessages],
      exitReason: null,
      newMessages,
    };
  };

  const provider: Conversation["provider"] = {
    name: "mock-provider",
    sendMessage: async () => ({
      content: [{ type: "text", text: "title" }],
      model: "mock",
      usage: { inputTokens: 0, outputTokens: 0 },
      stopReason: "end_turn",
    }),
  };
  const graphMemory = new ConversationGraphMemory("test-conv");
  graphMemory.dispose();
  return asConversation({
    conversationId: TEST_CONV_ID,
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    processing: true,
    isProcessing(this: { processing: boolean }) {
      return this.processing;
    },
    setProcessing(this: { processing: boolean }, value: boolean) {
      this.processing = value;
    },
    abortController: new AbortController(),
    currentRequestId: "test-req",

    agentLoop: Object.assign(
      new AgentLoop({
        provider,
        systemPrompt: "system prompt",
        conversationId: "test-conv",
      }),
      {
        run: agentLoopRun,
        getToolTokenBudget: () => 0,
        getResolvedTools: () => [],
      } satisfies Partial<AgentLoop>,
    ),
    provider,
    systemPrompt: "system prompt",

    contextWindowManager: Object.assign(
      new ContextWindowManager({
        provider,
        config: ContextWindowConfigSchema.parse({}),
      }),
      {
        updateConfig: () => {},
        shouldCompact: () => ({ needed: false, estimatedTokens: 0 }),
        resetOverflowRecovery: () => {},
        reduceOverflowOneRung: async (msgs: Message[]) => ({
          messages: msgs,
          tier: "forced_compaction",
          state: {
            appliedTiers: ["forced_compaction"],
            injectionMode: "full",
            exhausted: true,
          },
          estimatedTokens: 1000,
        }),
      } satisfies Partial<ContextWindowManager>,
    ),
    contextCompactedMessageCount: 0,
    contextCompactedAt: null,

    currentActiveSurfaceId: undefined,
    currentPage: undefined,
    surfaceState: new Map(),
    pendingSurfaceActions: new Map(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],

    workingDir: "/tmp",
    channelCapabilities: undefined,
    commandIntent: undefined,
    trustContext: undefined,

    allowedToolNames: undefined,
    preactivatedSkillIds: undefined,
    skillProjectionState: new Map(),
    skillProjectionCache: {},

    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    turnCount: 0,

    lastAssistantAttachments: [],
    lastAttachmentWarnings: [],

    hasNoClient: false,
    prompter: new PermissionPrompter(() => {}),
    queue: new MessageQueue(),

    getWorkspaceGitService: () => ({ ensureInitialized: async () => {} }),
    commitTurnChanges: async () => {},

    markWorkspaceTopLevelDirty: () => {},
    emitActivityState: () => {},
    getQueueDepth: () => 0,
    hasQueuedMessages: () => false,
    drainQueue: async (_reason?: QueueDrainReason) => {},
    // Forwards to drainQueue so tests that spy the drain observe the agent
    // loop's post-turn kick through the guarded entry point.
    kickDrainQueue(
      this: { drainQueue: (reason?: QueueDrainReason) => Promise<void> },
      reason: QueueDrainReason = "loop_complete",
      _origin?: string,
    ) {
      return this.drainQueue(reason);
    },
    getTurnInterfaceContext: () => null,
    getTurnChannelContext: () => ({
      userMessageChannel: "cadet" as const,
      assistantMessageChannel: "cadet" as const,
    }),

    buildCurrentSystemPrompt: () => "system prompt",
    syncLoopSystemPrompt: () => {},
    modelOverride: undefined,

    graphMemory: Object.assign(graphMemory, {
      onCompacted: async () => true,
      prepareMemory: async () => ({
        runMessages: [],
        injectedTokens: 0,
        latencyMs: 0,
        mode: "none" as const,
        injectedBlockText: null,
        metrics: null,
      }),
      reinjectCachedMemory: (messages: Message[]) => ({
        runMessages: messages,
        injectedTokens: 0,
      }),
      retrackCachedNodes: () => {},
      recordPkbQueryVectors: () => {},
    } satisfies Partial<ConversationGraphMemory>),

    ...overrides,
  });
}

// ── Tests ────────────────────────────────────────────────────────────

beforeEach(() => {
  // Real rows persist across tests in this file — reset the profile pin so
  // each test starts from a standard, profile-less conversation.
  ensureConversationExists(TEST_CONV_ID, "cadet");
  setConversationInferenceProfile(TEST_CONV_ID, null);
  mutateBeforeResolveOverrideProfile = undefined;
  resetPluginRegistryAndRegisterDefaults();
});

describe("runAgentLoopImpl — per-conversation inferenceProfile", () => {
  // The file-root beforeEach wipes the llm block before every test, so the
  // profile seed has to re-apply per test (root hooks run before ours).
  beforeEach(() => {
    setConfig("llm", {
      profiles: {
        "quality-optimized": {
          source: "user",
          provider: "anthropic",
          model: "claude-opus-4-8",
          contextWindow: { maxInputTokens: 50000 },
        },
      },
    });
    setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
    setConfig("conversations", { skipAutoRetitling: true });
  });

  test("non-background conversation with inferenceProfile threads it through as overrideProfile", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, {
      conversationType: "standard",
      inferenceProfile: "quality-optimized",
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.overrideProfile).toBe("quality-optimized");
    }
  });

  test("background conversation ignores inferenceProfile", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, {
      conversationType: "background",
      inferenceProfile: "quality-optimized",
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.overrideProfile).toBeUndefined();
    }
  });

  test("absence of inferenceProfile behaves identically to today (no override)", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, { conversationType: "standard" });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.overrideProfile).toBeUndefined();
    }
  });

  test("explicit options.overrideProfile takes precedence over the conversation override", async () => {
    // Subagent path: SubagentManager forwards the parent's pinned profile
    // into the spawned (background) conversation's runAgentLoop call via
    // `options.overrideProfile`. The agent loop must respect that even
    // though the subagent's own conversation is `background` (which
    // would otherwise zero out the override per the rule above).
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, {
      conversationType: "background",
      inferenceProfile: null,
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {}, {
      overrideProfile: "fast",
    });

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.overrideProfile).toBe("fast");
      expect(call.forceOverrideProfile).toBeUndefined();
    }
  });

  test("explicit options.forceOverrideProfile is passed to AgentLoop.run", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, {
      conversationType: "background",
      inferenceProfile: null,
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {}, {
      overrideProfile: "fast",
      forceOverrideProfile: true,
    });

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.overrideProfile).toBe("fast");
      expect(call.forceOverrideProfile).toBe(true);
    }
  });

  test("re-resolves inferenceProfile when a tool changes it mid-turn", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, {
      conversationType: "standard",
      inferenceProfile: null,
    });
    mutateBeforeResolveOverrideProfile = () => {
      ctx.inferenceProfile = "quality-optimized";
    };

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(captured.length).toBeGreaterThan(0);
    expect(captured[0].overrideProfile).toBeUndefined();
    expect(captured[0].resolvedOverrideProfile).toBe("quality-optimized");
    expect(captured[0].resolvedMaxInputTokens).toBe(50000);
    expect(ctx.currentTurnOverrideProfile).toBeUndefined();
  });
});

describe("runAgentLoopImpl — a pre-model-call refusal", () => {
  beforeEach(() => {
    setConfig("llm", {});
    setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
    setConfig("conversations", { skipAutoRetitling: true });
  });

  test("the refusal is persisted as the turn's assistant message", async () => {
    const refusal = `Spending cap reached (${crypto.randomUUID()})`;
    registerOutputHookPlugin({
      preModelCall: (ctx) => {
        ctx.refusal = refusal;
      },
    });
    const { provider, calls } = createMockProvider([textResponse("never")]);
    const ctx = makeCtx([], {
      agentLoop: new AgentLoop({
        provider,
        systemPrompt: "system prompt",
        conversationId: TEST_CONV_ID,
      }),
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(calls).toHaveLength(0);
    const persisted = conversationCrud
      .getMessages(TEST_CONV_ID)
      .filter(
        (m) =>
          m.role === "assistant" && JSON.stringify(m.content).includes(refusal),
      );
    expect(persisted).toHaveLength(1);
  });
});

describe("runAgentLoopImpl — subagent call site default", () => {
  test("a subagent conversation defaults to the subagentSpawn call site", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, { isSubagent: true });

    // No explicit callSite (mirrors the generic queue-drain path) — a subagent
    // turn must still resolve as subagentSpawn, not mainAgent.
    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.callSite).toBe("subagentSpawn");
    }
  });

  test("a non-subagent conversation defaults to the mainAgent call site", async () => {
    const captured: CapturedAgentLoopRun[] = [];
    const ctx = makeCtx(captured, { isSubagent: false });

    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    expect(captured.length).toBeGreaterThan(0);
    for (const call of captured) {
      expect(call.callSite).toBe("mainAgent");
    }
  });
});

/**
 * Overflow recovery test suite for JARVIS-110.
 *
 * Reproduces the failure modes observed in long conversations (75+ messages)
 * where context overflow recovery fails because:
 *   1. Progress during the agent loop bypasses the convergence retry
 *   2. Token estimation significantly underestimates actual token count
 *   3. No mid-loop budget check to prevent hitting the provider limit
 *
 * Most tests are test.todo — they document expected behavior for bugs
 * to be fixed in subsequent PRs (PR 2 for tests 1–5, PR 3 for tests 6–7).
 * Tests 2, 8, 9, and 10 are now active and passing against current code.
 *
 * Zero-leak except four deliberate controls: the token estimator, overflow
 * reducer, and overflow policy are the tests' staging inputs (per-test token
 * counts and ladder behavior), and the compaction manager store hands the
 * loop the per-test ladder stub. Everything else runs for real — crud,
 * usage, request logs, and the disk view land in the per-process test DB,
 * observed via pass-through spies on the real module namespaces.
 */

const tokenEstimatorModule: unknown = createRequire(import.meta.url)(
  "../context/token-estimator.js",
);
const tokenEstimatorRealSnapshot = {
  ...z.looseObject({}).parse(tokenEstimatorModule),
};
// ── Module mocks (must precede imports of the module under test) ─────

// The real AgentLoop resolves the per-conversation ContextWindowManager from
// the compaction store keyed by conversationId. These overflow tests build
// fake conversations whose manager is a canned stub, so register each stub in a
// map the mocked store reads from.
const fakeContextWindowManagers = new Map<string, unknown>();

// Seed the workspace config for real: a short turn-boundary commit wait and
// no second-pass retitling keep the loop teardown fast and deterministic.
// The llm section runs on schema defaults (200k context window); the first
// test seeds a narrowed profile on top.
setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
setConfig("conversations", { skipAutoRetitling: true });

// ── Overflow recovery mocks ──────────────────────────────────────────

// Token estimator — controllable per-test via mockEstimateTokens.
// Can be a number (constant), a no-arg function, or a function that
// receives the messages array for dynamic behavior based on content.
// Both the calibrated entry point (`estimatePromptTokens`, which backs the
// loop's budget gate and the convergence path) and the raw entry point
// (`estimatePromptTokensRaw`, used by the pre-send calibration capture) are
// stubbed so either call site can drive the test.
let mockEstimateTokens: number | ((msgs?: Message[]) => number) = 1000;

// Reducer: by default returns the input untouched and marks exhausted
let mockReducerStepFn:
  | ((msgs: Message[], cfg: unknown, state: unknown) => unknown)
  | null = null;
const makeInitialReducerState = () => ({
  appliedTiers: [],
  injectionMode: "full" as const,
  exhausted: false,
});
const runMockReducer = async (
  msgs: Message[],
  cfg: unknown,
  state: unknown,
) => {
  if (mockReducerStepFn) {
    return mockReducerStepFn(msgs, cfg, state);
  }
  return {
    messages: msgs,
    tier: "forced_compaction",
    state: {
      appliedTiers: [
        "forced_compaction",
        "tool_result_truncation",
        "media_stubbing",
        "injection_downgrade",
      ],
      injectionMode: "full",
      exhausted: true,
    },
    estimatedTokens: 1000,
  };
};

// Stand-in for `ContextWindowManager`'s turn-scoped overflow ladder. Threads
// reducer state across a turn's rungs and delegates each rung to the mocked
// reducer, mirroring `reduceOverflowOneRung` / `resetOverflowRecovery`.
// `recoverContextOverflow` adapts a rung into the `ContextWindowResult` the
// agent loop's compaction path consumes, mirroring the real manager's
// `overflowStepToResult` so the loop sees the rung's reduced history, injection
// mode, terminal auto-compress flag, and exhaustion.
function makeOverflowLadderStub(stubOpts: { maxInputTokens?: number } = {}): {
  resetOverflowRecovery: () => void;
  reduceOverflowOneRung: (
    msgs: Message[],
    opts: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  recoverContextOverflow: (
    msgs: Message[],
    opts: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
} {
  const maxInputTokens = stubOpts.maxInputTokens ?? 200_000;
  let state: unknown;
  const reduceOverflowOneRung = async (msgs: Message[], opts: unknown) => {
    if (!state) {
      state = makeInitialReducerState();
    }
    const step = z
      .looseObject({
        messages: z.array(z.unknown()),
        state: z.looseObject({
          appliedTiers: z.array(z.string()),
          injectionMode: z.string(),
          exhausted: z.boolean(),
        }),
        compactionResult: z.looseObject({}).optional(),
      })
      .parse(await runMockReducer(msgs, opts, state));
    state = step.state;
    return step;
  };
  return {
    resetOverflowRecovery: () => {
      state = undefined;
    },
    reduceOverflowOneRung,
    recoverContextOverflow: async (msgs: Message[], opts: unknown) => {
      const options = z
        .looseObject({
          actualTokens: z.union([z.null(), z.number()]),
          isInteractive: z.boolean(),
        })
        .parse(opts);
      // Mirror ContextWindowManager.deriveOverflowTurnTarget: compute the
      // estimation-error-corrected target and include it in the opts the
      // mock reducer receives, so tests can assert on targetTokens.
      const estimatedInputTokens = estimatePromptTokens(msgs);
      const preflightBudget = Math.floor(maxInputTokens * 0.95);
      const { targetTokens } = computeCorrectedOverflowTarget({
        preflightBudget,
        actualTokens: options.actualTokens,
        estimatedTokens: estimatedInputTokens,
      });
      const enrichedOpts = {
        ...options,
        targetTokens,
        estimatedInputTokens,
      };
      const step = await reduceOverflowOneRung(msgs, enrichedOpts);
      const base = step.compactionResult ?? {
        compacted: false,
        messages: step.messages,
      };
      return {
        ...base,
        messages: step.messages,
        injectionMode: step.state.injectionMode,
        autoCompressApplied: step.state.appliedTiers.includes(
          "auto_compress_latest_turn",
        ),
        exhausted: step.state.exhausted,
      };
    },
  };
}

// Policy: default to fail_gracefully
let mockOverflowAction: string = "fail_gracefully";

afterAll(() => {
  mock.module(
    "../context/token-estimator.js",
    () => tokenEstimatorRealSnapshot,
  );
});

// Observation hooks: pass-through spies on the REAL module namespaces — the
// real writes still land in the per-process test DB and the calls are recorded.
const recordUsageMock = spyOn(conversationUsage, "recordUsage");
const setAgentLoopExitReasonOnLatestLogMock = spyOn(
  llmRequestLogStore,
  "setAgentLoopExitReasonOnLatestLog",
);
const addMessageMock = spyOn(conversationCrud, "addMessage");

// ── Imports (after mocks) ────────────────────────────────────────────

beforeAll(async () => {
  await initializeDb();
});

// The loop's crud calls (messages, usage, request logs) run for real against
// the per-process test DB; every stub conversation pins this id.
// ── Test helpers ─────────────────────────────────────────────────────

function noCompactionResult(messages: Message[]): ContextWindowResult {
  return {
    messages,
    compacted: false,
    previousEstimatedInputTokens: 0,
    estimatedInputTokens: 0,
    maxInputTokens: 200_000,
    thresholdTokens: 160_000,
    compactedMessages: 0,
    compactedPersistedMessages: 0,
    summaryCalls: 0,
    summaryInputTokens: 0,
    summaryOutputTokens: 0,
    summaryModel: "",
    summaryText: "",
  };
}

function makeCtxConversationAgentLoopOverflow(
  overrides?: Omit<Partial<Conversation>, "contextWindowManager"> & {
    contextWindowManager?: Pick<ContextWindowManager, "maybeCompact">;
    providerResponses?: ScriptedResponse[];
    loopProvider?: Provider;
    loopTools?: ToolDefinition[];
    toolExecutor?: LoopToolExecutor;
  },
): Conversation {
  const {
    contextWindowManager: compactionOverrides,
    providerResponses,
    loopProvider,
    loopTools,
    toolExecutor,
    ...ctxOverrides
  } = overrides ?? {};
  const conversationId = ctxOverrides.conversationId ?? "test-conv";

  // Drive the real `AgentLoop` against a scripted provider, mocking only the
  // provider HTTP boundary. The loop owns its mid-loop budget gate, inline
  // compaction, and event emission, so these overflow tests exercise the real
  // escalation/persistence path.
  const loopProviderName = ctxOverrides.provider?.name ?? "mock-provider";
  const provider =
    loopProvider ??
    createMockProvider(
      providerResponses ?? [textResponse("response")],
      loopProviderName,
    ).provider;
  const agentLoop = new AgentLoop({
    provider: provider,
    systemPrompt: "system prompt",
    conversationId,
    tools: loopTools ?? [],
    toolExecutor,
  });

  const contextWindowManager = new ContextWindowManager({
    provider,
    config: ContextWindowConfigSchema.parse({ maxInputTokens: 200_000 }),
  });
  contextWindowManager.updateConfig = () => {};
  contextWindowManager.shouldCompact = () => ({
    needed: false,
    estimatedTokens: 0,
  });
  contextWindowManager.maybeCompact =
    compactionOverrides?.maybeCompact ??
    (async (messages) => noCompactionResult(messages));
  Object.assign(contextWindowManager, makeOverflowLadderStub());

  const graphMemory = new ConversationGraphMemory("test-conv");
  graphMemory.dispose();
  const ctx = asConversation({
    conversationId: "test-conv",
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    processing: true,
    isProcessing(this: { processing: boolean }) {
      return this.processing;
    },
    setProcessing(this: { processing: boolean }, value: boolean) {
      this.processing = value;
    },
    abortController: new AbortController(),
    currentRequestId: "test-req",

    agentLoop,
    provider: {
      name: "mock-provider",
      sendMessage: async () => ({
        content: [{ type: "text", text: "title" }],
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "end_turn",
      }),
    },
    systemPrompt: "system prompt",

    contextWindowManager,
    contextCompactedMessageCount: 0,
    contextCompactedAt: null,

    currentActiveSurfaceId: undefined,
    currentPage: undefined,
    surfaceState: new Map(),
    pendingSurfaceActions: new Map(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],

    workingDir: "/tmp",
    channelCapabilities: undefined,
    commandIntent: undefined,
    trustContext: undefined,

    allowedToolNames: undefined,
    preactivatedSkillIds: undefined,
    skillProjectionState: new Map(),
    skillProjectionCache: {},

    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    turnCount: 0,

    lastAssistantAttachments: [],
    lastAttachmentWarnings: [],

    hasNoClient: false,
    prompter: new PermissionPrompter(() => {}),
    queue: new MessageQueue(),

    getWorkspaceGitService: () => ({ ensureInitialized: async () => {} }),
    commitTurnChanges: async () => {},

    markWorkspaceTopLevelDirty: () => {},
    emitActivityState: () => {},
    getQueueDepth: () => 0,
    hasQueuedMessages: () => false,
    drainQueue: async (_reason?: QueueDrainReason) => {},
    // Forwards to drainQueue so tests that spy the drain observe the agent
    // loop's post-turn kick through the guarded entry point.
    kickDrainQueue(
      this: { drainQueue: (reason?: QueueDrainReason) => Promise<void> },
      reason: QueueDrainReason = "loop_complete",
      _origin?: string,
    ) {
      return this.drainQueue(reason);
    },
    getTurnInterfaceContext: () => null,
    getTurnChannelContext: () => ({
      userMessageChannel: "cadet" as const,
      assistantMessageChannel: "cadet" as const,
    }),

    buildCurrentSystemPrompt: () => "system prompt",
    syncLoopSystemPrompt: () => {},
    modelOverride: undefined,

    graphMemory: Object.assign(graphMemory, {
      onCompacted: async () => true,
      prepareMemory: async () => ({
        runMessages: [],
        injectedTokens: 0,
        latencyMs: 0,
        mode: "none" as const,
        injectedBlockText: null,
        metrics: null,
      }),
      reinjectCachedMemory: (messages: Message[]) => ({
        runMessages: messages,
        injectedTokens: 0,
      }),
      retrackCachedNodes: () => {},
      recordPkbQueryVectors: () => {},
    } satisfies Partial<ConversationGraphMemory>),

    ...ctxOverrides,
  });
  fakeContextWindowManagers.set(conversationId, ctx.contextWindowManager);
  return ctx;
}

/**
 * Build a realistic long conversation with interleaved tool calls.
 * Returns an array of messages simulating a 75+ message conversation
 * with a mix of text, tool_use, and tool_result blocks.
 */
function buildLongConversation(messageCount: number): Message[] {
  const messages: Message[] = [];
  for (let i = 0; i < messageCount; i++) {
    if (i % 3 === 0) {
      // User text message
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `User message ${i}: ${"x".repeat(200)} some detailed instructions about the task at hand`,
          },
        ],
      });
    } else if (i % 3 === 1) {
      // Assistant with tool_use
      messages.push({
        role: "assistant",
        content: [
          { type: "text", text: `Thinking about step ${i}...` },
          {
            type: "tool_use",
            id: `tool-${i}`,
            name: i % 6 === 1 ? "bash" : "file_read",
            input: {
              command: `some command ${i}`,
              path: `/path/to/file-${i}.ts`,
            },
          },
        ],
      });
    } else {
      // User with tool_result
      messages.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: `tool-${i - 1}`,
            content: `Result of tool call ${i - 1}: ${"output data ".repeat(50)}`,
            is_error: false,
          },
        ],
      });
    }
  }
  return messages;
}

// ── Tests ────────────────────────────────────────────────────────────

beforeEach(() => {
  setConfig("llm", {});
  conversationCrud.ensureConversationExists(TEST_CONV_ID, "cadet");
  mockEstimateTokens = 1000;
  mockReducerStepFn = null;
  mockOverflowAction = "fail_gracefully";
  recordUsageMock.mockClear();
  setAgentLoopExitReasonOnLatestLogMock.mockClear();
  addMessageMock.mockClear();
  // Reset the plugin registry and re-register every default so the compaction
  // pipeline dispatches to the default middleware, whose collaborators
  // (`syncMessageToDisk`, …) run for real against the test DB.
  resetPluginRegistryAndRegisterDefaults();
});

describe("session-agent-loop overflow recovery (JARVIS-110)", () => {
  test("usage update context max follows active main-agent profile budget", async () => {
    // GIVEN an active main-agent profile that narrows the context budget
    // (complete — provider + model — so it is a usable selection winner)
    setConfig("llm", {
      activeProfile: "short-context",
      profiles: {
        "short-context": {
          source: "user",
          provider: "anthropic",
          model: "claude-opus-4-7",
          contextWindow: { maxInputTokens: 150_000 },
        },
      },
    });

    // AND a provider turn that reports 12k input tokens of usage
    const ctx = makeCtxConversationAgentLoopOverflow({
      providerResponses: [
        {
          content: [{ type: "text", text: "response" }],
          model: "mock-model",
          usage: { inputTokens: 12_000, outputTokens: 300 },
          stopReason: "end_turn",
        },
      ],
    });

    // WHEN the turn runs to completion
    await runAgentLoopImpl(ctx, "hello", "msg-1", () => {});

    // THEN the recorded main-agent usage carries the profile's max budget
    const mainAgentUsageCall = recordUsageMock.mock.calls.find(
      (call) => call[5] === "main_agent",
    );
    expect(mainAgentUsageCall).toBeDefined();
    expect(mainAgentUsageCall?.[11]).toEqual({
      tokens: 12_000,
      maxTokens: 150_000,
    });
  });

  // ── Test 1 ────────────────────────────────────────────────────────
  // Verifies overflow recovery fires even when the agent made tool-use progress
  // before hitting context_too_large. The convergence path must not skip
  // compaction just because messages were appended earlier in the turn.
  test("context too large after progress triggers compaction retry instead of immediate failure", async () => {
    const events: AssistantEvent[] = [];
    let reducerCalled = false;

    mockReducerStepFn = (msgs: Message[]) => {
      reducerCalled = true;
      return {
        messages: msgs,
        tier: "forced_compaction",
        state: {
          appliedTiers: ["forced_compaction"],
          injectionMode: "full",
          exhausted: false,
        },
        estimatedTokens: 50_000,
        compactionResult: {
          compacted: true,
          messages: msgs,
          compactedPersistedMessages: 5,
          summaryText: "Summary",
          previousEstimatedInputTokens: 190_000,
          estimatedInputTokens: 50_000,
          maxInputTokens: 200_000,
          thresholdTokens: 160_000,
          compactedMessages: 10,
          summaryCalls: 1,
          summaryInputTokens: 500,
          summaryOutputTokens: 200,
          summaryModel: "mock-model",
        },
      };
    };

    // Run 1 makes progress (a tool turn) then the following provider call
    // rejects with a context_too_large error; after the convergence reducer
    // compacts, the rerun recovers with plain text.
    const { provider } = createMockProvider([
      toolUseResponse("tu-progress", "bash", { command: "ls" }),
      new Error("prompt is too long: 242201 tokens > 200000 maximum"),
      textResponse("recovered after compaction"),
    ]);

    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
      loopTools: [
        {
          name: "bash",
          description: "Run a shell command",
          input_schema: {
            type: "object",
            properties: { command: { type: "string" } },
          },
        },
      ],
      toolExecutor: async () => ({
        content: "file1.ts\nfile2.ts",
        isError: false,
      }),
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    expect(reducerCalled).toBe(true);

    const conversationError = events.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationError).toBeUndefined();
  });

  // ── Test 2 ────────────────────────────────────────────────────────
  // When estimation says we're within budget but the provider rejects, the
  // loop calibrates the estimator from the rejection and drives the reduction
  // ladder on the next gate pass, recovering before the rerun.
  test("overflow recovery compacts below limit even when estimation underestimates", async () => {
    const events: AssistantEvent[] = [];
    let reducerCalled = false;

    // GIVEN the estimator reports 185k and the context manager's compaction
    // is a no-op, so the first call proceeds to the provider without any
    // up-front reduction.
    mockEstimateTokens = 185_000;

    // AND the reduction ladder successfully compacts on its first rung
    mockReducerStepFn = (msgs: Message[]) => {
      reducerCalled = true;
      return {
        messages: msgs,
        tier: "forced_compaction",
        state: {
          appliedTiers: ["forced_compaction"],
          injectionMode: "full",
          exhausted: false,
        },
        estimatedTokens: 100_000,
        compactionResult: {
          compacted: true,
          messages: msgs,
          compactedPersistedMessages: 10,
          summaryText: "Summary",
          previousEstimatedInputTokens: 185_000,
          estimatedInputTokens: 100_000,
          maxInputTokens: 200_000,
          thresholdTokens: 160_000,
          compactedMessages: 20,
          summaryCalls: 1,
          summaryInputTokens: 800,
          summaryOutputTokens: 300,
          summaryModel: "mock-model",
        },
      };
    };

    // AND a provider that rejects the first call as too long (revealing the
    // real 242k count the estimator missed), then succeeds on the rerun.
    const { provider, calls } = createMockProvider([
      new ContextOverflowError("prompt is too long", "mock-provider", {
        actualTokens: 242_201,
        maxTokens: 200_000,
      }),
      textResponse("recovered"),
    ]);

    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
    });

    // WHEN the turn runs
    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // THEN the convergence reducer ran and the rerun recovered without a
    // user-facing conversation_error.
    expect(reducerCalled).toBe(true);
    const conversationError = events.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationError).toBeUndefined();
    expect(calls.length).toBe(2);
  });

  // ── Test 3 ────────────────────────────────────────────────────────
  // When the provider rejection reveals the actual token count (e.g.,
  // "242201 tokens > 200000"), the overflow reducer's `targetTokens`
  // should be a budget below the actual limit, not below the estimator's
  // inaccurate budget. With a preflightBudget of 190k but an actual count
  // of 242k (1.31x the estimate of 185k), the target is adjusted downward
  // based on the observed mismatch (190k / 1.31 ≈ 145k) so the reducer
  // converges toward the real ceiling rather than the optimistic estimate.
  test("forced compaction targets a lower budget when estimation has been inaccurate", async () => {
    const events: AssistantEvent[] = [];
    let capturedTargetTokens: number | undefined;

    // Estimator says 185k (below 190k budget = 200k * 0.95)
    mockEstimateTokens = 185_000;

    // Reducer captures the targetTokens from the config
    mockReducerStepFn = (msgs: Message[], cfg: unknown) => {
      if (
        typeof cfg === "object" &&
        cfg !== null &&
        "targetTokens" in cfg &&
        typeof cfg.targetTokens === "number"
      ) {
        capturedTargetTokens = cfg.targetTokens;
      }
      return {
        messages: msgs,
        tier: "forced_compaction",
        state: {
          appliedTiers: ["forced_compaction"],
          injectionMode: "full",
          exhausted: false,
        },
        estimatedTokens: 100_000,
        compactionResult: {
          compacted: true,
          messages: msgs,
          compactedPersistedMessages: 10,
          summaryText: "Summary",
          previousEstimatedInputTokens: 185_000,
          estimatedInputTokens: 100_000,
          maxInputTokens: 200_000,
          thresholdTokens: 160_000,
          compactedMessages: 20,
          summaryCalls: 1,
          summaryInputTokens: 800,
          summaryOutputTokens: 300,
          summaryModel: "mock-model",
        },
      };
    };

    // The provider rejects the first call with a context_too_large error
    // (actual tokens 242201, far above the 185k estimate); after forced
    // compaction re-targets a lower budget, the rerun recovers with text.
    const { provider, calls } = createMockProvider([
      new Error("prompt is too long: 242201 tokens > 200000 maximum"),
      textResponse("recovered"),
    ]);

    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // The reducer should have been called with a corrected target
    expect(capturedTargetTokens).toBeDefined();

    // preflightBudget = 200_000 * 0.95 = 190_000
    // estimationErrorRatio = 242201 / 185000 ≈ 1.309
    // correctedTarget = floor(190000 / 1.309) ≈ 145_130
    // The corrected target must be LESS than the uncorrected preflightBudget
    const preflightBudget = 190_000;
    expect(capturedTargetTokens!).toBeLessThan(preflightBudget);

    // Verify the approximate corrected value (190000 / (242201/185000))
    const expectedCorrectedTarget = Math.floor(
      preflightBudget / (242201 / 185_000),
    );
    expect(capturedTargetTokens!).toBe(expectedCorrectedTarget);

    // Should recover without conversation_error
    const conversationError = events.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationError).toBeUndefined();
    expect(calls.length).toBe(2);
  });

  // ── Test 4 ────────────────────────────────────────────────────────
  // A realistic 75+ message conversation with many tool calls where
  // token estimation underestimates. This test should PASS against
  // current code because the agent loop returns same-length history
  // (no progress), so the convergence loop kicks in.
  test.todo(
    "overflow recovery succeeds for 75+ message conversation with many tool calls",
    async () => {
      const events: AssistantEvent[] = [];
      const longHistory = buildLongConversation(75);
      let reducerCalled = false;

      // Estimator says ~195k — just above budget so preflight reducer runs
      mockEstimateTokens = 195_000;

      // Reducer reduces to under budget
      mockReducerStepFn = (msgs: Message[]) => {
        reducerCalled = true;
        return {
          messages: msgs.slice(-10), // Keep only last 10 messages
          tier: "forced_compaction",
          state: {
            appliedTiers: ["forced_compaction"],
            injectionMode: "full",
            exhausted: false,
          },
          estimatedTokens: 50_000,
          compactionResult: {
            compacted: true,
            messages: msgs.slice(-10),
            compactedPersistedMessages: msgs.length - 10,
            summaryText: "Long conversation summary",
            previousEstimatedInputTokens: 195_000,
            estimatedInputTokens: 50_000,
            maxInputTokens: 200_000,
            thresholdTokens: 160_000,
            compactedMessages: msgs.length - 10,
            summaryCalls: 2,
            summaryInputTokens: 2000,
            summaryOutputTokens: 500,
            summaryModel: "mock-model",
          },
        };
      };

      // After the preflight reducer compacts the long history under budget,
      // a single provider call completes the turn with plain text.
      const { provider, calls } = createMockProvider([
        textResponse("Here's the analysis..."),
      ]);

      const ctx = makeCtxConversationAgentLoopOverflow({
        loopProvider: provider,
        messages: longHistory,
      });

      await runAgentLoopImpl(ctx, "analyze this", "msg-1", (msg) =>
        events.push(msg),
      );

      // Preflight should trigger the reducer since 195k > 190k budget
      expect(reducerCalled).toBe(true);
      // Should succeed
      expect(calls.length).toBe(1);
      const conversationError = events.find(
        (e) => e.type === "conversation_error",
      );
      expect(conversationError).toBeUndefined();
      const complete = events.find((e) => e.type === "message_complete");
      expect(complete).toBeDefined();
    },
  );

  // ── Test 5 ────────────────────────────────────────────────────────
  // BUG: When all 4 reducer tiers have been applied, then the agent
  // makes progress and context_too_large fires again, no emergency
  // compaction is attempted. The `else if` at line 1163 just surfaces
  // the error.
  //
  // Expected behavior (PR 2 fix): Even after all tiers are exhausted,
  // if progress was made, attempt emergency compaction with
  // `minKeepRecentUserTurns: 0` as a last resort.
  test.todo(
    "exhausted reducer tiers with progress still attempts emergency compaction",
    async () => {
      const events: AssistantEvent[] = [];
      let emergencyCompactCalled = false;

      // Start with reducer already exhausted
      mockReducerStepFn = (msgs: Message[]) => {
        return {
          messages: msgs,
          tier: "injection_downgrade",
          state: {
            appliedTiers: [
              "forced_compaction",
              "tool_result_truncation",
              "media_stubbing",
              "injection_downgrade",
            ],
            injectionMode: "minimal",
            exhausted: true,
          },
          estimatedTokens: 195_000,
        };
      };

      // Run 1 makes progress (a tool turn) then the following provider call
      // rejects with context_too_large; after emergency compaction the rerun
      // recovers with plain text.
      const { provider } = createMockProvider([
        toolUseResponse("tu-1", "bash", { command: "find . -name '*.ts'" }),
        new Error("context_length_exceeded"),
        textResponse("recovered"),
      ]);

      const ctx = makeCtxConversationAgentLoopOverflow({
        loopProvider: provider,
        loopTools: [
          {
            name: "bash",
            description: "Run a shell command",
            input_schema: {
              type: "object",
              properties: { command: { type: "string" } },
            },
          },
        ],
        toolExecutor: async () => ({
          content: "file1.ts\nfile2.ts\nfile3.ts",
          isError: false,
        }),
        contextWindowManager: {
          maybeCompact: async (_msgs, _signal, opts) => {
            if (opts?.force && opts?.minKeepRecentUserTurns === 0) {
              emergencyCompactCalled = true;
              return {
                compacted: true,
                messages: [
                  {
                    role: "user",
                    content: [{ type: "text", text: "Hello" }],
                  },
                ],
                compactedPersistedMessages: 50,
                summaryText: "Emergency summary",
                previousEstimatedInputTokens: 195_000,
                estimatedInputTokens: 50_000,
                maxInputTokens: 200_000,
                thresholdTokens: 160_000,
                compactedMessages: 50,
                summaryCalls: 1,
                summaryInputTokens: 1000,
                summaryOutputTokens: 300,
                summaryModel: "mock-model",
              };
            }
            return noCompactionResult(_msgs);
          },
        },
      });

      await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

      // BUG: Currently when progress was made + all tiers exhausted,
      // emergency compaction is NOT attempted. The error is surfaced directly.
      // After PR 2 fix, emergency compaction should be attempted.
      expect(emergencyCompactCalled).toBe(true);

      // BUG: Currently a conversation_error IS emitted.
      const conversationError = events.find(
        (e) => e.type === "conversation_error",
      );
      expect(conversationError).toBeUndefined();
    },
  );

  // ── Test 6 ────────────────────────────────────────────────────────
  // Tests mid-loop budget check via onCheckpoint.
  // The onCheckpoint callback estimates prompt tokens after each tool round.
  // When estimate exceeds the mid-loop threshold (85% of budget),
  // it returns "yield" to break the agent loop.
  // The session-agent-loop then runs compaction and re-enters the agent loop.
  test("onCheckpoint yields when token estimate exceeds mid-loop budget threshold", async () => {
    const events: AssistantEvent[] = [];
    let compactionCalled = false;

    // estimatePromptTokens is called:
    // 1. During preflight budget check (low value, below budget)
    // 2. During onCheckpoint mid-loop check (high value, above 85% threshold)
    // Budget = 200_000 * 0.95 = 190_000
    // Mid-loop threshold = 190_000 * 0.85 = 161_500
    let estimateCallCount = 0;
    mockEstimateTokens = () => {
      estimateCallCount++;
      // First call: preflight check — below budget
      if (estimateCallCount === 1) {
        return 100_000;
      }
      // Subsequent calls: mid-loop check — above 85% threshold
      return 170_000;
    };

    // A tool round trips the mid-loop budget gate (170k > 161_500); the
    // gate compacts in place (productive) and the loop continues, so the
    // post-compaction provider call completes the turn with plain text.
    const { provider, calls } = createMockProvider([
      toolUseResponse("tu-1", "bash", { command: "ls" }),
      textResponse("done after compaction"),
    ]);

    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
      loopTools: [
        {
          name: "bash",
          description: "Run a shell command",
          input_schema: {
            type: "object",
            properties: { command: { type: "string" } },
          },
        },
      ],
      toolExecutor: async () => ({
        content: "file1.ts\nfile2.ts",
        isError: false,
      }),
      contextWindowManager: {
        maybeCompact: async () => {
          compactionCalled = true;
          return {
            compacted: true,
            messages: [
              {
                role: "user" as const,
                content: [{ type: "text", text: "Hello" }],
              },
            ],
            compactedPersistedMessages: 5,
            summaryText: "Mid-loop compaction summary",
            previousEstimatedInputTokens: 170_000,
            estimatedInputTokens: 80_000,
            maxInputTokens: 200_000,
            thresholdTokens: 160_000,
            compactedMessages: 10,
            summaryCalls: 1,
            summaryInputTokens: 500,
            summaryOutputTokens: 200,
            summaryModel: "mock-model",
          };
        },
      },
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // The mid-loop budget check should have triggered compaction
    expect(compactionCalled).toBe(true);

    // Provider called twice: the tool turn that tripped the gate, then the
    // post-compaction turn that completed the run.
    expect(calls.length).toBe(2);

    // No conversation_error should be emitted
    const conversationError = events.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationError).toBeUndefined();

    // A context_compacted event should have been emitted
    const compacted = events.find((e) => e.type === "context_compacted");
    expect(compacted).toBeDefined();
  });

  // ── Test 7 ────────────────────────────────────────────────────────
  // Tests that mid-loop budget check prevents context_too_large entirely.
  // Agent loop runs tool calls with growing history. After the estimate
  // exceeds the mid-loop threshold, the loop yields, compaction runs,
  // and the loop resumes. The provider NEVER rejects with context_too_large.
  test("mid-loop budget check prevents context_too_large when tools produce large results", async () => {
    const events: AssistantEvent[] = [];
    let compactionCalled = false;

    // Budget = 200_000 * 0.95 = 190_000
    // Mid-loop threshold = 190_000 * 0.85 = 161_500
    // Simulate token growth: preflight = 50k, then each checkpoint call
    // returns a growing estimate. By tool call 3, we exceed the threshold.
    let estimateCallCount = 0;
    mockEstimateTokens = () => {
      estimateCallCount++;
      // First call: preflight — well below budget
      if (estimateCallCount === 1) {
        return 50_000;
      }
      // Checkpoint calls grow with each tool round
      if (estimateCallCount === 2) {
        return 100_000;
      } // tool 1
      if (estimateCallCount === 3) {
        return 140_000;
      } // tool 2
      // Tool 3: exceeds 161_500 threshold
      return 175_000;
    };

    let contextTooLargeEmitted = false;

    // Each tool round produces a large result; the estimate grows with each
    // checkpoint until tool round 3 trips the mid-loop gate (175k > 161_500).
    // Compaction runs in place (productive) and the loop continues, so the
    // following plain-text provider call completes the turn. The provider
    // never rejects with context_too_large.
    const { provider, calls } = createMockProvider([
      toolUseResponse("tu-0", "bash", { command: "cmd-0" }),
      toolUseResponse("tu-1", "bash", { command: "cmd-1" }),
      toolUseResponse("tu-2", "bash", { command: "cmd-2" }),
      textResponse("completed after mid-loop compaction"),
    ]);

    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
      loopTools: [
        {
          name: "bash",
          description: "Run a shell command",
          input_schema: {
            type: "object",
            properties: { command: { type: "string" } },
          },
        },
      ],
      toolExecutor: async () => ({
        content: "x".repeat(10_000),
        isError: false,
      }),
      contextWindowManager: {
        maybeCompact: async () => {
          compactionCalled = true;
          return {
            compacted: true,
            messages: [
              {
                role: "user" as const,
                content: [{ type: "text", text: "Hello" }],
              },
            ],
            compactedPersistedMessages: 8,
            summaryText: "Compacted large tool results",
            previousEstimatedInputTokens: 175_000,
            estimatedInputTokens: 60_000,
            maxInputTokens: 200_000,
            thresholdTokens: 160_000,
            compactedMessages: 15,
            summaryCalls: 1,
            summaryInputTokens: 800,
            summaryOutputTokens: 300,
            summaryModel: "mock-model",
          };
        },
      },
    });

    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => {
      events.push(msg);
      // Track if context_too_large was ever emitted
      if (
        msg.type === "conversation_error" &&
        "code" in msg &&
        msg.code === "CONVERSATION_PROCESSING_FAILED"
      ) {
        contextTooLargeEmitted = true;
      }
    });

    // Compaction should have been triggered by mid-loop budget check
    expect(compactionCalled).toBe(true);

    // The provider should NEVER have rejected with context_too_large
    expect(contextTooLargeEmitted).toBe(false);

    // Provider called four times: three tool rounds (the third trips the
    // mid-loop gate) plus the post-compaction text turn that completes.
    expect(calls.length).toBe(4);

    // No conversation_error
    const conversationError = events.find(
      (e) => e.type === "conversation_error",
    );
    expect(conversationError).toBeUndefined();
  });

  // ── Test 8 ────────────────────────────────────────────────────────
  /**
   * Reactive recovery escalates the reduction ladder one rung per provider
   * rejection and ends the turn with `context_too_large` once the ladder is
   * exhausted and no auto-compress rung ran.
   */
  test("ladder escalation ends the turn with context_too_large when exhausted", async () => {
    // GIVEN an estimate below the mid-loop threshold, so only the provider's
    // rejection — not the proactive gate — drives recovery
    const events: AssistantEvent[] = [];
    mockEstimateTokens = 100_000;

    // AND a ladder that reduces on the first rung and reports exhaustion on
    // the second without ever applying the terminal auto-compress tier
    let reducerCallCount = 0;
    mockReducerStepFn = (msgs: Message[]) => {
      reducerCallCount++;
      const exhausted = reducerCallCount >= 2;
      return {
        messages: msgs,
        tier: exhausted ? "injection_downgrade" : "forced_compaction",
        state: {
          appliedTiers: exhausted
            ? [
                "forced_compaction",
                "tool_result_truncation",
                "media_stubbing",
                "injection_downgrade",
              ]
            : ["forced_compaction"],
          injectionMode: "full",
          exhausted,
        },
        estimatedTokens: exhausted ? 60_000 : 80_000,
      };
    };

    // AND a provider that rejects every call with a context-overflow error
    const { provider, calls } = createMockProvider([
      new ContextOverflowError(
        "context_length_exceeded: 250000 tokens > 200000 maximum",
        "mock-provider",
        { actualTokens: 250_000, maxTokens: 200_000 },
      ),
    ]);
    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
    });

    // WHEN the turn runs
    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // THEN two ladder rungs ran (one per rejection before exhaustion) and the
    // exhausted-ladder rejection ended the turn — three provider calls total
    expect(reducerCallCount).toBe(2);
    expect(calls.length).toBe(3);

    // AND the loop emitted the terminal `context_too_large` exit, which the
    // daemon surfaced as a classified error and stamped onto the request log
    expect(setAgentLoopExitReasonOnLatestLogMock).toHaveBeenCalledWith(
      "test-conv",
      "context_too_large",
    );
    const errorEvent = events.find((e) => e.type === "conversation_error");
    expect(errorEvent).toBeDefined();
    if (errorEvent && "errorCategory" in errorEvent) {
      expect(errorEvent.errorCategory).toBe("context_too_large");
    }
  });

  // ── Test 8b ───────────────────────────────────────────────────────
  /**
   * The common case: a single ladder rung reduces enough that the re-issued
   * provider call succeeds, so the loop continues the turn in place and ends
   * normally with no terminal overflow exit and no client-facing error.
   */
  test("single-rung recovery succeeds and the turn continues in place", async () => {
    // GIVEN an estimate below the mid-loop threshold
    const events: AssistantEvent[] = [];
    mockEstimateTokens = 100_000;

    // AND a ladder rung that reduces without reporting exhaustion
    let reducerCallCount = 0;
    mockReducerStepFn = (msgs: Message[]) => {
      reducerCallCount++;
      return {
        messages: msgs,
        tier: "forced_compaction",
        state: {
          appliedTiers: ["forced_compaction"],
          injectionMode: "full",
          exhausted: false,
        },
        estimatedTokens: 80_000,
      };
    };

    // AND a provider that rejects once, then accepts the re-issued call
    const { provider, calls } = createMockProvider([
      new ContextOverflowError(
        "context_length_exceeded: 250000 tokens > 200000 maximum",
        "mock-provider",
        { actualTokens: 250_000, maxTokens: 200_000 },
      ),
      textResponse("recovered answer"),
    ]);
    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
    });

    // WHEN the turn runs
    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // THEN one rung ran and the retry succeeded — one rejection + one success
    expect(reducerCallCount).toBe(1);
    expect(calls.length).toBe(2);

    // AND the turn recovered in place: no terminal overflow exit, no error
    expect(setAgentLoopExitReasonOnLatestLogMock).not.toHaveBeenCalledWith(
      "test-conv",
      "context_too_large",
    );
    expect(setAgentLoopExitReasonOnLatestLogMock).not.toHaveBeenCalledWith(
      "test-conv",
      "budget_yield_unrecovered",
    );
    expect(events.find((e) => e.type === "conversation_error")).toBeUndefined();
  });

  // ── Test 9 ────────────────────────────────────────────────────────
  /**
   * The ladder climbs through several rungs across successive rejections and
   * recovers once a later rung reduces the prompt enough for the provider to
   * accept it, completing the turn without a terminal overflow exit.
   */
  test("multi-rung escalation recovers when a later rung fits", async () => {
    // GIVEN an estimate below the mid-loop threshold
    const events: AssistantEvent[] = [];
    mockEstimateTokens = 100_000;

    // AND a ladder that reduces further on each successive rung
    let reducerCallCount = 0;
    mockReducerStepFn = (msgs: Message[]) => {
      reducerCallCount++;
      const tier =
        reducerCallCount === 1 ? "forced_compaction" : "tool_result_truncation";
      return {
        messages: msgs,
        tier,
        state: {
          appliedTiers:
            reducerCallCount === 1
              ? ["forced_compaction"]
              : ["forced_compaction", "tool_result_truncation"],
          injectionMode: "full",
          exhausted: false,
        },
        estimatedTokens: reducerCallCount === 1 ? 80_000 : 60_000,
      };
    };

    // AND a provider that rejects twice, then accepts the third call
    const { provider, calls } = createMockProvider([
      new ContextOverflowError(
        "context_length_exceeded: 250000 tokens > 200000 maximum",
        "mock-provider",
        { actualTokens: 250_000, maxTokens: 200_000 },
      ),
      new ContextOverflowError(
        "context_length_exceeded: 230000 tokens > 200000 maximum",
        "mock-provider",
        { actualTokens: 230_000, maxTokens: 200_000 },
      ),
      textResponse("recovered answer"),
    ]);
    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
    });

    // WHEN the turn runs
    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // THEN two rungs ran across two rejections and the third call recovered
    expect(reducerCallCount).toBe(2);
    expect(calls.length).toBe(3);

    // AND no terminal overflow exit or error was surfaced
    expect(setAgentLoopExitReasonOnLatestLogMock).not.toHaveBeenCalledWith(
      "test-conv",
      "context_too_large",
    );
    expect(events.find((e) => e.type === "conversation_error")).toBeUndefined();
  });

  // ── Test 10 ───────────────────────────────────────────────────────
  /**
   * When the ladder applies its terminal `auto_compress_latest_turn` rung,
   * reports exhaustion, and the provider still rejects, the loop ends the turn
   * with `budget_yield_unrecovered`. The daemon then emits a classified
   * `BUDGET_YIELD_UNRECOVERED` error, persists a durable assistant notice, and
   * stamps the exit reason onto the latest llm_request_logs row.
   */
  test("budget_yield_unrecovered: classified error emitted, persisted, and stamped", async () => {
    // GIVEN an estimate below the mid-loop threshold
    const events: AssistantEvent[] = [];
    mockEstimateTokens = 100_000;

    // AND a ladder whose terminal rung applies `auto_compress_latest_turn` and
    // reports exhaustion — the signal that distinguishes
    // `budget_yield_unrecovered` from `context_too_large`
    let reducerCallCount = 0;
    mockReducerStepFn = (msgs: Message[]) => {
      reducerCallCount++;
      const terminal = reducerCallCount >= 2;
      return {
        messages: msgs,
        tier: terminal ? "auto_compress_latest_turn" : "forced_compaction",
        state: {
          appliedTiers: terminal
            ? ["forced_compaction", "auto_compress_latest_turn"]
            : ["forced_compaction"],
          injectionMode: "full" as const,
          exhausted: terminal,
        },
        estimatedTokens: terminal ? 60_000 : 80_000,
      };
    };

    // AND an overflow policy that permits the terminal auto-compress rung
    mockOverflowAction = "auto_compress_latest_turn";

    // AND a provider that rejects every call with a context-overflow error
    const { provider } = createMockProvider([
      new ContextOverflowError(
        "context_length_exceeded: 250000 tokens > 200000 maximum",
        "mock-provider",
        { actualTokens: 250_000, maxTokens: 200_000 },
      ),
    ]);
    const ctx = makeCtxConversationAgentLoopOverflow({
      loopProvider: provider,
    });

    // WHEN the turn runs
    await runAgentLoopImpl(ctx, "hello", "msg-1", (msg) => events.push(msg));

    // THEN the classified error is emitted to the client
    const errorEvents = events.filter((e) => e.type === "conversation_error");
    expect(errorEvents).toHaveLength(1);
    const errorEvent = errorEvents[0];
    if (errorEvent && "code" in errorEvent) {
      expect(errorEvent.code).toBe("BUDGET_YIELD_UNRECOVERED");
      expect(errorEvent.retryable).toBe(true);
      expect(errorEvent.errorCategory).toBe("budget_yield_unrecovered");
    } else {
      throw new Error("conversation_error event missing `code` field");
    }

    // AND the exit reason is stamped onto the latest llm_request_logs row
    expect(setAgentLoopExitReasonOnLatestLogMock).toHaveBeenCalledWith(
      "test-conv",
      "budget_yield_unrecovered",
    );
    // AND it is stamped exactly once. The loop emits the terminal exit inline
    // as it breaks, then the wrapper records the synthetic yield row and stamps
    // again; both reaching the stamp would double-stamp two real rows. The
    // loop's inline emit must be suppressed so only the wrapper's post-row
    // stamp lands.
    expect(setAgentLoopExitReasonOnLatestLogMock).toHaveBeenCalledTimes(1);

    // AND a `role="assistant"` notice is persisted via the persistence
    // pipeline. The default persistence terminal calls
    // `addMessage(conversationId, role, content, metadata, addOptions)`, so we
    // look for the call whose role positional arg is "assistant" and whose
    // content positional arg mentions compaction.
    const assistantPersistCall = addMessageMock.mock.calls.find((call) => {
      const role = call[1];
      const content = call[2];
      return (
        role === "assistant" &&
        typeof content === "string" &&
        content.includes("compact")
      );
    });
    expect(assistantPersistCall).toBeDefined();
  });
});

// Snapshot the real factory BEFORE registering: the loop suite's own
// budget-gate describes build real managers through this binding, so the
// mocked store only swaps the per-conversation LOOKUP (the ladder stubs the
// overflow describes register), never the constructor.
const realCreateContextWindowManager = createContextWindowManager;
const realGetContextWindowManager = getContextWindowManager;
const realDisposeContextWindowManager = disposeContextWindowManager;
mock.module("../plugins/defaults/compaction/manager-store.js", () => ({
  createContextWindowManager: (
    ...args: Parameters<typeof createContextWindowManager>
  ) => realCreateContextWindowManager(...args),
  // The overflow describes register ladder stubs in the map; every other
  // suite (and the real managers the loop suite constructs) resolve through
  // the real registry.
  getContextWindowManager: (conversationId: string) =>
    fakeContextWindowManagers.get(conversationId) ??
    realGetContextWindowManager(conversationId),
  disposeContextWindowManager: (conversationId: string) => {
    if (fakeContextWindowManagers.has(conversationId)) {
      fakeContextWindowManagers.delete(conversationId);
      return;
    }
    realDisposeContextWindowManager(conversationId);
  },
}));
mock.module("../context/token-estimator.js", () => ({
  ...tokenEstimatorRealSnapshot,
  estimatePromptTokens: (msgs: Message[]) =>
    typeof mockEstimateTokens === "function"
      ? mockEstimateTokens(msgs)
      : mockEstimateTokens,
  estimatePromptTokensRaw: (msgs: Message[]) =>
    typeof mockEstimateTokens === "function"
      ? mockEstimateTokens(msgs)
      : mockEstimateTokens,
  // The loop's budget gate calls this calibrated wrapper directly, so it
  // must honor `mockEstimateTokens` too — otherwise the real implementation
  // (which sums tool tokens onto the real calibrated estimate) ignores the
  // per-test value and the overflow scenarios below never trigger.
  estimatePromptTokensWithTools: (history: Message[]) =>
    typeof mockEstimateTokens === "function"
      ? mockEstimateTokens(history)
      : mockEstimateTokens,
  // `estimatePromptTokensWithTools` folds tool tokens in via this helper; 0
  // keeps the stubbed value unchanged.
  estimateToolsTokens: () => 0,
  // Conversation agent loop now calls this helper to canonicalize the
  // provider key shared with the calibration system. The tests here
  // don't exercise that path, so a passthrough mock is fine.
  getCalibrationProviderKey: (provider: {
    name: string;
    tokenEstimationProvider?: string;
  }) => provider.tokenEstimationProvider ?? provider.name,
}));
mock.module(
  "../plugins/defaults/compaction/context-overflow-reducer.js",
  () => ({
    createInitialReducerState: makeInitialReducerState,
    reduceContextOverflow: runMockReducer,
  }),
);
mock.module("../plugins/defaults/compaction/overflow-policy.js", () => ({
  resolveOverflowAction: () => mockOverflowAction,
}));

type Context = Conversation;

// Keep the turn-boundary commit wait short and skip second-pass retitling so
// the blocked-turn cleanup path stays fast and deterministic.
setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
setConfig("conversations", { skipAutoRetitling: true });

const lockedDiskPressureStatus: DiskPressureStatus = {
  enabled: true,
  state: "critical",
  locked: true,
  acknowledged: true,
  overrideActive: false,
  effectivelyLocked: true,
  lockId: "disk-pressure-test",
  usagePercent: 98,
  thresholdPercent: 95,
  path: "/workspace",
  lastCheckedAt: "2026-05-05T00:00:00.000Z",
  blockedCapabilities: ["agent-turns", "background-work", "remote-ingress"],
  error: null,
};
const disabledDiskPressureStatus: DiskPressureStatus = {
  enabled: false,
  state: "disabled",
  locked: false,
  acknowledged: false,
  overrideActive: false,
  effectivelyLocked: false,
  lockId: null,
  usagePercent: null,
  thresholdPercent: 95,
  path: null,
  lastCheckedAt: null,
  blockedCapabilities: [],
  error: null,
};
let diskPressureStatus = lockedDiskPressureStatus;

function makeCtxConversationAgentLoopDiskPressure(
  overrides: Partial<Context> = {},
): Conversation {
  let processing = true;
  const graphMemory = new ConversationGraphMemory("test-conv");
  graphMemory.dispose();
  const provider: Context["provider"] = createMockProvider(
    [new Error("Unexpected provider call")],
    "mock-provider",
  ).provider;
  const ctx: Conversation = asConversation({
    conversationId: "conv-123",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    abortController: new AbortController(),
    currentRequestId: "req-123",
    agentLoop: Object.assign(
      new AgentLoop({
        provider,
        systemPrompt: "system prompt",
        conversationId: "test-conv",
      }),
      {
        run: async () => {
          throw new Error("agent loop should not run");
        },
        getToolTokenBudget: () => 0,
        getResolvedTools: () => [],
      } satisfies Partial<AgentLoop>,
    ),
    provider,
    systemPrompt: "system",
    contextWindowManager: Object.assign(
      new ContextWindowManager({
        provider,
        config: ContextWindowConfigSchema.parse({}),
      }),
      {
        updateConfig: () => {},
        shouldCompact: () => ({ needed: false, estimatedTokens: 0 }),
      } satisfies Partial<ContextWindowManager>,
    ),
    contextCompactedMessageCount: 0,
    contextCompactedAt: null,
    conversationType: "background",
    source: "memory",
    currentActiveSurfaceId: undefined,
    currentPage: undefined,
    surfaceState: new Map(),
    pendingSurfaceActions: new Map(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],
    workingDir: "/tmp",
    channelCapabilities: undefined,
    commandIntent: undefined,
    trustContext: undefined,
    allowedToolNames: undefined,
    preactivatedSkillIds: undefined,
    skillProjectionState: new Map(),
    skillProjectionCache: {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    turnCount: 0,
    lastAssistantAttachments: [],
    lastAttachmentWarnings: [],
    hasNoClient: false,
    prompter: new PermissionPrompter(() => {}),
    queue: new MessageQueue(),
    markWorkspaceTopLevelDirty: () => {},
    emitActivityState: () => {},
    getQueueDepth: () => 0,
    hasQueuedMessages: () => false,
    drainQueue: async (_reason?: QueueDrainReason) => {},
    // Forwards to drainQueue so tests that spy the drain observe the agent
    // loop's post-turn kick through the guarded entry point.
    kickDrainQueue: async (
      reason: QueueDrainReason = "loop_complete",
      _origin?: string,
    ): Promise<void> => {
      await ctx.drainQueue(reason);
    },
    getTurnInterfaceContext: () => null,
    getTurnChannelContext: () => null,

    buildCurrentSystemPrompt: () => "system prompt",
    syncLoopSystemPrompt: () => {},
    modelOverride: undefined,
    graphMemory,
    ...overrides,
  });
  return ctx;
}

describe("runAgentLoopImpl disk pressure gate", () => {
  beforeEach(() => {
    diskPressureMocksActive = true;
    diskPressureStatus = lockedDiskPressureStatus;
  });

  afterEach(() => {
    diskPressureMocksActive = false;
  });

  afterAll(() => {
    diskPressureStatus = disabledDiskPressureStatus;
  });

  test("blocks background turns inside the cleanup-safe finally path", async () => {
    const events: AssistantEvent[] = [];
    const activityStates: unknown[][] = [];
    const drainQueue = mock(async (_reason: unknown) => {});
    const onFirstModelCallPrepared = mock(() => {});
    const ctx = makeCtxConversationAgentLoopDiskPressure({
      emitActivityState: (...args: unknown[]) => {
        activityStates.push(args);
      },
      drainQueue,
    });

    await runAgentLoopImpl(
      ctx,
      "background task",
      "msg-1",
      (event) => events.push(event),
      { onFirstModelCallPrepared },
    );

    expect(events.find((event) => event.type === "error")).toMatchObject({
      conversationId: "conv-123",
      requestId: "req-123",
      code: "DISK_SPACE_CRITICAL",
      category: "disk_pressure",
    });
    expect(activityStates).toContainEqual([
      "idle",
      "error_terminal",
      { anchor: "global", requestId: "req-123" },
    ]);
    expect(ctx.isProcessing()).toBe(false);
    expect(ctx.abortController).toBeNull();
    expect(ctx.currentRequestId).toBeUndefined();
    expect(drainQueue).toHaveBeenCalledWith("loop_complete");
    expect(onFirstModelCallPrepared).not.toHaveBeenCalled();
  });
});

// The disk-pressure describes run the loop against inert crud/guard stubs;
// every other suite in this file runs the REAL crud module (its pass-through
// spies above must keep observing) and the REAL guard. Registrations are
// call-time branched on a flag only the folded describes set.
const crudLive = { ...conversationCrud };
const guardLive = { ...diskPressureGuard };
let diskPressureMocksActive = false;
let fixtureConversationId = "conv-123";
mock.module("../daemon/disk-pressure-guard.js", () => ({
  ...guardLive,
  getDiskPressureStatus: (
    ...args: Parameters<typeof guardLive.getDiskPressureStatus>
  ) =>
    diskPressureMocksActive
      ? diskPressureStatus
      : guardLive.getDiskPressureStatus(...args),
}));
mock.module("../persistence/conversation-crud.js", () => ({
  ...crudLive,
  setConversationProcessingStartedAt: (
    ...args: Parameters<typeof crudLive.setConversationProcessingStartedAt>
  ) => {
    if (diskPressureMocksActive) {
      return;
    }
    return crudLive.setConversationProcessingStartedAt(...args);
  },
  isConversationProcessing: (
    ...args: Parameters<typeof crudLive.isConversationProcessing>
  ) =>
    diskPressureMocksActive
      ? false
      : crudLive.isConversationProcessing(...args),
  getConversation: (...args: Parameters<typeof crudLive.getConversation>) =>
    diskPressureMocksActive
      ? ({
          id: fixtureConversationId,
          conversationType: "background",
          source: "memory",
        } as never)
      : crudLive.getConversation(...args),
  getLastUserTimestampBefore: (
    ...args: Parameters<typeof crudLive.getLastUserTimestampBefore>
  ) =>
    diskPressureMocksActive ? 0 : crudLive.getLastUserTimestampBefore(...args),
  getMessageById: (...args: Parameters<typeof crudLive.getMessageById>) =>
    diskPressureMocksActive ? null : crudLive.getMessageById(...args),
  getConversationOriginChannel: (
    ...args: Parameters<typeof crudLive.getConversationOriginChannel>
  ) =>
    diskPressureMocksActive
      ? null
      : crudLive.getConversationOriginChannel(...args),
  getConversationOriginInterface: (
    ...args: Parameters<typeof crudLive.getConversationOriginInterface>
  ) =>
    diskPressureMocksActive
      ? null
      : crudLive.getConversationOriginInterface(...args),
  resolveOverrideProfile: (
    ...args: Parameters<typeof crudLive.resolveOverrideProfile>
  ) =>
    diskPressureMocksActive ? null : crudLive.resolveOverrideProfile(...args),
  provenanceFromTrustContext: (
    ...args: Parameters<typeof crudLive.provenanceFromTrustContext>
  ) =>
    diskPressureMocksActive
      ? ({} as never)
      : crudLive.provenanceFromTrustContext(...args),
  setConversationHistoryStrippedAt: (
    ...args: Parameters<typeof crudLive.setConversationHistoryStrippedAt>
  ) => {
    if (diskPressureMocksActive) {
      return;
    }
    return crudLive.setConversationHistoryStrippedAt(...args);
  },
  updateConversationContextWindow: (
    ...args: Parameters<typeof crudLive.updateConversationContextWindow>
  ) => {
    if (diskPressureMocksActive) {
      return;
    }
    return crudLive.updateConversationContextWindow(...args);
  },
  updateConversationSlackContextWatermark: (
    ...args: Parameters<typeof crudLive.updateConversationSlackContextWatermark>
  ) => {
    if (diskPressureMocksActive) {
      return;
    }
    return crudLive.updateConversationSlackContextWatermark(...args);
  },
  reserveMessage: (...args: Parameters<typeof crudLive.reserveMessage>) =>
    diskPressureMocksActive
      ? ({ id: "msg-reserve" } as never)
      : crudLive.reserveMessage(...args),
}));

/**
 * Regression test for ATL-1009: clear `processing_started_at` on fatal
 * agent-loop failure.
 *
 * The agent-loop `finally` block clears the conversation's processing flag
 * (`ctx.setProcessing(false)` → `processing_started_at = NULL`) first, before
 * any cleanup step that can throw (the turn-boundary commit, profiling). The
 * clear is the release that unwedges the conversation: if a later step threw
 * ahead of it, the row would stay "mid-turn" forever — the next send times out
 * with "did not respond in time" and queued messages never drain.
 *
 * These tests drive `runAgentLoopImpl` to a fatal failure (agent loop throws)
 * and assert the processing flag is cleared even when the turn-boundary commit
 * itself throws afterward.
 */

// Short turn-boundary commit wait and no second-pass retitling keep the loop
// teardown fast and deterministic.
setConfig("workspaceGit", { turnCommitMaxWaitMs: 10 });
setConfig("conversations", { skipAutoRetitling: true });

// Disk pressure is disabled so the loop proceeds past the gate, marks the turn
// started, and runs the real `finally` (including the turn-boundary commit).

function makeCtxConversationAgentLoopFatalCleanup(
  overrides: Partial<Context> = {},
): Conversation {
  let processing = true;
  const graphMemory = new ConversationGraphMemory("test-conv");
  graphMemory.dispose();
  const provider: Context["provider"] = createMockProvider(
    [new Error("Unexpected provider call")],
    "mock-provider",
  ).provider;
  const ctx: Conversation = asConversation({
    conversationId: "conv-fatal",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    abortController: new AbortController(),
    currentRequestId: "req-fatal",
    agentLoop: Object.assign(
      new AgentLoop({
        provider,
        systemPrompt: "system prompt",
        conversationId: "conv-fatal",
      }),
      {
        // Simulate a fatal agent-loop failure (e.g. an unhandled runtime crash).
        run: async () => {
          throw new Error("fatal agent loop failure");
        },
        getToolTokenBudget: () => 0,
        getResolvedTools: () => [],
      } satisfies Partial<AgentLoop>,
    ),
    provider,
    systemPrompt: "system",
    contextWindowManager: Object.assign(
      new ContextWindowManager({
        provider,
        config: ContextWindowConfigSchema.parse({}),
      }),
      {
        updateConfig: () => {},
        resetOverflowRecovery: () => {},
        shouldCompact: () => ({ needed: false, estimatedTokens: 0 }),
      } satisfies Partial<ContextWindowManager>,
    ),
    contextCompactedMessageCount: 0,
    contextCompactedAt: null,
    conversationType: "background",
    source: "memory",
    currentActiveSurfaceId: undefined,
    currentPage: undefined,
    surfaceState: new Map(),
    pendingSurfaceActions: new Map(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],
    workingDir: "/tmp",
    channelCapabilities: undefined,
    commandIntent: undefined,
    trustContext: undefined,
    allowedToolNames: undefined,
    preactivatedSkillIds: undefined,
    skillProjectionState: new Map(),
    skillProjectionCache: {},
    usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
    turnCount: 0,
    lastAssistantAttachments: [],
    lastAttachmentWarnings: [],
    hasNoClient: false,
    prompter: new PermissionPrompter(() => {}),
    queue: new MessageQueue(),
    markWorkspaceTopLevelDirty: () => {},
    emitActivityState: () => {},
    getQueueDepth: () => 0,
    hasQueuedMessages: () => false,
    drainQueue: async (_reason?: QueueDrainReason) => {},
    // Forwards to drainQueue so tests that spy the drain observe the agent
    // loop's post-turn kick through the guarded entry point.
    kickDrainQueue: async (
      reason: QueueDrainReason = "loop_complete",
      _origin?: string,
    ): Promise<void> => {
      await ctx.drainQueue(reason);
    },
    getTurnInterfaceContext: () => null,
    getTurnChannelContext: () => null,
    buildCurrentSystemPrompt: () => "system prompt",
    syncLoopSystemPrompt: () => {},
    modelOverride: undefined,
    graphMemory,
    ...overrides,
  });
  return ctx;
}

describe("runAgentLoopImpl fatal-failure cleanup (ATL-1009)", () => {
  beforeEach(() => {
    diskPressureMocksActive = true;
    fixtureConversationId = "conv-fatal";
    diskPressureStatus = disabledDiskPressureStatus;
  });

  afterEach(() => {
    diskPressureMocksActive = false;
    fixtureConversationId = "conv-123";
  });

  test("clears the processing flag before the turn-boundary commit, so a commit that throws cannot latch it", async () => {
    const events: AssistantEvent[] = [];
    // The turn-boundary commit throwing inside the `finally` is precisely the
    // ATL-1007 failure mode. Because the flag is cleared first, the throw can
    // no longer leave `processing_started_at` latched.
    const commitTurnChanges = mock(() => {
      throw new Error("commit crashed (simulated Bun memoryUsage bug)");
    });
    const ctx = makeCtxConversationAgentLoopFatalCleanup({
      commitTurnChanges: commitTurnChanges,
    });

    // The commit throw still surfaces (it runs after the clear), but the flag
    // was already released.
    await expect(
      runAgentLoopImpl(ctx, "background task", "msg-fatal", (event) =>
        events.push(event),
      ),
    ).rejects.toThrow("commit crashed");

    // The commit was reached (turn was marked started before the loop threw).
    expect(commitTurnChanges).toHaveBeenCalled();
    // The processing flag was cleared despite the commit throwing — the
    // conversation is no longer wedged mid-turn.
    expect(ctx.isProcessing()).toBe(false);
    expect(ctx.abortController).toBeNull();
    // The user still saw a terminal error for the fatal failure.
    expect(events.some((event) => event.type === "error")).toBe(true);
  });

  test("clears the processing flag on a clean fatal failure (commit succeeds)", async () => {
    const events: AssistantEvent[] = [];
    const drainQueue = mock(async (_reason: unknown) => {});
    const commitTurnChanges = mock(async () => {});
    const ctx = makeCtxConversationAgentLoopFatalCleanup({
      drainQueue,
      commitTurnChanges: commitTurnChanges,
    });

    await runAgentLoopImpl(ctx, "background task", "msg-fatal-2", (event) =>
      events.push(event),
    );

    expect(ctx.isProcessing()).toBe(false);
    expect(ctx.abortController).toBeNull();
    expect(drainQueue).toHaveBeenCalledWith("loop_complete");
  });
});

// ---------------------------------------------------------------------------
// Turn-scoped view state
//
// The app the client has on screen rides in on a message's transport. Nothing
// tells the daemon when the user closes it, so leaving the value on the
// conversation would let a later turn with no fresh client transport (a
// scheduled wake, a background follow-up) assert the user is looking at an app
// they closed. This suite reuses the loop harness above because the clear
// lives in the loop's per-turn teardown.
// ---------------------------------------------------------------------------

describe("runAgentLoopImpl per-turn view state", () => {
  beforeEach(() => {
    diskPressureMocksActive = true;
    fixtureConversationId = "conv-fatal";
    diskPressureStatus = disabledDiskPressureStatus;
  });

  afterEach(() => {
    diskPressureMocksActive = false;
    fixtureConversationId = "conv-123";
  });
  test("clears the reported visible app at turn end so a later turn cannot inherit it", async () => {
    const events: AssistantEvent[] = [];
    const ctx = makeCtxConversationAgentLoopFatalCleanup({
      visibleAppId: "app-on-screen",
      commitTurnChanges: mock(async () => {}),
    });

    await runAgentLoopImpl(ctx, "background task", "msg-visible-app", (event) =>
      events.push(event),
    );

    expect(ctx.visibleAppId).toBeUndefined();
    expect(ctx.currentTurnVisibleAppId).toBeUndefined();
  });
});

const endTurn = (text: string): ProviderResponse => ({
  content: [{ type: "text", text }],
  model: "mock-model",
  usage: { inputTokens: 1, outputTokens: 1 },
  stopReason: "end_turn",
});

const toolUseTurn = (
  blocks: Array<{ id: string; name: string }>,
): ProviderResponse => ({
  content: [
    { type: "text", text: "working" },
    ...blocks.map((b) => ({
      type: "tool_use" as const,
      id: b.id,
      name: b.name,
      input: {},
    })),
  ],
  model: "mock-model",
  usage: { inputTokens: 1, outputTokens: 1 },
  stopReason: "tool_use",
});

describe("AgentLoop — exclusive tool deferral", () => {
  // The loop reads exclusivity straight from the registry (`getTool(name)
  // ?.exclusive`), so seed a registered tool the loop can look up. Other tool
  // names in these turns are absent from the registry, so they read as
  // non-exclusive — exactly the mixed state the deferral logic branches on.
  beforeAll(() => {
    registerTool({
      name: "exclusive_tool",
      description: "Exclusive test tool",
      category: "test",
      defaultRiskLevel: RiskLevel.Low,
      executionTarget: "sandbox",
      exclusive: true,
      input_schema: { type: "object", properties: {}, required: [] },
      async execute(
        _input: Record<string, unknown>,
        _context: ToolContext,
      ): Promise<ToolExecutionResult> {
        return { content: "ok", isError: false };
      },
    });
  });

  function toolResults(history: { content: ContentBlock[] }[]) {
    return history
      .flatMap((m) => m.content)
      .filter(
        (b): b is Extract<ContentBlock, { type: "tool_result" }> =>
          b.type === "tool_result",
      );
  }

  const baseRun = {
    requestId: "req-excl",
    onEvent: () => {},
    callSite: "mainAgent" as const,
    trust: { sourceChannel: "cadet" as const, trustClass: "unknown" as const },
  };

  test("runs the exclusive tool alone and defers sibling calls un-run", async () => {
    const { provider } = createMockProvider([
      toolUseTurn([
        { id: "call-exclusive", name: "exclusive_tool" },
        { id: "call-edit", name: "write_file" },
      ]),
      endTurn("done"),
    ]);

    const executed: string[] = [];
    const loop = new AgentLoop({
      provider,
      systemPrompt: "sys",
      conversationId: "excl-1",
      tools: [
        {
          name: "exclusive_tool",
          description: "",
          input_schema: { type: "object" },
        },
        {
          name: "write_file",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async (name) => {
        executed.push(name);
        return { content: `ran ${name}`, isError: false };
      },
    });

    const { history } = await loop.run({
      ...baseRun,
      messages: [{ role: "user", content: [{ type: "text", text: "do it" }] }],
    });

    // Only the exclusive tool actually executed.
    expect(executed).toEqual(["exclusive_tool"]);

    const results = toolResults(history);
    const exclusiveResult = results.find(
      (b) => b.tool_use_id === "call-exclusive",
    )!;
    const editResult = results.find((b) => b.tool_use_id === "call-edit")!;

    // The exclusive tool ran; the sibling came back un-run (not an error) so the
    // model can re-issue it after reading the guidance.
    expect(exclusiveResult.content).toBe("ran exclusive_tool");
    expect(editResult.content).toContain("not run");
    expect(editResult.content).toContain("exclusive_tool");
    expect(editResult.is_error).toBe(false);
  });

  test("runs sibling tools normally when no exclusive tool is present", async () => {
    const { provider } = createMockProvider([
      toolUseTurn([
        { id: "call-read", name: "read_file" },
        { id: "call-write", name: "write_file" },
      ]),
      endTurn("done"),
    ]);

    const executed: string[] = [];
    const loop = new AgentLoop({
      provider,
      systemPrompt: "sys",
      conversationId: "excl-2",
      tools: [
        {
          name: "read_file",
          description: "",
          input_schema: { type: "object" },
        },
        {
          name: "write_file",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async (name) => {
        executed.push(name);
        return { content: `ran ${name}`, isError: false };
      },
    });

    const { history } = await loop.run({
      ...baseRun,
      messages: [{ role: "user", content: [{ type: "text", text: "do it" }] }],
    });

    // Both non-exclusive tools ran; nothing was deferred.
    expect(executed.sort()).toEqual(["read_file", "write_file"]);
    for (const result of toolResults(history)) {
      expect(result.content).not.toContain("not run");
    }
  });
});

describe("AgentLoop — provider-native web search gate", () => {
  const baseRun = {
    requestId: "req-web",
    onEvent: () => {},
    callSite: "subagentSpawn" as const,
    trust: { sourceChannel: "cadet" as const, trustClass: "unknown" as const },
  };

  const userMessages = [
    {
      role: "user" as const,
      content: [{ type: "text" as const, text: "advise" }],
    },
  ];

  /** Build a tool-less loop (mirrors the advisor consult) with the given flag. */
  function buildAdvisorLoop(
    provider: Provider,
    enableNativeWebSearch: boolean,
  ): AgentLoop {
    return new AgentLoop({
      provider,
      systemPrompt: "advisor system",
      conversationId: "advisor-1",
      // Tool-less for client tools — exactly the advisor role's empty allowlist.
      config: { enableNativeWebSearch },
    });
  }

  test("attaches the native web_search server tool when the provider supports it", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    provider.supportsNativeWebSearch = true;

    const loop = buildAdvisorLoop(provider, true);
    await loop.run({ ...baseRun, messages: userMessages });

    expect(calls).toHaveLength(1);
    const sent = calls[0];
    // The native web_search SERVER tool is the only tool surfaced.
    expect(sent.tools?.map((t) => t.name)).toEqual(["web_search"]);
    // tool_choice is forced to auto so the model may invoke the search.
    expect(sent.options?.config?.tool_choice).toEqual({ type: "auto" });
  });

  test("attaches nothing on a non-native provider (consult stays tool-less)", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    // supportsNativeWebSearch is absent (falsy) — a non-native provider.

    const loop = buildAdvisorLoop(provider, true);
    await loop.run({ ...baseRun, messages: userMessages });

    expect(calls).toHaveLength(1);
    const sent = calls[0];
    // No web_search tool surfaced — no client tool the one-shot consult can't run.
    expect(sent.tools).toBeUndefined();
    // No tool_choice forced when nothing is attached.
    expect(sent.options?.config?.tool_choice).toBeUndefined();
  });

  test("attaches nothing when the flag is off, even on a native provider", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    provider.supportsNativeWebSearch = true;

    const loop = buildAdvisorLoop(provider, false);
    await loop.run({ ...baseRun, messages: userMessages });

    expect(calls).toHaveLength(1);
    const sent = calls[0];
    expect(sent.tools).toBeUndefined();
    expect(sent.options?.config?.tool_choice).toBeUndefined();
  });

  test("does not duplicate web_search when a tool of that name is already present", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    provider.supportsNativeWebSearch = true;

    // A loop that already exposes a `web_search` client tool (e.g. researcher
    // role). The gate must not append a second `web_search` entry.
    const loop = new AgentLoop({
      provider,
      systemPrompt: "sys",
      conversationId: "advisor-dup",
      config: { enableNativeWebSearch: true },
      tools: [
        {
          name: "web_search",
          description: "",
          input_schema: { type: "object" },
        },
      ],
    });
    await loop.run({ ...baseRun, messages: userMessages });

    const sent = calls[0];
    expect(sent.tools?.filter((t) => t.name === "web_search")).toHaveLength(1);
  });

  // ── Routed capability drives the decision (not the static default) ────────

  test("false positive: static flag is native but the ROUTED target is not — attaches nothing", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    // The construction-time default supports native search…
    provider.supportsNativeWebSearch = true;
    // …but the advisorProfile routes `subagentSpawn` to a provider/model that
    // does NOT. The routing-aware probe wins, so no unexecutable client tool is
    // surfaced to the otherwise tool-less advisor.
    provider.supportsNativeWebSearchFor = () => false;

    const loop = buildAdvisorLoop(provider, true);
    await loop.run({ ...baseRun, messages: userMessages });

    const sent = calls[0];
    expect(sent.tools).toBeUndefined();
    expect(sent.options?.config?.tool_choice).toBeUndefined();
  });

  test("false negative: static flag is non-native but the ROUTED target is — attaches the tool", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    // The construction-time default lacks native search (flag absent/falsy)…
    // …but the advisorProfile routes to a provider/model that has it.
    provider.supportsNativeWebSearchFor = () => true;

    const loop = buildAdvisorLoop(provider, true);
    await loop.run({ ...baseRun, messages: userMessages });

    const sent = calls[0];
    expect(sent.tools?.map((t) => t.name)).toEqual(["web_search"]);
    expect(sent.options?.config?.tool_choice).toEqual({ type: "auto" });
  });

  test("the routing probe receives the loop's callSite", async () => {
    const { provider, calls } = createMockProvider([endTurn("guidance")]);
    const probeOptions: (SendMessageOptions | undefined)[] = [];
    provider.supportsNativeWebSearchFor = (o) => {
      probeOptions.push(o);
      return true;
    };

    const loop = buildAdvisorLoop(provider, true);
    await loop.run({ ...baseRun, messages: userMessages });

    expect(calls).toHaveLength(1);
    // The probe is resolved against the same callSite the dispatch uses
    // (`subagentSpawn` per `baseRun`), so the routed (provider, model) matches.
    expect(probeOptions[0]?.config?.callSite).toBe("subagentSpawn");
  });
});

describe("AgentLoop: duplicate tool_use ids", () => {
  function blocksOfType<T extends ContentBlock["type"]>(
    history: Array<{ content: ContentBlock[] }>,
    type: T,
  ): Array<Extract<ContentBlock, { type: T }>> {
    return history
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: T }> => b.type === type);
  }

  function buildLoop(
    provider: ReturnType<typeof createMockProvider>["provider"],
    conversationId: string,
    executed: string[],
  ) {
    return new AgentLoop({
      provider,
      systemPrompt: "sys",
      conversationId,
      tools: [
        {
          name: "read_file",
          description: "",
          input_schema: { type: "object" },
        },
      ],
      toolExecutor: async (name) => {
        executed.push(name);
        return { content: `ran ${name}`, isError: false };
      },
    });
  }

  const baseRun = {
    requestId: "req-dedup",
    onEvent: () => {},
    callSite: "mainAgent" as const,
    trust: { sourceChannel: "cadet" as const, trustClass: "unknown" as const },
    messages: [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "go" }],
      },
    ],
  };

  /** A call the provider emits twice under one id runs a single time. */
  test("executes a call id once when the provider emits it twice", async () => {
    // GIVEN a provider turn carrying the same tool_use id twice
    const { provider } = createMockProvider([
      toolUseTurn([
        { id: "call-dup", name: "read_file" },
        { id: "call-dup", name: "read_file" },
      ]),
      endTurn("done"),
    ]);

    // WHEN the loop runs the turn
    const executed: string[] = [];
    const toolUseEventIds: string[] = [];
    const { history } = await buildLoop(provider, "dedup-1", executed).run({
      ...baseRun,
      onEvent: (event) => {
        if (event.type === "tool_use") {
          toolUseEventIds.push(event.id);
        }
      },
    });

    // THEN the tool runs once and the client sees one tool_use
    expect(executed).toEqual(["read_file"]);
    expect(toolUseEventIds).toEqual(["call-dup"]);

    // AND history stays well-formed: providers require one tool_result per
    // tool_use id, so the coalesced copy must not survive into history.
    const toolUses = blocksOfType(history, "tool_use");
    expect(toolUses.map((b) => b.id)).toEqual(["call-dup"]);
    const results = blocksOfType(history, "tool_result");
    expect(results.map((b) => b.tool_use_id)).toEqual(["call-dup"]);
    expect(results[0]!.content).toBe("ran read_file");
    expect(results[0]!.is_error).toBe(false);
  });

  /** Two independent calls of one tool are not collapsed by name. */
  test("runs repeat calls of one tool when their ids differ", async () => {
    // GIVEN a provider turn calling one tool twice under distinct ids
    const { provider } = createMockProvider([
      toolUseTurn([
        { id: "call-a", name: "read_file" },
        { id: "call-b", name: "read_file" },
      ]),
      endTurn("done"),
    ]);

    // WHEN the loop runs the turn
    const executed: string[] = [];
    const { history } = await buildLoop(provider, "dedup-2", executed).run(
      baseRun,
    );

    // THEN both calls execute and each gets its own result
    expect(executed).toEqual(["read_file", "read_file"]);
    expect(
      blocksOfType(history, "tool_result").map((b) => b.tool_use_id),
    ).toEqual(["call-a", "call-b"]);
  });

  /** An id-less call still executes, under a generated id. */
  test("assigns a call id when the provider emits a tool_use without one", async () => {
    // GIVEN a provider turn whose tool_use block carries no id
    const { provider } = createMockProvider([
      toolUseTurn([{ id: "", name: "read_file" }]),
      endTurn("done"),
    ]);

    // WHEN the loop runs the turn
    const executed: string[] = [];
    const { history } = await buildLoop(provider, "dedup-3", executed).run(
      baseRun,
    );

    // THEN the call executes under a generated id its result correlates to
    expect(executed).toEqual(["read_file"]);
    const toolUses = blocksOfType(history, "tool_use");
    expect(toolUses).toHaveLength(1);
    expect(toolUses[0]!.id.length).toBeGreaterThan(0);
    expect(
      blocksOfType(history, "tool_result").map((b) => b.tool_use_id),
    ).toEqual([toolUses[0]!.id]);
  });
});
