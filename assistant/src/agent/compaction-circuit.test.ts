/**
 * Tests for the `CompactionCircuit` class.
 *
 * The breaker logic lives as direct methods on the per-conversation
 * `CompactionCircuit` state container (`agent/compaction-circuit.ts`). These
 * tests assert the threshold (3 consecutive failures) and cooldown (1 hour)
 * exactly match the user-visible behavior:
 *   (a) counter increments on each failure outcome
 *   (b) circuit opens after exactly 3 consecutive failures
 *   (c) successful compaction resets counter and clears the circuit
 *   (d) isOpen() reflects state and cooldown expiry
 *   (e) circuit re-opens after cooldown expiry when 3 more failures
 *       accumulate (guards the stale-timestamp regression)
 *   (f) isOpen() is query-only and never mutates the counter
 *   (g) open→closed transition emits `compaction_circuit_closed` exactly once
 *   (h) closed→closed transition emits nothing
 */

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mock } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import type { ConfirmationStateChangedEvent } from "../api/events/confirmation-state-changed.js";
import type { AssistantEvent } from "../api/index.js";
import { Conversation } from "../daemon/conversation.js";
import { computeSummaryQualitySignals } from "../daemon/conversation-agent-loop.js";
import type { ContextWindowResult } from "../plugins/defaults/compaction/window-manager.js";
import type { CompactionCircuitEvent } from "../plugins/types.js";
import type { Message, ProviderResponse } from "../providers/types.js";
import type { ConfirmationDetails } from "../runtime/pending-interactions.js";
import * as pendingInteractions from "../runtime/pending-interactions.js";
import {
  COMPACTION_CIRCUIT_COOLDOWN_MS,
  COMPACTION_CIRCUIT_FAILURE_THRESHOLD,
  CompactionCircuit,
} from "./compaction-circuit.js";
import type { AgentEvent } from "./loop.js";

// ─── Fixtures ───────────────────────────────────────────────────────────────

const CONVERSATION_ID = "conv-breaker-test";

function collectEvents(): {
  events: CompactionCircuitEvent[];
  onEvent: (msg: CompactionCircuitEvent) => void;
} {
  const events: CompactionCircuitEvent[] = [];
  return { events, onEvent: (msg) => events.push(msg) };
}

describe("CompactionCircuit", () => {
  beforeAll(() => {
    persistenceMocksActive = true;
  });

  afterAll(() => {
    persistenceMocksActive = false;
  });
  let originalDateNow: () => number;

  beforeEach(() => {
    originalDateNow = Date.now;
  });

  afterEach(() => {
    Date.now = originalDateNow;
  });

  test("threshold and cooldown constants match the user-visible contract", () => {
    expect(COMPACTION_CIRCUIT_FAILURE_THRESHOLD).toBe(3);
    expect(COMPACTION_CIRCUIT_COOLDOWN_MS).toBe(60 * 60 * 1000);
  });

  test("(a) counter increments on each failure outcome", async () => {
    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent, events } = collectEvents();

    await circuit.recordOutcome(true, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(1);
    expect(circuit.compactionCircuitOpenUntil).toBeNull();
    expect(events).toHaveLength(0);

    await circuit.recordOutcome(true, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(2);
    expect(circuit.compactionCircuitOpenUntil).toBeNull();
    expect(events).toHaveLength(0);
  });

  test("(b) circuit opens after exactly 3 consecutive failures", async () => {
    const fixedNow = 1_700_000_000_000;
    Date.now = () => fixedNow;

    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent, events } = collectEvents();

    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    // Two failures — circuit still closed.
    expect(circuit.compactionCircuitOpenUntil).toBeNull();
    expect(events).toHaveLength(0);

    await circuit.recordOutcome(true, onEvent);
    // Third failure — circuit trips and fires the event exactly once.
    expect(circuit.consecutiveCompactionFailures).toBe(3);
    expect(circuit.compactionCircuitOpenUntil).toBe(fixedNow + 60 * 60 * 1000);
    expect(await circuit.isOpen()).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "compaction_circuit_open",
      conversationId: CONVERSATION_ID,
      reason: "3_consecutive_failures",
      openUntil: fixedNow + 60 * 60 * 1000,
    });

    // Further failures do not re-fire the event while the circuit is open.
    await circuit.recordOutcome(true, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(4);
    expect(events).toHaveLength(1);
  });

  test("(c) successful outcome resets counter and clears circuit", async () => {
    const fixedNow = 1_700_000_000_000;
    Date.now = () => fixedNow;

    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent } = collectEvents();

    // Trip the breaker.
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    expect(circuit.compactionCircuitOpenUntil).not.toBeNull();

    // Success resets state.
    await circuit.recordOutcome(false, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(0);
    expect(circuit.compactionCircuitOpenUntil).toBeNull();
  });

  test("(d) isOpen() reflects state and expiry", async () => {
    const fixedNow = 1_700_000_000_000;
    Date.now = () => fixedNow;

    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent } = collectEvents();

    // Fresh state: closed.
    expect(await circuit.isOpen()).toBe(false);

    // Trip the breaker.
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);

    // While open.
    expect(await circuit.isOpen()).toBe(true);

    // After cooldown expires the breaker reports closed again, even without
    // an explicit reset — the open-until timestamp is the only source of
    // truth for the gate.
    Date.now = () => fixedNow + 60 * 60 * 1000 + 1;
    expect(await circuit.isOpen()).toBe(false);
  });

  test("(e) circuit re-opens after cooldown expiry when 3 more failures accumulate", async () => {
    // Regression: opening the breaker a second time must not require
    // `compactionCircuitOpenUntil === null`. Once a cooldown expires, the
    // gate correctly reports "closed" but a stale past-timestamp stays on the
    // state, so the next 3-strike window must still trip a new cooldown. Any
    // expired timestamp is treated the same as null.
    const t0 = 1_700_000_000_000;
    Date.now = () => t0;

    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent, events } = collectEvents();

    // Trip the breaker the first time.
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    expect(circuit.compactionCircuitOpenUntil).toBe(t0 + 60 * 60 * 1000);
    expect(events).toHaveLength(1);

    // Advance past the cooldown window. Reset the counter — in production this
    // happens when a subsequent `maybeCompact` call succeeds after the
    // cooldown elapses, but the bug manifests even when the counter is reset:
    // the stale `compactionCircuitOpenUntil` is what breaks re-opening.
    const t1 = t0 + 60 * 60 * 1000 + 1;
    Date.now = () => t1;
    expect(await circuit.isOpen()).toBe(false);
    circuit.consecutiveCompactionFailures = 0;
    // `compactionCircuitOpenUntil` is deliberately left as the old timestamp
    // to reproduce the bug condition.
    expect(circuit.compactionCircuitOpenUntil).toBe(t0 + 60 * 60 * 1000);

    // Three more failures must trip a fresh cooldown even though the old
    // timestamp is still set.
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(3);
    expect(circuit.compactionCircuitOpenUntil).toBe(t1 + 60 * 60 * 1000);
    expect(events).toHaveLength(2);
    expect(events[1]).toEqual({
      type: "compaction_circuit_open",
      conversationId: CONVERSATION_ID,
      reason: "3_consecutive_failures",
      openUntil: t1 + 60 * 60 * 1000,
    });
  });

  test("(f) isOpen() is query-only and never mutates the counter", async () => {
    // `maybeCompact()` early-return paths skip `recordOutcome` entirely and
    // only gate on `isOpen()`. The query must never touch the 3-strike
    // counter so those early returns can't silently reset it.
    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent } = collectEvents();

    await circuit.recordOutcome(true, onEvent);
    await circuit.recordOutcome(true, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(2);

    // Query-only — must NOT touch the counter.
    expect(await circuit.isOpen()).toBe(false);
    expect(circuit.consecutiveCompactionFailures).toBe(2);

    // A third real failure then trips the breaker as expected.
    await circuit.recordOutcome(true, onEvent);
    expect(circuit.consecutiveCompactionFailures).toBe(3);
    expect(circuit.compactionCircuitOpenUntil).not.toBeNull();
  });

  test("(g) open→closed transition emits compaction_circuit_closed exactly once", async () => {
    // Regression: the reset branch must notify the client on open→closed.
    // Otherwise the Swift banner set from `compaction_circuit_open` stays
    // visible until the original `openUntil` deadline (up to 1h),
    // misrepresenting the live state.
    const fixedNow = 1_700_000_000_000;
    Date.now = () => fixedNow;

    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent, events } = collectEvents();

    // Force the circuit into the open state directly — the emitted-event
    // transition logic is what we're testing, not the tripping path.
    circuit.compactionCircuitOpenUntil = fixedNow + 60 * 60 * 1000;
    circuit.consecutiveCompactionFailures = 3;

    await circuit.recordOutcome(false, onEvent);

    expect(circuit.consecutiveCompactionFailures).toBe(0);
    expect(circuit.compactionCircuitOpenUntil).toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      type: "compaction_circuit_closed",
      conversationId: CONVERSATION_ID,
    });
  });

  test("(h) successful outcome against an already-closed circuit emits no event", async () => {
    // Emitting `compaction_circuit_closed` on every successful compaction
    // would spam the client (the breaker is closed in the common case).
    // Only the open→closed transition is meaningful.
    const circuit = new CompactionCircuit(CONVERSATION_ID);
    const { onEvent, events } = collectEvents();

    expect(circuit.compactionCircuitOpenUntil).toBeNull();
    await circuit.recordOutcome(false, onEvent);
    expect(circuit.compactionCircuitOpenUntil).toBeNull();
    expect(events).toHaveLength(0);

    // A second successful outcome while still closed — still no event.
    await circuit.recordOutcome(false, onEvent);
    expect(events).toHaveLength(0);
  });
});

/**
 * Tests for compaction event emission.
 *
 * Verifies that forceCompact() emits a `context_compacted` event (carrying
 * the fresh `estimatedInputTokens` / `maxInputTokens`) after a successful
 * compaction, so the UI indicator refreshes without waiting for the next full
 * turn. The `context_compacted` event is the single source of truth for the
 * indicator — the paired `usage_update` intentionally omits
 * `contextWindowTokens` to avoid a redundant SwiftUI invalidation.
 *
 * Also covers the `context_window_usage` push, which carries the provider
 * tokenizer's post-compaction count so the web indicator matches the numbers
 * on the `/compact` result card.
 */

// ---------------------------------------------------------------------------
// Mocks — must precede Conversation import
// ---------------------------------------------------------------------------

// Seed the real workspace config with the non-default values these tests
// depend on instead of mocking the loader.
setConfig("llm", {
  profiles: {
    // Disable the catalog default so resolution lands on llm.default.
    balanced: { source: "cloud", status: "disabled" },
    "cost-optimized": { source: "cloud", status: "disabled" },
  },
  callSites: {
    // This file's blanket assistant-feature-flags mock forces the
    // override-or-default resolution flag ON, so the windows the
    // gate-sizing tests depend on live in call-site tweaks (which apply
    // under both resolution semantics) rather than llm.default.
    mainAgent: {
      contextWindow: { maxInputTokens: 100000 },
    },
    // Resolves a SMALLER window than mainAgent — exercised by the
    // maybeCompact gate-sizing tests below.
    memoryRetrospective: {
      contextWindow: { maxInputTokens: 50000 },
    },
  },
});
setConfig("memory", { v2: { enabled: false } });
setConfig("timeouts", { permissionTimeoutSec: 1 });

// Per-test compaction result — set before calling forceCompact().
let mockCompactResult: ContextWindowResult = {
  messages: [],
  compacted: false,
  previousEstimatedInputTokens: 0,
  estimatedInputTokens: 0,
  maxInputTokens: 0,
  thresholdTokens: 0,
  compactedMessages: 0,
  compactedPersistedMessages: 0,
  summaryCalls: 0,
  summaryInputTokens: 0,
  summaryOutputTokens: 0,
  summaryModel: "",
  summaryText: "",
};

// Config payloads handed to the manager's updateConfig — runCompaction calls
// it with the (possibly sizing-threaded) resolved context-window config
// before delegating to the manager.
const updateConfigCalls: Array<{ maxInputTokens?: number }> = [];

// ---------------------------------------------------------------------------
// Import Conversation AFTER mocks
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProvider(counts?: number[]) {
  const pending = counts ? [...counts] : null;
  return {
    name: "mock-provider",
    async sendMessage(): Promise<ProviderResponse> {
      return {
        content: [],
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "end_turn",
      };
    },
    // Present only when the test supplies counts, so the other cases keep
    // exercising the local-estimate fallback.
    ...(pending ? { countInputTokens: async () => pending.shift() ?? 0 } : {}),
  };
}

function makeConversation(
  collected: AssistantEvent[],
  id = "conv-compact-events",
  counts?: number[],
): Conversation {
  return new Conversation(
    id,
    makeProvider(counts),
    "system prompt",
    (msg) => {
      collected.push(msg);
    },
    "/tmp",
    { maxTokens: 4096 },
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("forceCompact event emission", () => {
  test("emits context_compacted and a usage_update without contextWindow when compacted", async () => {
    const collected: AssistantEvent[] = [];
    mockCompactResult = {
      messages: [],
      compacted: true,
      previousEstimatedInputTokens: 150_000,
      estimatedInputTokens: 80_000,
      maxInputTokens: 200_000,
      thresholdTokens: 160_000,
      compactedMessages: 10,
      compactedPersistedMessages: 5,
      summaryCalls: 1,
      summaryInputTokens: 500,
      summaryOutputTokens: 200,
      summaryModel: "test-model",
      summaryText: "summary text",
    };

    const conversation = makeConversation(collected);
    await conversation.forceCompact();

    const compactedEvents = collected.filter(
      (m) => m.type === "context_compacted",
    );
    expect(compactedEvents.length).toBe(1);
    const compactedEvent = compactedEvents[0];
    expect(compactedEvent.conversationId).toBe("conv-compact-events");
    expect(compactedEvent.estimatedInputTokens).toBe(80_000);
    expect(compactedEvent.maxInputTokens).toBe(200_000);
    expect(compactedEvent.previousEstimatedInputTokens).toBe(150_000);
    expect(compactedEvent.summaryCalls).toBe(1);
    expect(compactedEvent.summaryInputTokens).toBe(500);
    expect(compactedEvent.summaryOutputTokens).toBe(200);
    expect(compactedEvent.summaryModel).toBe("test-model");
    // Quality signals derived from the summary text itself.
    expect(compactedEvent.summaryCharCount).toBe("summary text".length);
    expect(compactedEvent.summaryHeaderCount).toBe(0);
    expect(compactedEvent.summaryHadMemoryEcho).toBe(false);

    const usageEvents = collected.filter((m) => m.type === "usage_update");
    expect(usageEvents.length).toBe(1);
    const usageEvent = usageEvents[0];
    // `context_compacted` is now the single source of truth for the UI
    // indicator after compaction; the paired `usage_update` intentionally
    // omits contextWindow to avoid a redundant SwiftUI invalidation.
    expect(usageEvent.contextWindowTokens).toBeUndefined();
    expect(usageEvent.contextWindowMaxTokens).toBeUndefined();
    expect(usageEvent.inputTokens).toBe(500);
    expect(usageEvent.outputTokens).toBe(200);
    expect(usageEvent.model).toBe("test-model");
  });

  test("emits context_compacted even when summary LLM was skipped (truncation-only path)", async () => {
    const collected: AssistantEvent[] = [];
    mockCompactResult = {
      messages: [],
      compacted: true,
      previousEstimatedInputTokens: 150_000,
      estimatedInputTokens: 80_000,
      maxInputTokens: 200_000,
      thresholdTokens: 160_000,
      compactedMessages: 10,
      compactedPersistedMessages: 5,
      summaryCalls: 0,
      summaryInputTokens: 0,
      summaryOutputTokens: 0,
      summaryModel: "",
      summaryText: "",
    };

    const conversation = makeConversation(collected, "conv-compact-trunc");
    await conversation.forceCompact();

    // The truncation-only path does not call the summary LLM, so
    // `recordUsage` early-returns on 0/0 tokens and no `usage_update` is
    // emitted. The client instead picks up the fresh context-window tokens
    // from the `context_compacted` event, which carries the post-compaction
    // `estimatedInputTokens` and `maxInputTokens` alongside `conversationId`.
    const compactedEvents = collected.filter(
      (m) => m.type === "context_compacted",
    );
    expect(compactedEvents.length).toBe(1);
    const compactedEvent = compactedEvents[0];
    expect(compactedEvent.conversationId).toBe("conv-compact-trunc");
    expect(compactedEvent.estimatedInputTokens).toBe(80_000);
    expect(compactedEvent.maxInputTokens).toBe(200_000);

    // No usage_update synthesis in the truncation-only path (the previous
    // synthetic fallback was removed now that context_compacted carries
    // conversationId and refreshes the indicator on the client).
    expect(collected.filter((m) => m.type === "usage_update").length).toBe(0);
  });

  test("skips emission when compacted is false", async () => {
    const collected: AssistantEvent[] = [];
    mockCompactResult = {
      messages: [],
      compacted: false,
      previousEstimatedInputTokens: 0,
      estimatedInputTokens: 0,
      maxInputTokens: 0,
      thresholdTokens: 0,
      compactedMessages: 0,
      compactedPersistedMessages: 0,
      summaryCalls: 0,
      summaryInputTokens: 0,
      summaryOutputTokens: 0,
      summaryModel: "",
      summaryText: "",
    };

    const conversation = makeConversation(collected, "conv-compact-noop");
    await conversation.forceCompact();

    expect(collected.filter((m) => m.type === "context_compacted").length).toBe(
      0,
    );
    expect(collected.filter((m) => m.type === "usage_update").length).toBe(0);
  });
});

describe("forceCompact context-window usage push", () => {
  test("pushes the post-compaction tokenizer count the result card reports", async () => {
    const collected: AssistantEvent[] = [];
    mockCompactResult = {
      messages: [],
      compacted: true,
      // Estimate-based figures the compaction pipeline records internally.
      // The user-facing numbers come from the provider tokenizer instead.
      previousEstimatedInputTokens: 43_000,
      estimatedInputTokens: 12_000,
      maxInputTokens: 200_000,
      thresholdTokens: 160_000,
      compactedMessages: 10,
      compactedPersistedMessages: 5,
      summaryCalls: 1,
      summaryInputTokens: 500,
      summaryOutputTokens: 200,
      summaryModel: "test-model",
      summaryText: "summary text",
    };

    const conversation = makeConversation(
      collected,
      "conv-compact-usage",
      [56_000, 18_000],
    );
    const result = await conversation.forceCompact();

    expect(result.previousEstimatedInputTokens).toBe(56_000);
    expect(result.estimatedInputTokens).toBe(18_000);

    const usage = collected.filter((m) => m.type === "context_window_usage");
    expect(usage.length).toBe(1);
    const usageEvent = usage[0];
    expect(usageEvent.conversationId).toBe("conv-compact-usage");
    // Same figures the `/compact` card renders, so the indicator and the card
    // cannot disagree.
    expect(usageEvent.tokens).toBe(result.estimatedInputTokens);
    expect(usageEvent.maxTokens).toBe(200_000);
  });

  test("pushes to the caller's sink instead of the conversation sink when one is given", async () => {
    // A `/compact` draining from the queue carries the queued item's own
    // sink, the one its result card streams on. The push has to follow the
    // card so the two can never be delivered to different places.
    const conversationSink: AssistantEvent[] = [];
    const cardSink: AssistantEvent[] = [];
    mockCompactResult = {
      messages: [],
      compacted: true,
      previousEstimatedInputTokens: 43_000,
      estimatedInputTokens: 12_000,
      maxInputTokens: 200_000,
      thresholdTokens: 160_000,
      compactedMessages: 10,
      compactedPersistedMessages: 5,
      summaryCalls: 1,
      summaryInputTokens: 500,
      summaryOutputTokens: 200,
      summaryModel: "test-model",
      summaryText: "summary text",
    };

    const conversation = makeConversation(
      conversationSink,
      "conv-compact-caller-sink",
      [56_000, 18_000],
    );

    const result = await conversation.forceCompact((msg) => cardSink.push(msg));

    const usage = cardSink.filter((m) => m.type === "context_window_usage");
    expect(usage.length).toBe(1);
    expect(usage[0].tokens).toBe(result.estimatedInputTokens);
    expect(
      conversationSink.filter((m) => m.type === "context_window_usage").length,
    ).toBe(0);
  });

  test("pushes the current count when there was nothing to compact", async () => {
    const collected: AssistantEvent[] = [];
    mockCompactResult = {
      messages: [],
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

    const conversation = makeConversation(
      collected,
      "conv-compact-usage-noop",
      // A no-op re-counts nothing, so the single count stands as before and
      // after.
      [56_000],
    );
    const result = await conversation.forceCompact();

    expect(result.previousEstimatedInputTokens).toBe(56_000);
    expect(result.estimatedInputTokens).toBe(56_000);

    const usage = collected.filter((m) => m.type === "context_window_usage");
    expect(usage.length).toBe(1);
    const usageEvent = usage[0];
    expect(usageEvent.tokens).toBe(56_000);
    expect(usageEvent.maxTokens).toBe(200_000);
  });
});

describe("maybeCompact gate sizing", () => {
  test("default sizing resolves mainAgent's window; wake sizing resolves the wake's call-site window", async () => {
    // The auto-threshold gate derives its trip point from the
    // context-window config pushed via updateConfig. Sized against
    // mainAgent (100k here), a wake whose call site resolves a smaller
    // window (memoryRetrospective → 50k) would pass the gate un-compacted
    // and then overflow at the provider — threading the sizing makes the
    // gate see the 50k window instead.
    mockCompactResult = {
      messages: [],
      compacted: false,
      previousEstimatedInputTokens: 0,
      estimatedInputTokens: 0,
      maxInputTokens: 0,
      thresholdTokens: 0,
      compactedMessages: 0,
      compactedPersistedMessages: 0,
      summaryCalls: 0,
      summaryInputTokens: 0,
      summaryOutputTokens: 0,
      summaryModel: "",
      summaryText: "",
    };
    const conversation = makeConversation([], "conv-compact-sizing");

    updateConfigCalls.length = 0;
    await conversation.maybeCompact();
    await conversation.maybeCompact({ callSite: "memoryRetrospective" });

    expect(updateConfigCalls.map((cfg) => cfg.maxInputTokens)).toEqual([
      100000, 50000,
    ]);
  });

  test("forceCompact keeps mainAgent sizing", async () => {
    mockCompactResult = { ...mockCompactResult, compacted: false };
    const conversation = makeConversation([], "conv-compact-force-sizing");

    updateConfigCalls.length = 0;
    await conversation.forceCompact();

    expect(updateConfigCalls.map((cfg) => cfg.maxInputTokens)).toEqual([
      100000,
    ]);
  });
});

// ---------------------------------------------------------------------------
// computeSummaryQualitySignals — imported lazily after mocks are installed so
// the logger stub and other module replacements take effect first.
// ---------------------------------------------------------------------------

describe("computeSummaryQualitySignals", () => {
  test("counts `## ` headers at the start of lines", () => {
    const summary =
      "Narrative opener.\n\n## What We're Working On\n- x\n\n## Open Threads\n- y";
    const signals = computeSummaryQualitySignals(summary);
    expect(signals.headerCount).toBe(2);
    expect(signals.charCount).toBe(summary.length);
    expect(signals.hadMemoryEcho).toBe(false);
  });

  test("reports empty signals for an empty summary", () => {
    const signals = computeSummaryQualitySignals("");
    expect(signals.charCount).toBe(0);
    expect(signals.headerCount).toBe(0);
    expect(signals.hadMemoryEcho).toBe(false);
  });

  test("flags summaries that leaked injection tags", () => {
    const leaked =
      "## Facts\nThe user had a `<memory __injected>` block in their history";
    expect(computeSummaryQualitySignals(leaked).hadMemoryEcho).toBe(true);

    const turnCtxLeak = "A <turn_context> fragment snuck through";
    expect(computeSummaryQualitySignals(turnCtxLeak).hadMemoryEcho).toBe(true);

    const nowLeak = "<NOW.md> scratchpad echo";
    expect(computeSummaryQualitySignals(nowLeak).hadMemoryEcho).toBe(true);
  });

  test("flags tags that sit next to an underscore (word-boundary gap)", () => {
    // These four tags contain underscores, so `\b` only asserts between the
    // full tag name and `>` (not between two word characters like the `e_` in
    // `workspace_top_level`). Each tag must be detected as a memory echo when
    // leaked into a summary.
    const cases = [
      "<workspace_top_level>\nlisting",
      "<active_subagents>\nstuff",
      "<active_workspace>\nstuff",
      "<active_dynamic_page>\nstuff",
    ];
    for (const leaked of cases) {
      expect(computeSummaryQualitySignals(leaked).hadMemoryEcho).toBe(true);
    }
  });

  test("does not flag ordinary mentions of the word 'memory'", () => {
    const clean =
      "## Facts\nThe user asked about their memory and remembered their dad's recipe.";
    expect(computeSummaryQualitySignals(clean).hadMemoryEcho).toBe(false);
  });
});

mock.module("../providers/registry.js", () => ({
  getProvider: () => ({ name: "mock-provider" }),
  initializeProviders: async () => {},
}));
mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
}));
mock.module("../config/skills.js", () => ({
  loadSkillCatalog: () => [],
  loadSkillBySelector: () => ({ skill: null }),
  ensureSkillIcon: async () => null,
}));
mock.module("../config/skill-state.js", () => ({
  resolveSkillStates: () => [],
}));
let persistenceMocksActive = false;
// Capture the real functions as VALUES before mock.module swaps the module
// records: bun rewrites already-imported namespaces in place, so a delegate
// reading through the namespace would recurse into its own mock.
const {
  setConversationProcessingStartedAt: realSetProcessingStartedAt,
  isConversationProcessing: realIsConversationProcessing,
  setConversationOriginChannelIfUnset: realSetOriginChannelIfUnset,
  updateConversationContextWindow: realUpdateContextWindow,
  setConversationHistoryStrippedAt: realSetHistoryStrippedAt,
  deleteMessageById: realDeleteMessageById,
  provenanceFromTrustContext: realProvenanceFromTrustContext,
  getConversationOriginInterface: realGetOriginInterface,
  getConversationOriginChannel: realGetOriginChannel,
  getMessages: realGetMessages,
  getConversation: realGetConversation,
  createConversation: realCreateConversation,
  addMessage: realAddMessage,
  updateConversationUsage: realUpdateUsage,
  updateConversationTitle: realUpdateTitle,
  reserveMessage: realReserveMessage,
} = await import("../persistence/conversation-crud.js");
const { listConversations: realListConversations } =
  await import("../persistence/conversation-queries.js");
const {
  uploadAttachment: realUploadAttachment,
  linkAttachmentToMessage: realLinkAttachment,
} = await import("../persistence/attachments-store.js");
const {
  recordUsageEvent: realRecordUsageEvent,
  listUsageEvents: realListUsageEvents,
} = await import("../persistence/llm-usage-store.js");
// Frozen spreads for the factories: everything this suite does not stub
// stays the real function for later files in the same process.
const realConversationCrud = {
  ...(await import("../persistence/conversation-crud.js")),
};
const realConversationQueries = {
  ...(await import("../persistence/conversation-queries.js")),
};
const realAttachmentsStore = {
  ...(await import("../persistence/attachments-store.js")),
};
const realLlmUsageStore = {
  ...(await import("../persistence/llm-usage-store.js")),
};

mock.module("../persistence/conversation-crud.js", () => ({
  ...realConversationCrud,
  setConversationProcessingStartedAt: (
    ...args: Parameters<typeof realSetProcessingStartedAt>
  ) => persistenceMocksActive && realSetProcessingStartedAt?.(...args),
  isConversationProcessing: (
    ...args: Parameters<typeof realIsConversationProcessing>
  ) => (persistenceMocksActive ? false : realIsConversationProcessing(...args)),
  setConversationOriginChannelIfUnset: (
    ...args: Parameters<typeof realSetOriginChannelIfUnset>
  ) => persistenceMocksActive && realSetOriginChannelIfUnset?.(...args),
  updateConversationContextWindow: (
    ...args: Parameters<typeof realUpdateContextWindow>
  ) => persistenceMocksActive && realUpdateContextWindow?.(...args),
  setConversationHistoryStrippedAt: (
    ...args: Parameters<typeof realSetHistoryStrippedAt>
  ) => persistenceMocksActive && realSetHistoryStrippedAt?.(...args),
  deleteMessageById: (...args: Parameters<typeof realDeleteMessageById>) =>
    persistenceMocksActive && realDeleteMessageById?.(...args),
  provenanceFromTrustContext: (
    ...args: Parameters<typeof realProvenanceFromTrustContext>
  ) =>
    persistenceMocksActive
      ? { source: "user", trustContext: undefined }
      : realProvenanceFromTrustContext(...args),
  getConversationOriginInterface: (
    ...args: Parameters<typeof realGetOriginInterface>
  ) => (persistenceMocksActive ? null : realGetOriginInterface(...args)),
  getConversationOriginChannel: (
    ...args: Parameters<typeof realGetOriginChannel>
  ) => (persistenceMocksActive ? null : realGetOriginChannel(...args)),
  getMessages: (...args: Parameters<typeof realGetMessages>) =>
    persistenceMocksActive ? [] : realGetMessages(...args),
  getConversation: (...args: Parameters<typeof realGetConversation>) =>
    persistenceMocksActive
      ? {
          id: "conv-1",
          contextSummary: null,
          contextCompactedMessageCount: 0,
          totalInputTokens: 0,
          totalOutputTokens: 0,
          totalEstimatedCost: 0,
        }
      : realGetConversation(...args),
  createConversation: (...args: Parameters<typeof realCreateConversation>) =>
    persistenceMocksActive ? { id: "conv-1" } : realCreateConversation(...args),
  addMessage: (...args: Parameters<typeof realAddMessage>) =>
    persistenceMocksActive
      ? { id: `msg-${Date.now()}` }
      : realAddMessage(...args),
  updateConversationUsage: (...args: Parameters<typeof realUpdateUsage>) =>
    persistenceMocksActive && realUpdateUsage?.(...args),
  updateConversationTitle: (...args: Parameters<typeof realUpdateTitle>) =>
    persistenceMocksActive && realUpdateTitle?.(...args),
  reserveMessage: mock(
    async (...args: Parameters<typeof realReserveMessage>) =>
      persistenceMocksActive
        ? { id: "msg-reserve" }
        : realReserveMessage(...args),
  ),
}));
mock.module("../persistence/conversation-queries.js", () => ({
  ...realConversationQueries,
  listConversations: (...args: Parameters<typeof realListConversations>) =>
    persistenceMocksActive ? [] : realListConversations(...args),
}));
mock.module("../persistence/attachments-store.js", () => ({
  ...realAttachmentsStore,
  uploadAttachment: (...args: Parameters<typeof realUploadAttachment>) =>
    persistenceMocksActive
      ? { id: `att-${Date.now()}` }
      : realUploadAttachment(...args),
  linkAttachmentToMessage: (...args: Parameters<typeof realLinkAttachment>) =>
    persistenceMocksActive && realLinkAttachment?.(...args),
}));
mock.module("../plugins/defaults/compaction/window-manager.js", () => ({
  ContextWindowManager: class {
    estimateInputTokens() {
      return 0;
    }
    get tokenCountInputs() {
      return { systemPrompt: "", tools: undefined };
    }
    nonPersistedPrefixCount = 0;
    constructor() {}
    updateConfig(cfg: { maxInputTokens?: number }) {
      updateConfigCalls.push(cfg);
    }
    shouldCompact() {
      return { needed: false, estimatedTokens: 0 };
    }
    async maybeCompact(): Promise<ContextWindowResult> {
      return mockCompactResult;
    }
    resetOverflowRecovery() {}
  },
  createContextSummaryMessage: () => ({
    role: "user",
    content: [{ type: "text", text: "summary" }],
  }),
  getSummaryFromContextMessage: () => null,
}));
mock.module("../persistence/llm-usage-store.js", () => ({
  ...realLlmUsageStore,
  recordUsageEvent: (...args: Parameters<typeof realRecordUsageEvent>) =>
    persistenceMocksActive
      ? { id: "mock-id", createdAt: Date.now() }
      : realRecordUsageEvent(...args),
  listUsageEvents: (...args: Parameters<typeof realListUsageEvents>) =>
    persistenceMocksActive ? [] : realListUsageEvents(...args),
}));
mock.module("./loop.js", () => ({
  AgentLoop: class {
    compactionCircuit = new CompactionCircuit("test-conv");
    constructor() {}
    getToolTokenBudget() {
      return 0;
    }
    getResolvedTools() {
      return [];
    }
    getActiveModel() {
      return undefined;
    }
    async run(_options: {
      messages: Message[];
      onEvent: (event: AgentEvent) => void;
    }): Promise<Message[]> {
      return [];
    }
  },
}));

/**
 * Tests for cascading approval decisions to matching pending confirmations.
 *
 * When a user resolves one confirmation with allow or deny, other pending
 * confirmations in the same conversation that match may be auto-resolved.
 */

// ---------------------------------------------------------------------------
// Mocks — must precede Conversation import
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Import Conversation and pendingInteractions AFTER mocks
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CONV_ID = "conv-cascade-test";

function makeMockProvider() {
  return {
    name: "mock",
    async sendMessage(): Promise<ProviderResponse> {
      return {
        content: [],
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "end_turn",
      };
    },
  };
}

function makeMockConversation(
  sendToClient?: (msg: AssistantEvent) => void,
  conversationId = CONV_ID,
): Conversation {
  return new Conversation(
    conversationId,
    makeMockProvider(),
    "system prompt",
    sendToClient ?? (() => {}),
    process.env.CADET_WORKSPACE_DIR!,
    { maxTokens: 4096 },
  );
}

/**
 * Seed a pending confirmation directly in the prompter's internal map.
 */
function seedPendingConfirmation(
  conversation: Conversation,
  requestId: string,
): void {
  // Access private ownedIds so denyAllPending/dispose can find this request.
  // promptResolve/promptReject callbacks are stored in pendingInteractions via
  // registerPendingInteraction, which is called separately in each test.
  const prompter = conversation["prompter"];
  prompter["ownedIds"].add(requestId);
}

/**
 * Register a pending interaction in the pending-interactions tracker with
 * confirmation details.
 */
function registerPendingInteraction(
  requestId: string,
  conversationId: string,
  confirmationDetails?: ConfirmationDetails,
): void {
  pendingInteractions.register(requestId, {
    conversationId,
    kind: "confirmation",
    confirmationDetails,
  });
}

function makeConfirmationDetails(patterns: string[]): ConfirmationDetails {
  return {
    toolName: "bash",
    input: { command: "echo hello" },
    riskLevel: "medium",
    allowlistOptions: patterns.map((p) => ({
      label: p,
      description: `Allow ${p}`,
      pattern: p,
    })),
    scopeOptions: [{ label: "Everywhere", scope: "everywhere" }],
  };
}

beforeEach(() => {
  pendingInteractions.clear();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("approval cascading", () => {
  test("allow (one-time) does NOT cascade", () => {
    const emitted: AssistantEvent[] = [];
    const conversationObj = makeMockConversation(
      (msg) => emitted.push(msg),
      CONV_ID,
    );

    seedPendingConfirmation(conversationObj, "req-1");
    seedPendingConfirmation(conversationObj, "req-2");

    registerPendingInteraction(
      "req-1",
      CONV_ID,
      makeConfirmationDetails(["bash:echo hello"]),
    );
    registerPendingInteraction(
      "req-2",
      CONV_ID,
      makeConfirmationDetails(["bash:echo world"]),
    );

    conversationObj.handleConfirmationResponse("req-1", "allow");

    const confirmMsgs = emitted.filter(
      (m): m is ConfirmationStateChangedEvent =>
        m.type === "confirmation_state_changed" && m.state === "approved",
    );

    // Only the primary should be resolved
    expect(confirmMsgs).toHaveLength(1);
    expect(confirmMsgs[0].requestId).toBe("req-1");
  });

  test("deny (one-time) does NOT cascade", () => {
    const emitted: AssistantEvent[] = [];
    const conversationObj = makeMockConversation(
      (msg) => emitted.push(msg),
      CONV_ID,
    );

    seedPendingConfirmation(conversationObj, "req-1");
    seedPendingConfirmation(conversationObj, "req-2");

    registerPendingInteraction(
      "req-1",
      CONV_ID,
      makeConfirmationDetails(["bash:echo hello"]),
    );
    registerPendingInteraction(
      "req-2",
      CONV_ID,
      makeConfirmationDetails(["bash:echo world"]),
    );

    conversationObj.handleConfirmationResponse("req-1", "deny");

    const confirmMsgs = emitted.filter(
      (m): m is ConfirmationStateChangedEvent =>
        m.type === "confirmation_state_changed" && m.state === "denied",
    );

    // Only the primary should be denied
    expect(confirmMsgs).toHaveLength(1);
    expect(confirmMsgs[0].requestId).toBe("req-1");
  });

  test("already-resolved request handled gracefully", () => {
    const emitted: AssistantEvent[] = [];
    const conversationObj = makeMockConversation(
      (msg) => emitted.push(msg),
      CONV_ID,
    );

    seedPendingConfirmation(conversationObj, "req-primary");
    seedPendingConfirmation(conversationObj, "req-stale");

    registerPendingInteraction(
      "req-primary",
      CONV_ID,
      makeConfirmationDetails(["bash:echo primary"]),
    );
    // Register in pending-interactions but with a request ID that exists
    // in the prompter. We'll remove it from the prompter before cascading
    // reaches it to simulate a stale/already-resolved request.
    registerPendingInteraction(
      "req-stale",
      CONV_ID,
      makeConfirmationDetails(["bash:echo stale"]),
    );

    // Remove req-stale from the prompter's ownedIds (simulating it was
    // already resolved by another path before cascade reaches it)
    const prompter = conversationObj["prompter"];
    prompter["ownedIds"].delete("req-stale");

    // This should not throw — cascade should skip req-stale gracefully
    expect(() => {
      conversationObj.handleConfirmationResponse("req-primary", "allow");
    }).not.toThrow();

    // Only the primary should be resolved
    const confirmMsgs = emitted.filter(
      (m): m is ConfirmationStateChangedEvent =>
        m.type === "confirmation_state_changed" && m.state === "approved",
    );

    expect(confirmMsgs).toHaveLength(1);
    expect(confirmMsgs[0].requestId).toBe("req-primary");
  });
});

mock.module("../providers/registry.js", () => ({
  getProvider: () => ({ name: "mock-provider" }),
  initializeProviders: async () => {},
}));
mock.module("../prompts/system-prompt.js", () => ({
  buildSystemPrompt: () => "system prompt",
}));
mock.module("../config/skills.js", () => ({
  loadSkillCatalog: () => [],
  loadSkillBySelector: () => ({ skill: null }),
  ensureSkillIcon: async () => null,
}));
mock.module("../config/skill-state.js", () => ({
  resolveSkillStates: () => [],
}));
mock.module("../persistence/conversation-queries.js", () => ({
  ...realConversationQueries,
  listConversations: (...args: Parameters<typeof realListConversations>) =>
    persistenceMocksActive ? [] : realListConversations(...args),
}));
mock.module("../persistence/attachments-store.js", () => ({
  ...realAttachmentsStore,
  uploadAttachment: (...args: Parameters<typeof realUploadAttachment>) =>
    persistenceMocksActive
      ? { id: `att-${Date.now()}` }
      : realUploadAttachment(...args),
  linkAttachmentToMessage: (...args: Parameters<typeof realLinkAttachment>) =>
    persistenceMocksActive && realLinkAttachment?.(...args),
}));
mock.module("../persistence/llm-usage-store.js", () => ({
  ...realLlmUsageStore,
  recordUsageEvent: (...args: Parameters<typeof realRecordUsageEvent>) =>
    persistenceMocksActive
      ? { id: "mock-id", createdAt: Date.now() }
      : realRecordUsageEvent(...args),
  listUsageEvents: (...args: Parameters<typeof realListUsageEvents>) =>
    persistenceMocksActive ? [] : realListUsageEvents(...args),
}));
mock.module("./loop.js", () => ({
  AgentLoop: class {
    compactionCircuit = new CompactionCircuit("test-conv");
    constructor() {}
    getToolTokenBudget() {
      return 0;
    }
    getResolvedTools() {
      return [];
    }
    getActiveModel() {
      return undefined;
    }
    async run(_options: {
      messages: Message[];
      onEvent: (event: AgentEvent) => void;
    }): Promise<Message[]> {
      return [];
    }
  },
}));

/**
 * Behavioral tests for centralized confirmation state emissions and
 * activity version ordering.
 *
 * Covers:
 * - handleConfirmationResponse emits both confirmation_state_changed and
 *   assistant_activity_state events centrally
 * - emitActivityState produces monotonically increasing activityVersion
 * - sendToClient receives state signals (confirmation_state_changed, assistant_activity_state)
 * - "deny" decisions produce 'denied' state, "allow" produces 'approved'
 */

// ---------------------------------------------------------------------------
// Mocks — must precede Conversation import
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Import Conversation AFTER mocks
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeProviderConversationConfirmationSignals() {
  return {
    name: "mock",
    async sendMessage(): Promise<ProviderResponse> {
      return {
        content: [],
        model: "mock",
        usage: { inputTokens: 0, outputTokens: 0 },
        stopReason: "end_turn",
      };
    },
  };
}

function makeConversationConversationConfirmationSignals(
  sendToClient?: (msg: AssistantEvent) => void,
): Conversation {
  return new Conversation(
    "conv-signals-test",
    makeProviderConversationConfirmationSignals(),
    "system prompt",
    sendToClient ?? (() => {}),
    process.env.CADET_WORKSPACE_DIR!,
    { maxTokens: 4096 },
  );
}

/**
 * Seed a pending confirmation directly in the prompter's internal map.
 * This avoids calling `prompt()` which has complex side effects (sends
 * a confirmation_request message, needs allowlistOptions, etc.).
 */
function seedPendingConfirmationConversationConfirmationSignals(
  conversation: Conversation,
  requestId: string,
): void {
  // Access private ownedIds so denyAllPending/dispose can find this request.
  // promptResolve/promptReject callbacks are stored in pendingInteractions via
  // registerPendingInteraction, which is called separately in each test.
  conversation["prompter"]["ownedIds"].add(requestId);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("centralized confirmation emissions", () => {
  test("handleConfirmationResponse emits confirmation_state_changed with approved state for allow decision", () => {
    const emitted: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => emitted.push(msg),
    );

    seedPendingConfirmationConversationConfirmationSignals(
      conversation,
      "req-allow-1",
    );
    conversation.handleConfirmationResponse("req-allow-1", "allow");

    const confirmMsgs = emitted.filter(
      (m) => m.type === "confirmation_state_changed",
    );
    // Filter to our explicitly requested emission (not the pending/timed_out ones from prompter)
    const confirmMsg = confirmMsgs.find(
      (m) => m.requestId === "req-allow-1" && m.state === "approved",
    );
    expect(confirmMsg).toBeDefined();
    expect(confirmMsg).toMatchObject({
      type: "confirmation_state_changed",
      conversationId: "conv-signals-test",
      requestId: "req-allow-1",
      state: "approved",
      source: "button",
    });
  });

  test("handleConfirmationResponse emits confirmation_state_changed with denied state for deny decision", () => {
    const emitted: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => emitted.push(msg),
    );

    seedPendingConfirmationConversationConfirmationSignals(
      conversation,
      "req-deny-1",
    );
    conversation.handleConfirmationResponse("req-deny-1", "deny");

    const confirmMsg = emitted.find(
      (m) =>
        m.type === "confirmation_state_changed" &&
        m.requestId === "req-deny-1" &&
        m.state === "denied",
    );
    expect(confirmMsg).toBeDefined();
    expect(confirmMsg).toMatchObject({
      type: "confirmation_state_changed",
      requestId: "req-deny-1",
      state: "denied",
      source: "button",
    });
  });

  test("handleConfirmationResponse emits assistant_activity_state with thinking phase", () => {
    const emitted: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => emitted.push(msg),
    );

    seedPendingConfirmationConversationConfirmationSignals(
      conversation,
      "req-activity-1",
    );
    conversation.handleConfirmationResponse("req-activity-1", "allow");

    const activityMsg = emitted.find(
      (m) =>
        m.type === "assistant_activity_state" &&
        m.reason === "confirmation_resolved",
    );
    expect(activityMsg).toBeDefined();
    expect(activityMsg).toMatchObject({
      type: "assistant_activity_state",
      conversationId: "conv-signals-test",
      phase: "thinking",
      reason: "confirmation_resolved",
      anchor: "assistant_turn",
    });
  });

  test("handleConfirmationResponse passes emissionContext source", () => {
    const emitted: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => emitted.push(msg),
    );

    seedPendingConfirmationConversationConfirmationSignals(
      conversation,
      "req-ctx-1",
    );
    conversation.handleConfirmationResponse("req-ctx-1", "allow", {
      emissionContext: {
        source: "inline_nl",
        decisionText: "yes please",
      },
    });

    const confirmMsg = emitted.find(
      (m) =>
        m.type === "confirmation_state_changed" && m.requestId === "req-ctx-1",
    );
    expect(confirmMsg).toBeDefined();
    expect(confirmMsg).toMatchObject({
      source: "inline_nl",
      decisionText: "yes please",
    });
  });
});

describe("activity version ordering", () => {
  test("emitActivityState produces monotonically increasing activityVersion", () => {
    const emitted: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => emitted.push(msg),
    );

    conversation.emitActivityState("thinking", "message_dequeued");
    conversation.emitActivityState("streaming", "first_text_delta");
    conversation.emitActivityState("tool_running", "tool_use_start");
    conversation.emitActivityState("idle", "message_complete", {
      anchor: "global",
    });

    const activityMsgs: Array<AssistantEvent & { activityVersion: number }> =
      emitted.filter((m) => m.type === "assistant_activity_state");

    expect(activityMsgs).toHaveLength(4);

    // Versions must be strictly increasing
    for (let i = 1; i < activityMsgs.length; i++) {
      expect(activityMsgs[i].activityVersion).toBeGreaterThan(
        activityMsgs[i - 1].activityVersion,
      );
    }

    // First version must be >= 1
    expect(activityMsgs[0].activityVersion).toBeGreaterThanOrEqual(1);
  });

  test("handleConfirmationResponse increments activityVersion for its activity emission", () => {
    const emitted: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => emitted.push(msg),
    );

    // Emit a baseline activity state
    conversation.emitActivityState("thinking", "message_dequeued");

    const baselineMsg = emitted.find(
      (m) => m.type === "assistant_activity_state",
    );
    if (!baselineMsg) {
      throw new Error("Expected a baseline activity state");
    }
    const baselineVersion = baselineMsg.activityVersion;

    // Now handle a confirmation
    seedPendingConfirmationConversationConfirmationSignals(
      conversation,
      "req-version-1",
    );
    conversation.handleConfirmationResponse("req-version-1", "allow");

    const activityMsgs: Array<
      AssistantEvent & { activityVersion: number; reason: string }
    > = emitted.filter((m) => m.type === "assistant_activity_state");

    // The confirmation_resolved activity message should have a higher version
    const resolvedMsg = activityMsgs.find(
      (m) => m.reason === "confirmation_resolved",
    );
    expect(resolvedMsg).toBeDefined();
    expect(resolvedMsg!.activityVersion).toBeGreaterThan(baselineVersion);
  });
});

describe("sendToClient receives state signals", () => {
  test("emitActivityState delivers to sendToClient", () => {
    const clientMsgs: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => clientMsgs.push(msg),
    );

    conversation.emitActivityState("thinking", "message_dequeued");

    expect(
      clientMsgs.filter((m) => m.type === "assistant_activity_state"),
    ).toHaveLength(1);
  });

  test("emitConfirmationStateChanged delivers to sendToClient", () => {
    const clientMsgs: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => clientMsgs.push(msg),
    );

    conversation.emitConfirmationStateChanged({
      conversationId: "conv-signals-test",
      requestId: "req-signal-1",
      state: "approved",
      source: "button",
    });

    expect(
      clientMsgs.filter((m) => m.type === "confirmation_state_changed"),
    ).toHaveLength(1);
  });

  test("handleConfirmationResponse delivers state signals to sendToClient", () => {
    const clientMsgs: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => clientMsgs.push(msg),
    );

    seedPendingConfirmationConversationConfirmationSignals(
      conversation,
      "req-signal-confirm",
    );
    conversation.handleConfirmationResponse("req-signal-confirm", "allow");

    const confirmSignal = clientMsgs.find(
      (m) =>
        m.type === "confirmation_state_changed" &&
        m.requestId === "req-signal-confirm",
    );
    const activitySignal = clientMsgs.find(
      (m) =>
        m.type === "assistant_activity_state" &&
        m.reason === "confirmation_resolved",
    );

    expect(confirmSignal).toBeDefined();
    expect(confirmSignal).toMatchObject({
      state: "approved",
      requestId: "req-signal-confirm",
    });

    expect(activitySignal).toBeDefined();
    expect(activitySignal).toMatchObject({
      phase: "thinking",
      reason: "confirmation_resolved",
    });
  });
});

describe("the sink is fixed for the conversation's life", () => {
  test("a cold instance delivers activity state with no turn ever having run", () => {
    // The summarize-up-to route resolves its conversation outside the send
    // path and emits a thinking indicator before any turn: it must reach the
    // sink the conversation was built with, not depend on a send having wired
    // one (LUM-2987).
    const clientMsgs: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => clientMsgs.push(msg),
    );

    conversation.emitActivityState("thinking", "context_compacting", {
      statusText: "Summarizing conversation",
    });

    const activity = clientMsgs.filter(
      (m) => m.type === "assistant_activity_state",
    );
    expect(activity).toHaveLength(1);
    expect(activity[0]?.statusText).toBe("Summarizing conversation");
  });

  test("presence is a property of the turn, not of delivery", () => {
    // Nothing is in flight, so no human is asserted present, even though the
    // sink is live and delivering.
    const clientMsgs: AssistantEvent[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => clientMsgs.push(msg),
    );
    expect(conversation.hasNoClient).toBe(true);
    conversation.emitActivityState("thinking", "message_dequeued");
    expect(clientMsgs).toHaveLength(1);
    expect(conversation.hasNoClient).toBe(true);
  });
});

describe("event observers", () => {
  test("an observer sees each event after the sink delivered it, and detaches", () => {
    const order: string[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => {
        order.push(`sink:${msg.type}`);
      },
    );
    const detach = conversation.addEventObserver((msg) => {
      order.push(`observer:${msg.type}`);
    });

    conversation.emitActivityState("thinking", "message_dequeued");
    expect(order).toEqual([
      "sink:assistant_activity_state",
      "observer:assistant_activity_state",
    ]);

    detach();
    conversation.emitActivityState("idle", "message_complete");
    expect(order).toEqual([
      "sink:assistant_activity_state",
      "observer:assistant_activity_state",
      "sink:assistant_activity_state",
    ]);
  });

  test("a throwing observer neither blocks the sink nor its siblings", () => {
    const seen: string[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => {
        seen.push(`sink:${msg.type}`);
      },
    );
    conversation.addEventObserver(() => {
      throw new Error("observer boom");
    });
    conversation.addEventObserver((msg) => {
      seen.push(`second:${msg.type}`);
    });

    conversation.emitActivityState("thinking", "message_dequeued");
    expect(seen).toEqual([
      "sink:assistant_activity_state",
      "second:assistant_activity_state",
    ]);
  });

  test("the prompter's confirmation_request reaches observers after the sink", () => {
    // Voice auto-resolves approval prompts it has no UI for; it must observe
    // the request only once the sink has put it on the wire, so its resolution
    // lands after the request it answers.
    const order: string[] = [];
    const conversation = makeConversationConversationConfirmationSignals(
      (msg) => {
        order.push(`sink:${msg.type}`);
      },
    );
    conversation.addEventObserver((msg) => {
      if (msg.type === "confirmation_request") {
        order.push("observer:confirmation_request");
        conversation.handleConfirmationResponse(msg.requestId, "deny", {
          emissionContext: { source: "system" },
        });
      }
    });

    void conversation.prompter.prompt(
      "bash",
      { command: "rm -rf /tmp/x" },
      "high",
      [],
      [],
      undefined,
      conversation.conversationId,
      "sandbox",
      false,
    );

    expect(order[0]).toBe("sink:confirmation_request");
    expect(order[1]).toBe("observer:confirmation_request");
  });
});
