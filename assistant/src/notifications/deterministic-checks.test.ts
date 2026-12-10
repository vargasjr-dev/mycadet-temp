/**
 * Tests for the deterministic pre-send checks.
 *
 * Focus: the rendered-copy quality check that suppresses notifications
 * with empty bodies or bodies that leak the raw source event name
 * (the `buildGenericCopy` fallback path).
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { notificationEvents } from "../persistence/schema/notifications.js";
import {
  checkSourceActiveSuppression,
  type DeterministicCheckContext,
  runDeterministicChecks,
} from "./deterministic-checks.js";
import { createEvent } from "./events-store.js";
import type { NotificationSignal } from "./signal.js";
import type { NotificationDecision } from "./types.js";

await initializeDb();

beforeEach(() => {
  getDb().delete(notificationEvents).run();
});

function makeSignal(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: `sig-${crypto.randomUUID()}`,
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "ctx-1",
    sourceEventName: "schedule.notify",
    contextPayload: {},
    attentionHints: {
      requiresAction: false,
      urgency: "low",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

function makeDecision(
  overrides?: Partial<NotificationDecision>,
): NotificationDecision {
  return {
    shouldNotify: true,
    selectedChannels: ["cadet"],
    reasoningSummary: "test",
    renderedCopy: {
      cadet: { title: "Reminder", body: "Time to drink water" },
    },
    dedupeKey: `dk-${crypto.randomUUID()}`,
    confidence: 0.9,
    fallbackUsed: false,
    ...overrides,
  };
}

const context: DeterministicCheckContext = {
  connectedChannels: ["cadet"],
};

describe("checkRenderedCopyQuality (via runDeterministicChecks)", () => {
  test("passes when body is real non-empty text", async () => {
    const result = await runDeterministicChecks(
      makeSignal(),
      makeDecision(),
      context,
    );
    expect(result.passed).toBe(true);
  });

  test("fails when body is empty", async () => {
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Reminder", body: "" },
      },
    });
    const result = await runDeterministicChecks(
      makeSignal(),
      decision,
      context,
    );
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("empty");
  });

  test("fails when body is whitespace only", async () => {
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Reminder", body: "   \n  " },
      },
    });
    const result = await runDeterministicChecks(
      makeSignal(),
      decision,
      context,
    );
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("empty");
  });

  test("fails when body is the raw source event name", async () => {
    const signal = makeSignal({ sourceEventName: "assistant.share" });
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Reminder", body: "assistant.share" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("fallback leak");
  });

  test("fails when body matches the normalized source event name", async () => {
    const signal = makeSignal({ sourceEventName: "assistant.share" });
    const decision = makeDecision({
      renderedCopy: {
        cadet: { title: "Reminder", body: "assistant share" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("fallback leak");
  });

  test("passes when channel was appended post-decision (urgency-forced cadet prepend)", async () => {
    // Regression: emit-signal.ts prepends `cadet` to selectedChannels for
    // high/critical urgency without populating renderedCopy.cadet. The
    // broadcaster's composeFallbackCopy rescue handles those channels at
    // delivery time, so the deterministic check must not fail-closed here.
    const signal = makeSignal({
      attentionHints: {
        requiresAction: false,
        urgency: "high",
        isAsyncBackground: false,
        visibleInSourceNow: false,
      },
    });
    const decision = makeDecision({
      selectedChannels: ["cadet", "telegram"],
      renderedCopy: {
        telegram: { title: "Reminder", body: "Time to drink water" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, {
      connectedChannels: ["cadet", "telegram"],
    });
    expect(result.passed).toBe(true);
  });

  test("passes when enforceRoutingIntent expanded channels post-decision", async () => {
    // Regression: enforceRoutingIntent can expand selectedChannels to
    // all_channels / multi_channel without populating renderedCopy for the
    // added channels. Broadcaster fallback covers them — check must allow.
    const decision = makeDecision({
      selectedChannels: ["cadet", "telegram", "slack"],
      renderedCopy: {
        cadet: { title: "Reminder", body: "Time to drink water" },
      },
    });
    const result = await runDeterministicChecks(makeSignal(), decision, {
      connectedChannels: ["cadet", "telegram", "slack"],
    });
    expect(result.passed).toBe(true);
  });

  test("still validates body quality for channels with rendered copy", async () => {
    // Even when some channels lack copy (broadcaster fallback territory),
    // channels that DO have copy must still pass the empty/event-name checks.
    const signal = makeSignal({ sourceEventName: "assistant.share" });
    const decision = makeDecision({
      selectedChannels: ["cadet", "telegram"],
      renderedCopy: {
        telegram: { title: "Reminder", body: "assistant.share" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, {
      connectedChannels: ["cadet", "telegram"],
    });
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("fallback leak");
  });

  test("fails when no selected channel has copy and fallback body is empty", async () => {
    // Silent-no-delivery guard: if every selected channel is missing from
    // renderedCopy AND the broadcaster's composeFallbackCopy can't produce
    // a usable body (no template for sourceEventName → buildGenericCopy
    // returns body=""), the gate must fail-closed rather than letting
    // dispatchDecision report 0/N sent.
    const signal = makeSignal({ sourceEventName: "assistant.share" });
    const decision = makeDecision({
      selectedChannels: ["cadet"],
      renderedCopy: {},
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("fallback");
  });

  test("passes when no selected channel has copy but fallback yields a usable body", async () => {
    // schedule.notify has a copy-composer template that produces a usable
    // body even with empty payload — the broadcaster's fallback path will
    // deliver, so the deterministic gate must allow it through.
    const signal = makeSignal({ sourceEventName: "schedule.notify" });
    const decision = makeDecision({
      selectedChannels: ["cadet"],
      renderedCopy: {},
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(true);
  });

  test("passes when shouldNotify is false regardless of copy contents", async () => {
    const signal = makeSignal({ sourceEventName: "assistant.share" });
    const decision = makeDecision({
      shouldNotify: false,
      // Empty body + event-name body would both fail the copy check if
      // shouldNotify were true. Short-circuit must skip the check.
      renderedCopy: {
        cadet: { title: "", body: "" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(true);
  });

  test("passes assistant_tool pass-through even when body matches normalized event name", async () => {
    // The pass-through path produces verbatim user-supplied body text.
    // A coincidental match with the source event name is the user's
    // intent, not a fallback leak — the check must not suppress it.
    const signal = makeSignal({
      sourceChannel: "assistant_tool",
      sourceEventName: "assistant.share",
    });
    const decision = makeDecision({
      reasoningSummary: "assistant_tool pass-through",
      verbatimCopy: true,
      renderedCopy: {
        cadet: { title: "Assistant share", body: "assistant share" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(true);
  });

  test("fails assistant_tool pass-through with empty body (empty-body branch still fires)", async () => {
    const signal = makeSignal({ sourceChannel: "assistant_tool" });
    const decision = makeDecision({
      reasoningSummary: "assistant_tool pass-through",
      verbatimCopy: true,
      renderedCopy: {
        cadet: { title: "Reminder", body: "" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("empty");
  });

  test("passes assistant_reply pass-through after downstream suffixes mutate the reasoning summary", async () => {
    // `emit-signal` and routing-intent enforcement append suffixes to
    // `reasoningSummary`, so the exemption must key off `verbatimCopy`.
    const signal = makeSignal({
      sourceChannel: "cadet",
      sourceEventName: "chat.assistant_reply",
    });
    const decision = makeDecision({
      reasoningSummary:
        "assistant_reply pass-through (cadet forced: high urgency)",
      verbatimCopy: true,
      renderedCopy: {
        cadet: { title: "Assistant", body: "chat assistant reply" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(true);
  });

  test("still fails non-pass-through decision when body matches event name", async () => {
    // Regression guard: the pass-through short-circuit must not weaken
    // the check for LLM/fallback paths.
    const signal = makeSignal({ sourceEventName: "assistant.share" });
    const decision = makeDecision({
      reasoningSummary: "llm classification",
      renderedCopy: {
        cadet: { title: "Reminder", body: "assistant.share" },
      },
    });
    const result = await runDeterministicChecks(signal, decision, context);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("fallback leak");
  });
});

describe("checkSourceActiveSuppression (pre-decision gate)", () => {
  test("fails when visibleInSourceNow is set", () => {
    const result = checkSourceActiveSuppression(
      makeSignal({
        attentionHints: {
          requiresAction: false,
          urgency: "low",
          isAsyncBackground: true,
          visibleInSourceNow: true,
        },
      }),
    );
    expect(result.passed).toBe(false);
    expect(result.reason).toContain("Source-active suppression");
  });

  test("passes when visibleInSourceNow is false", () => {
    expect(checkSourceActiveSuppression(makeSignal()).passed).toBe(true);
  });

  test("runDeterministicChecks does not suppress source-active signals (handled by the pre-decision gate)", async () => {
    // Source-active suppression is enforced by the pre-decision gate in
    // emitNotificationSignal, not by this stage. A source-active signal
    // evaluated here therefore passes — this stage only validates the decision.
    const signal = makeSignal({
      attentionHints: {
        requiresAction: false,
        urgency: "low",
        isAsyncBackground: true,
        visibleInSourceNow: true,
      },
    });
    const result = await runDeterministicChecks(
      signal,
      makeDecision(),
      context,
    );
    expect(result.passed).toBe(true);
  });
});

/**
 * Regression test: recurring `schedule.notify` firings must not be
 * deduplicated against prior firings of the same schedule.
 *
 * The scheduler supplies a unique per-firing dedupeKey
 * (`schedule:notify:<id>:<timestamp>`) so `setEventDedupeKey` is never
 * called for schedule signals and `checkDedupe` never finds a matching
 * row when the LLM decision engine generates a stable key like
 * `schedule:notify:<id>`.
 */

await initializeDb();

beforeEach(() => {
  getDb().delete(notificationEvents).run();
});

function makeSignalNotificationScheduleNotifyDedup(
  overrides?: Partial<NotificationSignal>,
): NotificationSignal {
  return {
    signalId: `sig-${crypto.randomUUID()}`,
    createdAt: Date.now(),
    sourceChannel: "scheduler",
    sourceContextId: "schedule-123",
    sourceEventName: "schedule.notify",
    contextPayload: { scheduleId: "schedule-123", label: "Drink water" },
    attentionHints: {
      requiresAction: true,
      urgency: "high",
      isAsyncBackground: false,
      visibleInSourceNow: false,
    },
    ...overrides,
  };
}

function makeDecisionNotificationScheduleNotifyDedup(
  overrides?: Partial<NotificationDecision>,
): NotificationDecision {
  return {
    shouldNotify: true,
    selectedChannels: ["cadet"],
    reasoningSummary: "Schedule reminder",
    renderedCopy: {
      cadet: { title: "Reminder", body: "Time to drink water" },
    },
    dedupeKey: "schedule:notify:schedule-123",
    confidence: 0.9,
    fallbackUsed: false,
    ...overrides,
  };
}

describe("recurring schedule.notify dedup", () => {
  test("notify mode with timestamped producer keys is not blocked", async () => {
    const stableKey = "schedule:notify:schedule-123";
    const firstId = crypto.randomUUID();
    const secondId = crypto.randomUUID();

    const firstSignal = makeSignalNotificationScheduleNotifyDedup({
      signalId: firstId,
    });
    createEvent({
      id: firstSignal.signalId,
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "schedule-123",
      attentionHints: firstSignal.attentionHints,
      payload: firstSignal.contextPayload,
      dedupeKey: `schedule:notify:schedule-123:${Date.now() - 60_000}`,
    });

    const secondSignal = makeSignalNotificationScheduleNotifyDedup({
      signalId: secondId,
    });
    createEvent({
      id: secondSignal.signalId,
      sourceEventName: "schedule.notify",
      sourceChannel: "scheduler",
      sourceContextId: "schedule-123",
      attentionHints: secondSignal.attentionHints,
      payload: secondSignal.contextPayload,
      dedupeKey: `schedule:notify:schedule-123:${Date.now()}`,
    });

    const decision = makeDecisionNotificationScheduleNotifyDedup({
      dedupeKey: stableKey,
    });

    const result = await runDeterministicChecks(secondSignal, decision, {
      connectedChannels: ["cadet"],
    });

    expect(result.passed).toBe(true);
  });
});
