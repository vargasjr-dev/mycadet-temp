import { describe, expect, test } from "bun:test";
import { beforeEach, mock } from "bun:test";

import { setConfig } from "../__tests__/helpers/set-config.js";
import {
  computeNextRunAt,
  describeRRuleExpression,
  isSingleFireRRule,
  isValidScheduleExpression,
} from "./recurrence-engine.js";

describe("recurrence engine — cron", () => {
  test("validates valid cron expressions", () => {
    expect(
      isValidScheduleExpression({ syntax: "cron", expression: "0 9 * * 1-5" }),
    ).toBe(true);
    expect(
      isValidScheduleExpression({ syntax: "cron", expression: "*/5 * * * *" }),
    ).toBe(true);
  });

  test("rejects invalid cron expressions", () => {
    expect(
      isValidScheduleExpression({ syntax: "cron", expression: "not valid" }),
    ).toBe(false);
    expect(isValidScheduleExpression({ syntax: "cron", expression: "" })).toBe(
      false,
    );
  });

  test("computes next run for cron", () => {
    const now = Date.now();
    const next = computeNextRunAt(
      { syntax: "cron", expression: "* * * * *" },
      now,
    );
    expect(next).toBeGreaterThan(now - 1);
    // Next minute should be within 60 seconds
    expect(next - now).toBeLessThanOrEqual(60_000);
  });
});

describe("recurrence engine — rrule", () => {
  test("validates RRULE with DTSTART", () => {
    const expr =
      "DTSTART:20250101T090000Z\nRRULE:FREQ=DAILY;BYHOUR=9;BYMINUTE=0";
    expect(
      isValidScheduleExpression({ syntax: "rrule", expression: expr }),
    ).toBe(true);
  });

  test("rejects RRULE without DTSTART", () => {
    expect(
      isValidScheduleExpression({
        syntax: "rrule",
        expression: "RRULE:FREQ=DAILY",
      }),
    ).toBe(false);
  });

  test("accepts RRULE set constructs", () => {
    const withExdate =
      "DTSTART:20250101T090000Z\nRRULE:FREQ=DAILY\nEXDATE:20250105T090000Z";
    expect(
      isValidScheduleExpression({ syntax: "rrule", expression: withExdate }),
    ).toBe(true);

    const withRdate =
      "DTSTART:20250101T090000Z\nRRULE:FREQ=DAILY\nRDATE:20250115T090000Z";
    expect(
      isValidScheduleExpression({ syntax: "rrule", expression: withRdate }),
    ).toBe(true);

    const multiRrule =
      "DTSTART:20250101T090000Z\nRRULE:FREQ=DAILY\nRRULE:FREQ=WEEKLY";
    expect(
      isValidScheduleExpression({ syntax: "rrule", expression: multiRrule }),
    ).toBe(true);
  });

  test("computes next run for RRULE with future DTSTART", () => {
    // Use a date far in the future to ensure the test is stable
    const futureDate = new Date("2099-01-01T09:00:00Z");
    const expr = "DTSTART:20990101T090000Z\nRRULE:FREQ=DAILY";
    const next = computeNextRunAt({ syntax: "rrule", expression: expr });
    expect(next).toBeGreaterThanOrEqual(futureDate.getTime());
  });

  test("throws when RRULE has no future runs (UNTIL in past)", () => {
    const expr =
      "DTSTART:20200101T090000Z\nRRULE:FREQ=DAILY;UNTIL=20200105T090000Z";
    expect(() =>
      computeNextRunAt({ syntax: "rrule", expression: expr }),
    ).toThrow(/no upcoming runs/);
  });

  test("throws for RRULE missing DTSTART in computeNextRunAt", () => {
    expect(() =>
      computeNextRunAt({ syntax: "rrule", expression: "RRULE:FREQ=DAILY" }),
    ).toThrow(/DTSTART/);
  });

  test("preserves TZID parameter values when normalizing lowercase prefixes", () => {
    // TZID contains case-sensitive timezone names (e.g. America/New_York)
    // that must not be uppercased during prefix normalization.
    const expr =
      "dtstart;TZID=America/New_York:20990601T090000\nrrule:FREQ=DAILY";
    expect(
      isValidScheduleExpression({ syntax: "rrule", expression: expr }),
    ).toBe(true);
    const next = computeNextRunAt({ syntax: "rrule", expression: expr });
    expect(next).toBeGreaterThan(Date.now());
  });

  test("computes next run for RRULE with EXDATE set construct", () => {
    const expr =
      "DTSTART:20990101T090000Z\nRRULE:FREQ=DAILY\nEXDATE:20990101T090000Z";
    const next = computeNextRunAt({ syntax: "rrule", expression: expr });
    // Should skip the excluded date and return January 2
    const jan2 = new Date("2099-01-02T09:00:00Z").getTime();
    expect(next).toBe(jan2);
  });
});

describe("recurrence engine — rrule display helpers", () => {
  const SINGLE_FIRE = "DTSTART:20990612T080000\nRRULE:FREQ=DAILY;COUNT=1";
  const WEEKLY = "DTSTART:20990612T080000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE";

  test("isSingleFireRRule detects COUNT=1 rules", () => {
    expect(isSingleFireRRule(SINGLE_FIRE)).toBe(true);
    expect(isSingleFireRRule(WEEKLY)).toBe(false);
    expect(
      isSingleFireRRule("DTSTART:20990612T080000\nRRULE:FREQ=DAILY;COUNT=2"),
    ).toBe(false);
    expect(isSingleFireRRule("not an rrule")).toBe(false);
  });

  test("isSingleFireRRule is false for set constructs", () => {
    expect(
      isSingleFireRRule(
        "DTSTART:20990612T080000\nRRULE:FREQ=DAILY;COUNT=1\nRDATE:20990613T080000",
      ),
    ).toBe(false);
  });

  test("describeRRuleExpression humanizes rules", () => {
    expect(describeRRuleExpression(SINGLE_FIRE)).toBe("One-time");
    expect(describeRRuleExpression(WEEKLY)).toBe(
      "Every week on Monday, Wednesday",
    );
    expect(
      describeRRuleExpression(
        "DTSTART:20990612T080000\nRRULE:FREQ=DAILY;COUNT=3",
      ),
    ).toBe("Every day for 3 times");
  });

  test("describeRRuleExpression falls back instead of leaking raw text", () => {
    expect(
      describeRRuleExpression(
        "DTSTART:20990612T080000\nRRULE:FREQ=DAILY\nEXDATE:20990613T080000",
      ),
    ).toBe("Custom recurrence");
    expect(describeRRuleExpression("garbage")).toBe("Custom recurrence");
  });
});

// Default the warm-pool gate to OPEN — these tests probe disk-pressure
// behavior, not the pre-first-message guard.

const mockInsertPendingHeartbeatRun = mock(() => "run-1");
const mockStartHeartbeatRun = mock(() => true);
const mockCompleteHeartbeatRun = mock(() => true);
const mockSkipHeartbeatRun = mock(() => true);
const mockMarkStaleRunsAsMissed = mock(() => 0);
const mockMarkStaleRunningAsError = mock(() => 0);

const createdConversations: Array<{ conversationType: string }> = [];

const mockProcessMessage = mock(() => Promise.resolve({ messageId: "msg-1" }));

const emittedNotificationSignals: Array<{ sourceEventName?: string }> = [];

const { HeartbeatService } = await import("../heartbeat/heartbeat-service.js");

describe("HeartbeatService disk pressure gate", () => {
  beforeEach(() => {
    // Null active hours disable the time-of-day guard so runs are gated by
    // disk pressure alone, independent of the wall clock.
    setConfig("heartbeat", {
      intervalMs: 60_000,
      activeHoursStart: null,
      activeHoursEnd: null,
    });
    createdConversations.length = 0;
    mockInsertPendingHeartbeatRun.mockClear();
    mockStartHeartbeatRun.mockClear();
    mockCompleteHeartbeatRun.mockClear();
    mockSkipHeartbeatRun.mockClear();
    mockMarkStaleRunsAsMissed.mockClear();
    mockMarkStaleRunsAsMissed.mockImplementation(() => 0);
    mockMarkStaleRunningAsError.mockClear();
    mockMarkStaleRunningAsError.mockImplementation(() => 0);
    mockProcessMessage.mockClear();
    emittedNotificationSignals.length = 0;
  });

  test("skips without creating heartbeat rows, conversations, or notifications", async () => {
    const service = new HeartbeatService();

    const ran = await service.runOnce();

    expect(ran).toBe(false);
    expect(mockInsertPendingHeartbeatRun).not.toHaveBeenCalled();
    expect(mockStartHeartbeatRun).not.toHaveBeenCalled();
    expect(mockCompleteHeartbeatRun).not.toHaveBeenCalled();
    expect(mockSkipHeartbeatRun).not.toHaveBeenCalled();
    expect(createdConversations).toHaveLength(0);
    expect(mockProcessMessage).not.toHaveBeenCalled();
    expect(emittedNotificationSignals).toHaveLength(0);
  });

  test("allows forced user-initiated heartbeat runs while locked", async () => {
    const service = new HeartbeatService();

    const ran = await service.runOnce({ force: true });

    expect(ran).toBe(true);
    expect(mockStartHeartbeatRun).toHaveBeenCalled();
    expect(mockCompleteHeartbeatRun).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ status: "ok" }),
    );
    expect(createdConversations).toHaveLength(1);
    expect(mockProcessMessage).toHaveBeenCalledTimes(1);
  });

  test("start recovery skips missed-run notifications while locked", async () => {
    mockMarkStaleRunsAsMissed.mockImplementationOnce(() => 1);
    const service = new HeartbeatService();

    service.start();
    await service.stop();

    expect(mockMarkStaleRunsAsMissed).toHaveBeenCalledTimes(1);
    expect(emittedNotificationSignals).toHaveLength(0);
  });
});

mock.module("../runtime/pre-first-message-gate.js", () => ({
  hasReceivedUserMessage: () => true,
  _resetPreFirstMessageGateCacheForTests: () => {},
}));
mock.module("../heartbeat/heartbeat-run-store.js", () => ({
  insertPendingHeartbeatRun: mockInsertPendingHeartbeatRun,
  startHeartbeatRun: mockStartHeartbeatRun,
  completeHeartbeatRun: mockCompleteHeartbeatRun,
  skipHeartbeatRun: mockSkipHeartbeatRun,
  supersedePendingRun: mock(() => true),
  markStaleRunsAsMissed: mockMarkStaleRunsAsMissed,
  markStaleRunningAsError: mockMarkStaleRunningAsError,
  countCompletedHeartbeatRuns: mock(() => 10),
  countCompletedRunsToday: mock(() => 0),
  countRecentConsecutiveRuns: mock(() => 0),
  getLastHeartbeatRunAt: mock(() => null),
}));
mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  getConversation: () => null,
  getMessages: () => [],
  createConversation: (opts: { conversationType: string }) => {
    createdConversations.push(opts);
    return { id: "conv-1", ...opts };
  },
  // runBackgroundJob (loaded transitively via heartbeat-service) imports
  // addMessage. Disk-pressure short-circuits before addMessage ever runs,
  // but the mock module must still expose every name the real module does.
  addMessage: () => Promise.resolve({ id: "mock-msg-id" }),
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));
mock.module("../daemon/process-message.js", () => ({
  processMessage: mockProcessMessage,
}));
mock.module("../notifications/emit-signal.js", () => ({
  emitNotificationSignal: async (opts: { sourceEventName?: string }) => {
    emittedNotificationSignals.push({ sourceEventName: opts.sourceEventName });
  },
}));
mock.module("../prompts/persona-resolver.js", () => ({
  GUARDIAN_PERSONA_TEMPLATE: "# User Profile\n",
  resolveGuardianPersona: () => "# User Profile\n",
  // buildSystemPrompt now uses resolveUserSlug (for ctx) instead of
  // resolvePersonaContext — give the mock a noop so the import
  // doesn't fail.
  resolveUserSlug: () => null,
}));
mock.module("../persistence/conversation-title-service.js", () => ({
  GENERATING_TITLE: "Generating title...",
  AUTO_TITLE_DETERMINISTIC: 2,
  deriveDeterministicTitle: (context: { systemHint?: string }) =>
    context.systemHint ?? "Untitled Conversation",
  queueGenerateConversationTitle: () => {},
}));
mock.module("../daemon/disk-pressure-background-gate.js", () => ({
  checkDiskPressureBackgroundGate: () => ({
    action: "skip",
    reason: "disk_pressure",
    blockedCapability: "background-work",
    status: {
      enabled: true,
      state: "critical",
      locked: true,
      acknowledged: true,
      overrideActive: false,
      effectivelyLocked: true,
      lockId: "disk-pressure-test",
      usagePercent: 98,
      thresholdPercent: 95,
      path: "/",
      lastCheckedAt: "2026-05-05T00:00:00.000Z",
      blockedCapabilities: ["agent-turns", "background-work", "remote-ingress"],
      error: null,
    },
  }),
  diskPressureBackgroundSkipLogFields: () => ({
    reason: "disk_pressure",
    thresholdPercent: 95,
    usagePercent: 98,
    blockedCapability: "background-work",
    lockId: "disk-pressure-test",
    path: "/",
  }),
  shouldLogDiskPressureBackgroundSkip: () => true,
}));
