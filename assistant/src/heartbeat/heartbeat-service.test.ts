import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { z } from "zod";

import { setConfig } from "../__tests__/helpers/set-config.js";
import type {
  CredentialHealthReport,
  CredentialHealthResult,
} from "../credential-health/credential-health-service.js";
import {
  setBroadcastOverrideForTesting,
  setHubPublishOverrideForTesting,
} from "../runtime/assistant-event-hub.js";
import { hasSetConstructs } from "../schedule/recurrence-engine.js";
import { getObjectProperty, isObjectRecord } from "../util/object.js";

// Seed the heartbeat config for real. Active hours are pinned null so the
// scheduling guard is time-of-day independent; maxConsecutiveRuns defaults to
// null (unlimited) here and individual tests re-seed it to exercise the cap.
function seedHeartbeat(
  overrides: {
    maxConsecutiveRuns?: number | null;
    maxRunCostUsd?: number | null;
  } = {},
): void {
  setConfig("heartbeat", {
    enabled: true,
    intervalMs: 60_000,
    activeHoursStart: null,
    activeHoursEnd: null,
    maxConsecutiveRuns: null,
    maxDailyRuns: null,
    disposition: "Default disposition text.",
    ...overrides,
  });
}

let workspaceDir: string;

// Stub the in-process SSE hub so the writer's publish path is a
// no-op in these tests.
const publishSpy = mock<(event: unknown) => Promise<void>>(async () => {});

// Capture broadcastMessage calls so tests can assert on the alerts and
// conversation-created events the heartbeat service emits directly.
type BroadcastedMessage = { type: string; [key: string]: unknown };
const broadcastedMessages: BroadcastedMessage[] = [];
let onBroadcast: ((msg: BroadcastedMessage) => void) | null = null;

setBroadcastOverrideForTesting((msg: BroadcastedMessage) => {
  broadcastedMessages.push(msg);
  onBroadcast?.(msg);
});
setHubPublishOverrideForTesting(publishSpy);

let preFirstMessageGateOpen = true;
const testWorkspaceDir = process.env.CADET_WORKSPACE_DIR!;

// Default the warm-pool gate to OPEN for existing tests — they predate
// the gate and expect heartbeat/filing/etc. to run on every tick. Tests
// that specifically exercise the gate path override this mock locally.
mock.module("../runtime/pre-first-message-gate.js", () => ({
  hasReceivedUserMessage: () => preFirstMessageGateOpen,
  _resetPreFirstMessageGateCacheForTests: () => {},
}));

// ── Heartbeat run store mock ───────────────────────────────────────
const mockInsertPendingHeartbeatRun = mock(() => "mock-run-id");
const mockStartHeartbeatRun = mock(() => true);
const mockCompleteHeartbeatRun = mock(() => true);
const mockSkipHeartbeatRun = mock(() => true);
const mockSupersedePendingRun = mock(() => true);
const mockMarkStaleRunsAsMissed = mock(() => 0);
const mockMarkStaleRunningAsError = mock(() => 0);
const mockListHeartbeatRuns = mock(() => []);
const mockCountCompletedHeartbeatRuns = mock(() => 10);
mock.module("./heartbeat-run-store.js", () => ({
  insertPendingHeartbeatRun: mockInsertPendingHeartbeatRun,
  startHeartbeatRun: mockStartHeartbeatRun,
  completeHeartbeatRun: mockCompleteHeartbeatRun,
  skipHeartbeatRun: mockSkipHeartbeatRun,
  supersedePendingRun: mockSupersedePendingRun,
  markStaleRunsAsMissed: mockMarkStaleRunsAsMissed,
  markStaleRunningAsError: mockMarkStaleRunningAsError,
  listHeartbeatRuns: mockListHeartbeatRuns,
  countCompletedHeartbeatRuns: mockCountCompletedHeartbeatRuns,
  countCompletedRunsToday: mock(() => 0),
  countRecentConsecutiveRuns: mock(() => 0),
  getLastHeartbeatRunAt: mock(() => null),
}));

// ── Heartbeat config seeding ────────────────────────────────────────
//
// The service reads `getConfig().heartbeat` lazily on every call, so tests
// seed the real workspace config instead of mocking the loader. Null active
// hours disable the time-of-day guard (the schema defaults to an 8–22
// window, which would make runs wall-clock dependent); the disposition text
// is asserted verbatim by the prompt tests.

type HeartbeatSeed = {
  enabled: boolean;
  intervalMs: number;
  cronExpression: string | null;
  timezone: string | null;
  activeHoursStart: number | null;
  activeHoursEnd: number | null;
  disposition: string;
};

function defaultHeartbeatSeed(): HeartbeatSeed {
  return {
    enabled: true,
    intervalMs: 60_000,
    cronExpression: null,
    timezone: null,
    activeHoursStart: null,
    activeHoursEnd: null,
    disposition: "Default disposition text mentioning notifications skill.",
  };
}

let heartbeatConfig = defaultHeartbeatSeed();

/** Apply overrides onto the current seed and write it to the workspace config. */
function setHeartbeatConfig(overrides: Partial<HeartbeatSeed> = {}): void {
  Object.assign(heartbeatConfig, overrides);
  setConfig("heartbeat", heartbeatConfig);
}

// ── Recurrence engine mock ──────────────────────────────────────────
//
// HeartbeatService imports computeNextRunAt for cron scheduling.
// Tests mutate `mockComputeNextRunAt` to control the next cron occurrence.
// `hasSetConstructs` is re-exported because `schedule-timezone` imports it
// from the same module and must keep working under this mock.
let mockComputeNextRunAtResult: number | null = null;
let mockComputeNextRunAtError: Error | null = null;
let computeNextRunAtCallCount = 0;

mock.module("../schedule/recurrence-engine.js", () => ({
  hasSetConstructs,
  computeNextRunAt: (_spec: {
    syntax: string;
    expression: string;
    timezone?: string | null;
  }) => {
    computeNextRunAtCallCount++;
    if (mockComputeNextRunAtError) {
      throw mockComputeNextRunAtError;
    }
    if (mockComputeNextRunAtResult != null) {
      return mockComputeNextRunAtResult;
    }
    // Default: 1 hour from now
    return Date.now() + 3_600_000;
  },
}));

// ── Guardian persona mock ─────────────────────────────────────────
//
// `heartbeat-service.isShallowProfile` reads the guardian persona via
// `resolveGuardianPersona()` and compares against the exported
// `GUARDIAN_PERSONA_TEMPLATE` scaffold. We mock the module so each
// test can seed whatever persona content it needs; the scaffold text
// below is kept byte-identical to the real template in
// `persona-resolver.ts` so the "scaffold-only" path triggers a match.
const GUARDIAN_PERSONA_TEMPLATE = `_ Lines starting with _ are comments - they won't appear in the system prompt

# User Profile

Store details about your user here. Edit freely - build this over time as you learn about them. Don't be pushy about seeking details, but when you learn something, write it down. More context makes you more useful.

- Preferred name/reference:
- Pronouns:
- Locale:
- Work role:
- Goals:
- Hobbies/fun:
- Daily tools:
`;

// `resolveGuardianPersona` returns already-stripped + trimmed content
// (or null for missing/empty files). Tests mutate this variable to
// drive `isShallowProfile`.
let mockGuardianPersona: string | null = null;

mock.module("../prompts/persona-resolver.js", () => ({
  GUARDIAN_PERSONA_TEMPLATE,
  resolveGuardianPersona: () => mockGuardianPersona,
  // buildSystemPrompt now uses resolveUserSlug (for ctx) instead of
  // resolvePersonaContext — give the mock a noop so the import
  // doesn't fail.
  resolveUserSlug: () => null,
}));

// Mock conversation store
const createdConversations: Array<{ title: string; conversationType: string }> =
  [];
let conversationIdCounter = 0;
const mockStoredMessages: Array<{
  id: string;
  conversationId: string;
  role: string;
  content: string;
  createdAt: number;
  metadata: string | null;
}> = [];

mock.module("../persistence/conversation-crud.js", () => ({
  setConversationProcessingStartedAt: () => {},
  isConversationProcessing: () => false,
  setConversationOriginChannelIfUnset: () => {},
  updateConversationContextWindow: () => {},
  deleteMessageById: () => {},
  updateConversationTitle: () => {},
  updateConversationUsage: () => {},
  addMessage: () => ({ id: "mock-msg-id" }),
  getMessages: () => mockStoredMessages,
  getConversation: () => ({
    id: "conv-1",
    contextSummary: null,
    contextCompactedMessageCount: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalEstimatedCost: 0,
    title: null,
  }),
  getMessageById: () => null,
  provenanceFromTrustContext: () => ({
    source: "user",
    trustContext: undefined,
  }),
  getConversationOriginInterface: () => null,
  getConversationOriginChannel: () => null,
  createConversation: (opts: { title: string; conversationType: string }) => {
    createdConversations.push(opts);
    return { id: `conv-${++conversationIdCounter}`, ...opts };
  },
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));

// Mock logger — capture warn calls for unreachable-credential assertions
const loggerWarnCalls: Array<Record<string, unknown>> = [];
mock.module("../util/logger.js", () => ({
  getLogger: () => ({
    info: () => {},
    debug: () => {},
    warn: (...args: unknown[]) => {
      if (isObjectRecord(args[0])) {
        loggerWarnCalls.push(args[0]);
      }
    },
    error: () => {},
  }),
}));

// ── Credential health mock ──────────────────────────────────────────
//
// HeartbeatService dynamically imports `checkAllCredentials` inside
// `runCredentialHealthCheck`, so `mock.module` intercepts it. Tests
// mutate `mockCredentialHealthReport` to drive different scenarios.

let mockCredentialHealthReport: CredentialHealthReport | null = null;
let mockCheckAllCredentialsFail = false;

mock.module("../credential-health/credential-health-service.js", () => ({
  checkAllCredentials: async () => {
    if (mockCheckAllCredentialsFail) {
      throw new Error("CES unreachable");
    }
    return (
      mockCredentialHealthReport ?? {
        checkedAt: Date.now(),
        results: [],
        unhealthy: [],
      }
    );
  },
}));

// ── Notification signal mock ────────────────────────────────────────
//
// `notifyUnhealthyCredentials` dynamically imports `emitNotificationSignal`.
// Track calls so tests can assert which credentials were notified about.
const emittedNotificationSignals: Array<{
  sourceEventName?: string;
  sourceChannel?: string;
  sourceContextId: string;
  dedupeKey: string;
  attentionHints?: Record<string, unknown>;
  contextPayload: Record<string, unknown>;
  conversationAffinityHint?: Record<string, string>;
  conversationMetadata?: Record<string, unknown>;
}> = [];

mock.module("../notifications/emit-signal.js", () => ({
  emitNotificationSignal: async (opts: {
    sourceEventName?: string;
    sourceChannel?: string;
    sourceContextId: string;
    dedupeKey: string;
    attentionHints?: Record<string, unknown>;
    contextPayload: Record<string, unknown>;
    conversationAffinityHint?: Record<string, string>;
    conversationMetadata?: Record<string, unknown>;
  }) => {
    emittedNotificationSignals.push({
      sourceEventName: opts.sourceEventName,
      sourceChannel: opts.sourceChannel,
      sourceContextId: opts.sourceContextId,
      dedupeKey: opts.dedupeKey,
      attentionHints: opts.attentionHints,
      contextPayload: opts.contextPayload,
      conversationAffinityHint: opts.conversationAffinityHint,
      conversationMetadata: opts.conversationMetadata,
    });
  },
}));

// Mock conversation title service
mock.module("../persistence/conversation-title-service.js", () => ({
  GENERATING_TITLE: "Generating title...",
  AUTO_TITLE_DETERMINISTIC: 2,
  deriveDeterministicTitle: (context: { systemHint?: string }) =>
    context.systemHint ?? "Untitled Conversation",
  queueGenerateConversationTitle: () => {},
}));

// Mock processMessage — HeartbeatService now imports it directly.
// Tests override _testProcessMessage to capture / customize calls.
let _testProcessMessage:
  | ((...args: unknown[]) => Promise<{ messageId: string }>)
  | undefined;

mock.module("../daemon/process-message.js", () => ({
  processMessage: async (...args: unknown[]) => {
    if (_testProcessMessage) {
      return _testProcessMessage(...args);
    }
    return { messageId: `mock-msg-${Date.now()}` };
  },
  processMessageInBackground: async () => ({ messageId: "mock-bg" }),
  resolveTurnChannel: () => "cadet",
  resolveTurnInterface: () => "cadet",
  prepareConversationForMessage: async () => ({}),
}));

export function setTestProcessMessage(
  fn: ((...args: unknown[]) => Promise<{ messageId: string }>) | undefined,
): void {
  _testProcessMessage = fn;
}

// Import after mocks are set up
const {
  HeartbeatService,
  isShallowProfile,
  shouldRescheduleHeartbeatForTimezoneChange,
} = await import("./heartbeat-service.js");

// Read the bundled template files so we can write them into the test workspace
const templatesDir = join(import.meta.dir, "..", "prompts", "templates");
const IDENTITY_TEMPLATE = readFileSync(
  join(templatesDir, "IDENTITY.md"),
  "utf-8",
);

// Stripped/trimmed form of the guardian persona scaffold — mirrors
// the transformation applied by `resolveGuardianPersona` (which runs
// `stripCommentLines` internally). Used to simulate a freshly-seeded,
// never-edited persona file.
const { stripCommentLines } = await import("../util/strip-comment-lines.js");
const SCAFFOLD_PERSONA = stripCommentLines(GUARDIAN_PERSONA_TEMPLATE).trim();

// Resolver wiring — used by the end-to-end resolution test below to verify
// that `callSite: 'heartbeatAgent'` resolves to the correct config when
// `llm.callSites.heartbeatAgent` is defined.
const { resolveCallSiteConfig } = await import("../config/llm-resolver.js");
const { LLMSchema } = await import("../config/schemas/llm.js");

describe("HeartbeatService", () => {
  let processMessageCalls: Array<{
    conversationId: string;
    content: string;
    options?: unknown;
  }>;

  afterEach(() => {
    // Clean up workspace files between tests so file-existence tests don't leak
    rmSync(join(testWorkspaceDir, "HEARTBEAT.md"), { force: true });
    rmSync(join(testWorkspaceDir, "IDENTITY.md"), { force: true });
    rmSync(join(testWorkspaceDir, ".reengagement-ts"), { force: true });
  });

  beforeEach(() => {
    processMessageCalls = [];
    broadcastedMessages.length = 0;
    createdConversations.length = 0;
    conversationIdCounter = 0;
    mockStoredMessages.length = 0;
    mockGuardianPersona = null;
    mockCredentialHealthReport = null;
    mockCheckAllCredentialsFail = false;
    emittedNotificationSignals.length = 0;
    loggerWarnCalls.length = 0;
    mockComputeNextRunAtResult = null;
    mockComputeNextRunAtError = null;
    computeNextRunAtCallCount = 0;

    // Default processMessage mock: capture calls for assertions.
    setTestProcessMessage(async (conversationId, content, options) => {
      if (typeof conversationId !== "string" || typeof content !== "string") {
        throw new Error("Expected a conversation id and heartbeat prompt");
      }
      processMessageCalls.push({ conversationId, content, options });
      return { messageId: "msg-1" };
    });

    mockInsertPendingHeartbeatRun.mockClear();
    mockInsertPendingHeartbeatRun.mockImplementation(() => "mock-run-id");
    mockStartHeartbeatRun.mockClear();
    mockStartHeartbeatRun.mockImplementation(() => true);
    mockCompleteHeartbeatRun.mockClear();
    mockCompleteHeartbeatRun.mockImplementation(() => true);
    mockSkipHeartbeatRun.mockClear();
    mockSkipHeartbeatRun.mockImplementation(() => true);
    mockSupersedePendingRun.mockClear();
    mockSupersedePendingRun.mockImplementation(() => true);
    mockMarkStaleRunsAsMissed.mockClear();
    mockMarkStaleRunsAsMissed.mockImplementation(() => 0);
    mockMarkStaleRunningAsError.mockClear();
    mockMarkStaleRunningAsError.mockImplementation(() => 0);
    mockListHeartbeatRuns.mockClear();
    mockListHeartbeatRuns.mockImplementation(() => []);
    mockCountCompletedHeartbeatRuns.mockClear();
    mockCountCompletedHeartbeatRuns.mockImplementation(() => 10);

    heartbeatConfig = defaultHeartbeatSeed();
    setHeartbeatConfig();
    setConfig("ui", {});
  });

  function createService(overrides?: {
    processMessage?: (...args: unknown[]) => Promise<{ messageId: string }>;
    getCurrentHour?: () => number;
    now?: () => Date;
  }) {
    if (overrides?.processMessage) {
      setTestProcessMessage(overrides.processMessage);
    }
    return new HeartbeatService({
      getCurrentHour: overrides?.getCurrentHour,
      now: overrides?.now,
    });
  }

  test("runOnce() calls processMessage with correct prompt", async () => {
    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].conversationId).toBe("conv-1");
    expect(processMessageCalls[0].content).toContain("<heartbeat-checklist>");
    expect(processMessageCalls[0].content).toContain("<heartbeat-disposition>");
    expect(processMessageCalls[0].content).toContain("notifications skill");
  });

  test("HEARTBEAT.md content is embedded in prompt when file exists", async () => {
    const customChecklist = "- Check the weather\n- Water the plants";
    writeFileSync(join(testWorkspaceDir, "HEARTBEAT.md"), customChecklist);

    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toContain("Check the weather");
    expect(processMessageCalls[0].content).toContain("Water the plants");
  });

  test("comment lines in HEARTBEAT.md are stripped from prompt", async () => {
    const checklist = [
      "_ This is a comment that should be stripped",
      "_ Another comment line",
      "- Do the real task",
      "- Check on something important",
    ].join("\n");
    writeFileSync(join(testWorkspaceDir, "HEARTBEAT.md"), checklist);

    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toContain("Do the real task");
    expect(processMessageCalls[0].content).toContain(
      "Check on something important",
    );
    expect(processMessageCalls[0].content).not.toContain(
      "This is a comment that should be stripped",
    );
    expect(processMessageCalls[0].content).not.toContain(
      "Another comment line",
    );
  });

  test("comment lines inside fenced code blocks are preserved", async () => {
    const checklist = [
      "_ This comment should be stripped",
      "- Check the Python snippet below still works:",
      "```python",
      "_instance = None",
      "_private_var = 42",
      "```",
    ].join("\n");
    writeFileSync(join(testWorkspaceDir, "HEARTBEAT.md"), checklist);

    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toContain("_instance = None");
    expect(processMessageCalls[0].content).toContain("_private_var = 42");
    expect(processMessageCalls[0].content).not.toContain(
      "This comment should be stripped",
    );
  });

  test("default checklist used when no HEARTBEAT.md", async () => {
    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toContain("Check in with yourself");
  });

  test("creates background conversation with the deterministic heartbeat title", async () => {
    const service = createService();
    await service.runOnce();

    expect(createdConversations).toHaveLength(1);
    expect(createdConversations[0].title).toBe("Heartbeat");
    expect(createdConversations[0].conversationType).toBe("background");
  });

  test("active hours guard skips outside window", async () => {
    setHeartbeatConfig({ activeHoursStart: 9, activeHoursEnd: 17 });

    const service = createService({ getCurrentHour: () => 3 });
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(0);
  });

  test("active hours skip still advances nextRunAt", async () => {
    setHeartbeatConfig({ activeHoursStart: 9, activeHoursEnd: 17 });

    const service = createService({ getCurrentHour: () => 3 });
    service.start();

    const before = Date.now();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(0);
    expect(service.nextRunAt).not.toBeNull();
    expect(service.nextRunAt!).toBeGreaterThanOrEqual(
      before + heartbeatConfig.intervalMs,
    );
    service.stop();
  });

  test("active hours guard allows within window", async () => {
    setHeartbeatConfig({ activeHoursStart: 9, activeHoursEnd: 17 });

    const service = createService({ getCurrentHour: () => 12 });
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
  });

  test("active hours handles overnight window", async () => {
    setHeartbeatConfig({ activeHoursStart: 22, activeHoursEnd: 6 });

    // 23:00 should be within the window
    const service = createService({ getCurrentHour: () => 23 });
    await service.runOnce();
    expect(processMessageCalls).toHaveLength(1);

    // 10:00 should be outside the window
    processMessageCalls.length = 0;
    createdConversations.length = 0;
    const service2 = createService({ getCurrentHour: () => 10 });
    await service2.runOnce();
    expect(processMessageCalls).toHaveLength(0);
  });

  test("active hours guard uses user timezone in interval mode", async () => {
    setConfig("ui", { detectedTimezone: "America/Los_Angeles" });
    setHeartbeatConfig({
      cronExpression: null,
      timezone: null,
      activeHoursStart: 8,
      activeHoursEnd: 22,
    });

    // 23:00 UTC is 16:00 Pacific (inside 8-22) and 23:00 host-local
    // (outside 8-22). If the guard still used the host clock this would skip.
    const inside = createService({
      now: () => new Date("2026-09-08T23:00:00Z"),
      getCurrentHour: () => 23,
    });
    expect(await inside.runOnce()).toBe(true);
    expect(processMessageCalls).toHaveLength(1);

    processMessageCalls.length = 0;
    createdConversations.length = 0;

    // 06:00 UTC is 23:00 Pacific, outside 8-22, even though 6 is inside
    // a naive UTC 8-22 window.
    const outside = createService({
      now: () => new Date("2026-09-09T06:00:00Z"),
      getCurrentHour: () => 6,
    });
    expect(await outside.runOnce()).toBe(false);
    expect(processMessageCalls).toHaveLength(0);
  });

  test("overlap prevention works", async () => {
    let resolveFirst: () => void;
    const firstPromise = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const service = createService({
      processMessage: async () => {
        await firstPromise;
        processMessageCalls.push({ conversationId: "slow", content: "slow" });
        return { messageId: "msg-1" };
      },
    });

    // Start first run (will block)
    const run1 = service.runOnce();
    // Give the first run a tick to set activeRun
    await new Promise((r) => setTimeout(r, 10));

    // Second run should be skipped due to overlap
    await service.runOnce();

    // Resolve the first run
    resolveFirst!();
    await run1;

    // Only the first run should have called processMessage
    expect(processMessageCalls).toHaveLength(1);
  });

  test("disabled config prevents start", () => {
    setHeartbeatConfig({ enabled: false });
    const service = createService();
    service.start();
    // No error, just a no-op. We can verify by calling stop which should also be a no-op.
    // The key assertion is that no timer is set (verified by stop not hanging).
    service.stop();
  });

  test("disabled config prevents runOnce", async () => {
    setHeartbeatConfig({ enabled: false });
    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(0);
  });

  test("force bypasses disabled config", async () => {
    setHeartbeatConfig({ enabled: false });
    const service = createService();
    await service.runOnce({ force: true });

    expect(processMessageCalls).toHaveLength(1);
  });

  test("force bypasses active hours guard", async () => {
    setHeartbeatConfig({ activeHoursStart: 9, activeHoursEnd: 17 });

    const service = createService({ getCurrentHour: () => 3 });
    await service.runOnce({ force: true });

    expect(processMessageCalls).toHaveLength(1);
  });

  test("force does not bypass overlap prevention", async () => {
    let resolveFirst: () => void;
    const firstPromise = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const service = createService({
      processMessage: async () => {
        await firstPromise;
        processMessageCalls.push({ conversationId: "slow", content: "slow" });
        return { messageId: "msg-1" };
      },
    });

    const run1 = service.runOnce({ force: true });
    await new Promise((r) => setTimeout(r, 10));

    const didRun = await service.runOnce({ force: true });
    expect(didRun).toBe(false);

    resolveFirst!();
    await run1;
    expect(processMessageCalls).toHaveLength(1);
  });

  test("successful run updates lastRunAt and nextRunAt", async () => {
    const service = createService();
    expect(service.lastRunAt).toBeNull();
    expect(service.nextRunAt).toBeNull();

    const before = Date.now();
    await service.runOnce();

    expect(service.lastRunAt).not.toBeNull();
    expect(service.lastRunAt!).toBeGreaterThanOrEqual(before);
    expect(service.nextRunAt).not.toBeNull();
    expect(service.nextRunAt!).toBeGreaterThanOrEqual(
      before + heartbeatConfig.intervalMs,
    );
  });

  test("resetTimer() pushes nextRunAt forward", () => {
    const service = createService();
    service.start();

    const firstNextRunAt = service.nextRunAt;
    expect(firstNextRunAt).not.toBeNull();

    // Simulate some time passing, then reset
    const before = Date.now();
    service.resetTimer();
    const afterReset = service.nextRunAt;

    expect(afterReset).not.toBeNull();
    // The new nextRunAt should be >= the interval from now
    expect(afterReset!).toBeGreaterThanOrEqual(
      before + heartbeatConfig.intervalMs,
    );
    service.stop();
  });

  test("resetTimer() is a no-op when heartbeat is not running", () => {
    const service = createService();
    // Don't call start() — heartbeat not running
    expect(service.nextRunAt).toBeNull();
    service.resetTimer();
    expect(service.nextRunAt).toBeNull();
  });

  test("resetTimer() is a no-op when heartbeat is disabled", () => {
    setHeartbeatConfig({ enabled: false });
    const service = createService();
    service.start();
    expect(service.nextRunAt).toBeNull();
    service.resetTimer();
    expect(service.nextRunAt).toBeNull();
  });

  test("passes callSite='heartbeatAgent' to processMessage", async () => {
    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].options).toMatchObject({
      callSite: "heartbeatAgent",
    });
  });

  test("processMessage receives callSite and trustContext", async () => {
    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].options).toMatchObject({
      callSite: "heartbeatAgent",
      trustContext: { sourceChannel: "cadet", trustClass: "guardian" },
    });
  });

  test("conversation surfaces to the sidebar on every successful run", async () => {
    const service = createService();

    await service.runOnce();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const conversationCreatedCalls = broadcastedMessages
      .filter((m) => m.type === "heartbeat_conversation_created")
      .map((m) => ({ conversationId: m.conversationId, title: m.title }));
    expect(conversationCreatedCalls).toEqual([
      { conversationId: "conv-1", title: "Heartbeat" },
    ]);
  });

  test("end-to-end: llm.callSites.heartbeatAgent.speed resolves to 'fast'", async () => {
    // Verifies the contract that PR 7 establishes: heartbeat passes
    // `callSite: 'heartbeatAgent'`, and the LLM resolver maps that to the
    // configured speed via `llm.callSites.heartbeatAgent`. The heartbeat
    // service itself doesn't call the resolver — that happens downstream in
    // the provider layer (see PR 5) — so this test asserts both halves of
    // the wiring: (a) the call site identifier flows through to
    // processMessage, and (b) the resolver maps that identifier to the
    // user's configured speed.
    const llm = LLMSchema.parse({
      callSites: {
        heartbeatAgent: { speed: "fast" },
      },
    });
    const service = createService();
    await service.runOnce();

    expect(processMessageCalls).toHaveLength(1);
    expect(getObjectProperty(processMessageCalls[0].options, "callSite")).toBe(
      "heartbeatAgent",
    );
    const resolved = resolveCallSiteConfig("heartbeatAgent", llm);
    expect(resolved.speed).toBe("fast");
  });

  describe("isShallowProfile", () => {
    test("returns true when IDENTITY.md is template and guardian persona is missing", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = null;

      expect(isShallowProfile()).toBe(true);
    });

    test("returns true when IDENTITY.md is template and guardian persona has only scaffold fields", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = SCAFFOLD_PERSONA;

      expect(isShallowProfile()).toBe(true);
    });

    test("returns true when IDENTITY.md is template and guardian persona is empty string", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = "";

      expect(isShallowProfile()).toBe(true);
    });

    test("returns false when IDENTITY.md has been customized", () => {
      writeFileSync(
        join(testWorkspaceDir, "IDENTITY.md"),
        "# IDENTITY.md\n\n- **Name:** Jarvis\n",
      );
      mockGuardianPersona = SCAFFOLD_PERSONA;

      expect(isShallowProfile()).toBe(false);
    });

    test("returns false when guardian persona has real content", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona =
        "# User Profile\n\n- Preferred name/reference: Alice\n- Work role: designer";

      expect(isShallowProfile()).toBe(false);
    });

    test("returns false when IDENTITY.md does not exist", () => {
      mockGuardianPersona = null;

      expect(isShallowProfile()).toBe(false);
    });
  });

  describe("relationship-depth prompt injection", () => {
    test("includes <relationship-depth> when profile is shallow", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = SCAFFOLD_PERSONA;

      const service = createService();
      const { prompt, includedReengagement } =
        service.buildPrompt("- Check things");

      expect(prompt).toContain("<relationship-depth>");
      expect(prompt).toContain("profile is still sparse");
      expect(includedReengagement).toBe(true);
    });

    test("omits <relationship-depth> when profile is not shallow", () => {
      writeFileSync(
        join(testWorkspaceDir, "IDENTITY.md"),
        "# IDENTITY.md\n\n- **Name:** Jarvis\n",
      );
      mockGuardianPersona = SCAFFOLD_PERSONA;

      const service = createService();
      const { prompt, includedReengagement } =
        service.buildPrompt("- Check things");

      expect(prompt).not.toContain("<relationship-depth>");
      expect(includedReengagement).toBe(false);
    });

    test("omits <relationship-depth> when cooldown has not elapsed", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = SCAFFOLD_PERSONA;
      // Write a recent timestamp to simulate cooldown not elapsed
      writeFileSync(
        join(testWorkspaceDir, ".reengagement-ts"),
        Date.now().toString(),
      );

      const service = createService();
      const { prompt, includedReengagement } =
        service.buildPrompt("- Check things");

      expect(prompt).not.toContain("<relationship-depth>");
      expect(includedReengagement).toBe(false);
    });

    test("includes <relationship-depth> when cooldown has elapsed", () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = SCAFFOLD_PERSONA;
      // Write a timestamp from 19 hours ago
      const nineteenHoursAgo = Date.now() - 19 * 60 * 60 * 1000;
      writeFileSync(
        join(testWorkspaceDir, ".reengagement-ts"),
        nineteenHoursAgo.toString(),
      );

      const service = createService();
      const { prompt, includedReengagement } =
        service.buildPrompt("- Check things");

      expect(prompt).toContain("<relationship-depth>");
      expect(includedReengagement).toBe(true);
    });

    test("does not record timestamp when processMessage fails", async () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = SCAFFOLD_PERSONA;

      const service = createService({
        processMessage: async () => {
          throw new Error("LLM timeout");
        },
      });

      await service.runOnce();

      // The reengagement timestamp file should NOT exist since delivery failed
      const tsPath = join(testWorkspaceDir, ".reengagement-ts");
      expect(existsSync(tsPath)).toBe(false);
    });

    test("records timestamp after successful delivery", async () => {
      writeFileSync(join(testWorkspaceDir, "IDENTITY.md"), IDENTITY_TEMPLATE);
      mockGuardianPersona = SCAFFOLD_PERSONA;

      const service = createService();
      await service.runOnce();

      // The reengagement timestamp file should exist after successful delivery
      const tsPath = join(testWorkspaceDir, ".reengagement-ts");
      expect(existsSync(tsPath)).toBe(true);
    });
  });

  describe("credential health gating", () => {
    test("prompt includes credential-status when providers are unhealthy", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check email", ["google"]);

      expect(prompt).toContain("<credential-status>");
      expect(prompt).toContain("google");
      expect(prompt).toContain(
        "Do NOT attempt to use tools for these providers",
      );
    });

    test("prompt omits credential-status when all providers are healthy", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check email", []);

      expect(prompt).not.toContain("<credential-status>");
    });

    test("prompt lists multiple unhealthy providers", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [
        "google",
        "slack",
      ]);

      expect(prompt).toContain(
        "google (integration, acts as the connected person), slack (integration, acts as the connected person)",
      );
    });

    test("prompt tells an integration apart from the channel bot of the same name", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", ["slack"]);

      expect(prompt).toContain(
        "slack (integration, acts as the connected person)",
      );
      expect(prompt).not.toContain("slack_channel");
      expect(prompt).toContain("A channel bot is the assistant's own identity");

      const bot = service.buildPrompt("- Check things", ["slack_channel"]);
      expect(bot.prompt).toContain("slack_channel (the slack channel bot)");
    });
  });

  describe("transient credential health suppression", () => {
    function makeUnhealthyResult(
      overrides: Partial<CredentialHealthResult> = {},
    ): CredentialHealthResult {
      return {
        connectionId: overrides.connectionId ?? "conn-1",
        provider: overrides.provider ?? "google",
        accountInfo: overrides.accountInfo ?? "user@example.com",
        status: overrides.status ?? "missing_token",
        details: overrides.details ?? "Token not found",
        missingScopes: overrides.missingScopes ?? [],
        canAutoRecover: overrides.canAutoRecover ?? false,
      };
    }

    test("unreachable credentials do not trigger notifications", async () => {
      mockCredentialHealthReport = {
        checkedAt: Date.now(),
        results: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
        unhealthy: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
      };

      const service = createService();
      await service.runOnce();

      // No notification signals should have been emitted for unreachable
      expect(emittedNotificationSignals).toHaveLength(0);
    });

    test("unreachable credentials do not block provider tools in heartbeat prompt", async () => {
      mockCredentialHealthReport = {
        checkedAt: Date.now(),
        results: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
        unhealthy: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
      };

      const service = createService();
      await service.runOnce();

      // The prompt should NOT contain <credential-status> since unreachable
      // is not a hard failure and should not tell the LLM to skip providers
      expect(processMessageCalls).toHaveLength(1);
      expect(processMessageCalls[0].content).not.toContain(
        "<credential-status>",
      );
    });

    test("unreachable credentials log a warning", async () => {
      mockCredentialHealthReport = {
        checkedAt: Date.now(),
        results: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
        unhealthy: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
      };

      const service = createService();
      await service.runOnce();

      // Logger warn should have been called with unreachableCount
      const unreachableWarns = loggerWarnCalls.filter(
        (call) => "unreachableCount" in call,
      );
      expect(unreachableWarns).toHaveLength(1);
      expect(unreachableWarns[0].unreachableCount).toBe(1);
    });

    test("missing_token still notifies and blocks provider tools", async () => {
      mockCredentialHealthReport = {
        checkedAt: Date.now(),
        results: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "missing_token",
            details: "Token not found in keychain",
          }),
        ],
        unhealthy: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "missing_token",
            details: "Token not found in keychain",
          }),
        ],
      };

      const service = createService();
      await service.runOnce();

      // Should have emitted a notification for missing_token
      expect(emittedNotificationSignals).toHaveLength(1);
      expect(emittedNotificationSignals[0].contextPayload.status).toBe(
        "missing_token",
      );
      expect(emittedNotificationSignals[0].contextPayload.provider).toBe(
        "google",
      );

      // Prompt should include <credential-status> blocking google
      expect(processMessageCalls).toHaveLength(1);
      expect(processMessageCalls[0].content).toContain("<credential-status>");
      expect(processMessageCalls[0].content).toContain("google");
    });

    test("mixed report notifies only actionable failures, not unreachable", async () => {
      mockCredentialHealthReport = {
        checkedAt: Date.now(),
        results: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
          makeUnhealthyResult({
            connectionId: "conn-slack",
            provider: "slack",
            status: "revoked",
            details: "Token was revoked by user",
          }),
          makeUnhealthyResult({
            connectionId: "conn-github",
            provider: "github",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
        unhealthy: [
          makeUnhealthyResult({
            connectionId: "conn-google",
            provider: "google",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
          makeUnhealthyResult({
            connectionId: "conn-slack",
            provider: "slack",
            status: "revoked",
            details: "Token was revoked by user",
          }),
          makeUnhealthyResult({
            connectionId: "conn-github",
            provider: "github",
            status: "unreachable",
            details: "CES backend unavailable",
          }),
        ],
      };

      const service = createService();
      await service.runOnce();

      // Only the revoked credential should trigger a notification
      expect(emittedNotificationSignals).toHaveLength(1);
      expect(emittedNotificationSignals[0].contextPayload.provider).toBe(
        "slack",
      );
      expect(emittedNotificationSignals[0].contextPayload.status).toBe(
        "revoked",
      );

      // Only slack (revoked = hard failure) should appear in credential-status
      expect(processMessageCalls).toHaveLength(1);
      expect(processMessageCalls[0].content).toContain("<credential-status>");
      expect(processMessageCalls[0].content).toContain("slack");
      // google and github are unreachable — should NOT be in credential-status
      expect(processMessageCalls[0].content).not.toContain("google");
      expect(processMessageCalls[0].content).not.toContain("github");

      // Should have logged a warning about the 2 unreachable credentials
      const unreachableWarns = loggerWarnCalls.filter(
        (call) => "unreachableCount" in call,
      );
      expect(unreachableWarns).toHaveLength(1);
      expect(unreachableWarns[0].unreachableCount).toBe(2);
    });
  });

  describe("cron scheduling mode", () => {
    test("start() with cronExpression sets nextRunAt to cron occurrence, not now+intervalMs", () => {
      const cronNextRunAt = Date.now() + 7_200_000; // 2 hours from now
      mockComputeNextRunAtResult = cronNextRunAt;
      setHeartbeatConfig({
        cronExpression: "0 9,12,15,18 * * *",
        timezone: "America/New_York",
      });

      const service = createService();
      service.start();

      expect(service.nextRunAt).toBe(cronNextRunAt);
      // Should NOT be now + intervalMs
      expect(service.nextRunAt).not.toBeCloseTo(
        Date.now() + heartbeatConfig.intervalMs,
        -3,
      );
      service.stop();
    });

    test("runOnce() does not call scheduleNextRun(intervalMs) in cron mode — nextRunAt is not clobbered", async () => {
      const cronNextRunAt = Date.now() + 7_200_000;
      mockComputeNextRunAtResult = cronNextRunAt;
      setHeartbeatConfig({ cronExpression: "0 9,12,15,18 * * *" });

      const service = createService();
      service.start();

      // nextRunAt should be the cron time before runOnce
      expect(service.nextRunAt).toBe(cronNextRunAt);

      await service.runOnce();

      // After runOnce(), nextRunAt should still reflect a cron time, not now + intervalMs.
      // The finally chain in scheduleNextCronRun recalculates it, but the runOnce()
      // finally block should NOT have called scheduleNextRun(intervalMs).
      // Since our mock always returns cronNextRunAt, nextRunAt should remain that value.
      expect(service.nextRunAt).toBe(cronNextRunAt);
      service.stop();
    });

    test("after runOnce() rejects in cron mode, the next cron run is still scheduled via finally", async () => {
      const cronNextRunAt = Date.now() + 7_200_000;
      mockComputeNextRunAtResult = cronNextRunAt;
      setHeartbeatConfig({ cronExpression: "0 9,12,15,18 * * *" });

      const service = createService({
        processMessage: async () => {
          throw new Error("LLM down");
        },
      });
      service.start();

      await service.runOnce();

      // Even though executeRun failed, the service should still have a nextRunAt
      // set to the cron occurrence (the finally chain reschedules)
      expect(service.nextRunAt).toBe(cronNextRunAt);
      service.stop();
    });

    test("resetTimer() in cron mode recomputes from the current time", () => {
      const firstCronTime = Date.now() + 3_600_000;
      mockComputeNextRunAtResult = firstCronTime;
      setHeartbeatConfig({ cronExpression: "0 9,12,15,18 * * *" });

      const service = createService();
      service.start();
      expect(service.nextRunAt).toBe(firstCronTime);

      // Simulate time passing and a new cron occurrence
      const secondCronTime = Date.now() + 5_400_000;
      mockComputeNextRunAtResult = secondCronTime;

      service.resetTimer();
      expect(service.nextRunAt).toBe(secondCronTime);
      service.stop();
    });

    test("reconfigure() switches from interval to cron mode", () => {
      const service = createService();
      // Start in interval mode
      service.start();
      const intervalNextRunAt = service.nextRunAt;
      expect(intervalNextRunAt).not.toBeNull();

      // Reconfigure to cron mode
      const cronNextRunAt = Date.now() + 7_200_000;
      mockComputeNextRunAtResult = cronNextRunAt;
      setHeartbeatConfig({ cronExpression: "0 9,12,15,18 * * *" });
      service.reconfigure();

      expect(service.nextRunAt).toBe(cronNextRunAt);
      service.stop();
    });

    test("reconfigure() switches from cron to interval mode", () => {
      const cronNextRunAt = Date.now() + 7_200_000;
      mockComputeNextRunAtResult = cronNextRunAt;
      setHeartbeatConfig({ cronExpression: "0 9,12,15,18 * * *" });

      const service = createService();
      service.start();
      expect(service.nextRunAt).toBe(cronNextRunAt);

      // Reconfigure to interval mode
      setHeartbeatConfig({ cronExpression: null });
      const before = Date.now();
      service.reconfigure();

      expect(service.nextRunAt).not.toBeNull();
      expect(service.nextRunAt!).toBeGreaterThanOrEqual(
        before + heartbeatConfig.intervalMs,
      );
      service.stop();
    });

    test("active hours guard uses cron timezone when configured", async () => {
      setHeartbeatConfig({
        cronExpression: "0 9,12,15,18 * * *",
        timezone: "America/Los_Angeles",
        activeHoursStart: 8,
        activeHoursEnd: 22,
      });
      mockComputeNextRunAtResult = Date.now() + 3_600_000;

      // 23:00 UTC = 16:00 PDT, inside 8-22 Pacific.
      const service = createService({
        now: () => new Date("2026-09-08T23:00:00Z"),
        getCurrentHour: () => 23,
      });
      service.start();
      const result = await service.runOnce();
      expect(result).toBe(true);
      expect(processMessageCalls).toHaveLength(1);
      service.stop();
    });

    test("active hours guard falls back to getCurrentHour when no timezone is known", async () => {
      setHeartbeatConfig({
        cronExpression: "0 9,12,15,18 * * *",
        timezone: null,
        activeHoursStart: 9,
        activeHoursEnd: 17,
      });
      mockComputeNextRunAtResult = Date.now() + 3_600_000;

      // getCurrentHour returns 3 (outside 9-17 window), so runOnce should skip
      const service = createService({ getCurrentHour: () => 3 });
      service.start();
      const result = await service.runOnce();
      expect(result).toBe(false);
      expect(processMessageCalls).toHaveLength(0);
      service.stop();
    });

    test("runtime fallback: computeNextRunAt throws, service falls back to interval mode", () => {
      mockComputeNextRunAtError = new Error("No upcoming runs");
      setHeartbeatConfig({ cronExpression: "0 9,12,15,18 * * *" });

      const service = createService();
      service.start();

      // Should have fallen back to interval mode — nextRunAt should be ~now + intervalMs
      expect(service.nextRunAt).not.toBeNull();
      const expectedMin = Date.now() + heartbeatConfig.intervalMs - 100;
      expect(service.nextRunAt!).toBeGreaterThanOrEqual(expectedMin);

      // Should have logged a warning about the fallback
      const fallbackWarns = loggerWarnCalls.filter((call) => "err" in call);
      expect(fallbackWarns.length).toBeGreaterThanOrEqual(1);
      service.stop();
    });

    test("null cronExpression behaves identically to current fixed-interval mode", () => {
      setHeartbeatConfig({ cronExpression: null });

      const service = createService();
      const before = Date.now();
      service.start();

      expect(service.nextRunAt).not.toBeNull();
      expect(service.nextRunAt!).toBeGreaterThanOrEqual(
        before + heartbeatConfig.intervalMs,
      );
      // computeNextRunAt should not have been called
      expect(computeNextRunAtCallCount).toBe(0);
      service.stop();
    });
  });

  describe("heartbeat run store instrumentation", () => {
    test("successful run: pending → running → ok with conversationId", async () => {
      const service = createService();
      await service.runOnce();

      expect(mockStartHeartbeatRun).toHaveBeenCalledTimes(1);
      expect(mockCompleteHeartbeatRun).toHaveBeenCalledTimes(1);
      expect(mockCompleteHeartbeatRun).toHaveBeenCalledWith("mock-run-id", {
        status: "ok",
        conversationId: "conv-1",
      });
    });

    test("failed run: pending → running → error preserving conversationId", async () => {
      const service = createService({
        processMessage: async () => {
          throw new Error("LLM timeout");
        },
      });

      await service.runOnce();

      expect(mockStartHeartbeatRun).toHaveBeenCalledTimes(1);
      expect(mockCompleteHeartbeatRun).toHaveBeenCalledTimes(1);
      expect(mockCompleteHeartbeatRun).toHaveBeenCalledWith("mock-run-id", {
        status: "error",
        conversationId: "conv-1",
        error: "LLM timeout",
      });
    });

    test("active-hours skip calls skipHeartbeatRun", async () => {
      setHeartbeatConfig({ activeHoursStart: 9, activeHoursEnd: 17 });

      const service = createService({ getCurrentHour: () => 3 });
      service.start();
      await service.runOnce();

      expect(mockSkipHeartbeatRun).toHaveBeenCalledWith(
        "mock-run-id",
        "outside_active_hours",
      );
      service.stop();
    });

    test("overlap skip calls skipHeartbeatRun", async () => {
      let resolveFirst: () => void;
      const firstPromise = new Promise<void>((r) => {
        resolveFirst = r;
      });

      const service = createService({
        processMessage: async () => {
          await firstPromise;
          return { messageId: "msg-1" };
        },
      });

      // Start first run (will block)
      const run1 = service.runOnce();
      await new Promise((r) => setTimeout(r, 10));

      // Start service so the second runOnce has a pending row
      service.start();
      mockSkipHeartbeatRun.mockClear();

      // Second run should be skipped due to overlap
      await service.runOnce();

      expect(mockSkipHeartbeatRun).toHaveBeenCalledWith(
        "mock-run-id",
        "overlap",
      );

      resolveFirst!();
      await run1;
      service.stop();
    });

    test("start() calls markStaleRunsAsMissed and markStaleRunningAsError", () => {
      const service = createService();
      service.start();

      expect(mockMarkStaleRunsAsMissed).toHaveBeenCalledTimes(1);
      expect(mockMarkStaleRunningAsError).toHaveBeenCalledTimes(1);
      service.stop();
    });

    test("scheduleNextRun supersedes old pending row before creating new one", () => {
      const service = createService();
      service.start();

      // start() called scheduleNextRun which set _pendingRunId.
      // Calling resetTimer triggers another scheduleNextRun which
      // should supersede the existing pending row before inserting
      // a new one.
      const callOrder: string[] = [];
      mockSupersedePendingRun.mockImplementation(() => {
        callOrder.push("supersede");
        return true;
      });
      mockInsertPendingHeartbeatRun.mockImplementation(() => {
        callOrder.push("insert");
        return "mock-run-id";
      });

      service.resetTimer();

      // resetTimer's scheduleNextRun should supersede then insert
      expect(callOrder.filter((c) => c === "supersede").length).toBeGreaterThan(
        0,
      );
      const firstSupersede = callOrder.indexOf("supersede");
      const firstInsert = callOrder.indexOf("insert");
      expect(firstSupersede).toBeLessThan(firstInsert);

      service.stop();
    });

    test("resetTimer() supersedes pending row", () => {
      const service = createService();
      service.start();

      mockSupersedePendingRun.mockClear();
      service.resetTimer();

      // resetTimer calls scheduleNextRun which supersedes existing pending
      expect(mockSupersedePendingRun).toHaveBeenCalled();
      service.stop();
    });

    test("force run creates its own pending row, does not consume scheduled one", async () => {
      const service = createService();
      service.start();

      // Clear to track only the force run's calls
      mockInsertPendingHeartbeatRun.mockClear();

      await service.runOnce({ force: true });

      // Force run should have called insertPendingHeartbeatRun for itself
      // (at least once for its own row, plus the scheduleNextRun in finally)
      expect(mockInsertPendingHeartbeatRun).toHaveBeenCalled();

      // The scheduled pending row (from start()) should NOT have been consumed
      // by the force run — force creates its own
      service.stop();
    });

    test("disabled config with stale pending row skips it as disabled", async () => {
      const service = createService();
      service.start();

      // Now disable config and call runOnce — should skip the pending row
      setHeartbeatConfig({ enabled: false });
      mockSkipHeartbeatRun.mockClear();

      await service.runOnce();

      expect(mockSkipHeartbeatRun).toHaveBeenCalledWith(
        "mock-run-id",
        "disabled",
      );
      service.stop();
    });

    test("stop() supersedes outstanding pending row", async () => {
      const service = createService();
      service.start();

      mockSupersedePendingRun.mockClear();
      await service.stop();

      expect(mockSupersedePendingRun).toHaveBeenCalledWith("mock-run-id");
    });

    // Note: the heartbeat-specific behavior on timeout is the trivial
    // `errorKind === "timeout" ? "timeout" : "error"` mapping. The runner
    // owns the actual timeout race (covered in
    // `background-job-runner.test.ts`), so we don't reproduce its
    // setTimeout-based timing here — fake timers don't reliably propagate
    // into the runner's module scope across bun versions.

    test("failure emits activity.failed notification with errorKind exception", async () => {
      const service = createService({
        processMessage: async () => {
          throw new Error("web_search outage");
        },
      });

      await service.runOnce();

      const failSignals = emittedNotificationSignals.filter(
        (s) => s.sourceEventName === "activity.failed",
      );
      expect(failSignals).toHaveLength(1);
      const signal = failSignals[0]!;
      expect(signal.contextPayload.jobName).toBe("heartbeat");
      expect(signal.contextPayload.errorKind).toBe("exception");
      expect(signal.contextPayload.errorMessage).toContain("web_search outage");
      expect(signal.attentionHints?.urgency).toBe("medium");
      expect(signal.attentionHints?.isAsyncBackground).toBe(true);
    });

    test("start() emits activity.failed notification when stale rows exist", () => {
      mockMarkStaleRunsAsMissed.mockImplementation(() => 2);
      mockMarkStaleRunningAsError.mockImplementation(() => 1);

      const service = createService();
      service.start();

      const missedSignals = emittedNotificationSignals.filter(
        (s) => s.sourceEventName === "activity.failed",
      );
      expect(missedSignals).toHaveLength(1);
      const signal = missedSignals[0]!;
      expect(signal.dedupeKey).toContain("activity-failed:heartbeat-missed:");
      expect(signal.contextPayload.jobName).toBe("heartbeat");
      const errorMessage = z.string().parse(signal.contextPayload.errorMessage);
      expect(errorMessage).toContain("3");
      expect(signal.attentionHints?.urgency).toBe("medium");

      service.stop();
    });

    test("start() does not emit notification when counts are 0", () => {
      mockMarkStaleRunsAsMissed.mockImplementation(() => 0);
      mockMarkStaleRunningAsError.mockImplementation(() => 0);

      const service = createService();
      service.start();

      const missedSignals = emittedNotificationSignals.filter(
        (s) => s.sourceEventName === "activity.failed",
      );
      expect(missedSignals).toHaveLength(0);
      service.stop();
    });
  });

  describe("early heartbeat nudge", () => {
    test("includes <early-heartbeat> when completedRunCount is 0", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [], 0);

      expect(prompt).toContain("<early-heartbeat>");
      expect(prompt).toContain("first heartbeats");
    });

    test("includes <early-heartbeat> when completedRunCount is 2", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [], 2);

      expect(prompt).toContain("<early-heartbeat>");
    });

    test("omits <early-heartbeat> when completedRunCount is 3", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [], 3);

      expect(prompt).not.toContain("<early-heartbeat>");
    });

    test("omits <early-heartbeat> when completedRunCount is 10", () => {
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [], 10);

      expect(prompt).not.toContain("<early-heartbeat>");
    });

    test("executeRun passes completed run count to buildPrompt", async () => {
      mockCountCompletedHeartbeatRuns.mockImplementation(() => 0);

      const service = createService();
      await service.runOnce();

      expect(processMessageCalls).toHaveLength(1);
      expect(processMessageCalls[0].content).toContain("<early-heartbeat>");
    });

    test("executeRun omits nudge when enough runs have completed", async () => {
      mockCountCompletedHeartbeatRuns.mockImplementation(() => 5);

      const service = createService();
      await service.runOnce();

      expect(processMessageCalls).toHaveLength(1);
      expect(processMessageCalls[0].content).not.toContain("<early-heartbeat>");
    });
  });

  describe("configurable disposition", () => {
    test("injects the configured disposition inside <heartbeat-disposition>", () => {
      setHeartbeatConfig({ disposition: "Marker text from config." });
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [], 10);

      expect(prompt).toContain(
        "<heartbeat-disposition>\nMarker text from config.\n</heartbeat-disposition>",
      );
    });

    test("omits the block when disposition is empty", () => {
      setHeartbeatConfig({ disposition: "" });
      const service = createService();
      const { prompt } = service.buildPrompt("- Check things", [], 10);

      expect(prompt).not.toContain("<heartbeat-disposition>");
    });
  });
});

describe("shouldRescheduleHeartbeatForTimezoneChange", () => {
  test("reschedules cron heartbeats when the fallback user timezone changes", () => {
    expect(
      shouldRescheduleHeartbeatForTimezoneChange(
        {
          ui: { userTimezone: "America/New_York" },
          heartbeat: { cronExpression: "0 9 * * *" },
        },
        {
          ui: { userTimezone: "America/Los_Angeles" },
          heartbeat: { cronExpression: "0 9 * * *" },
        },
      ),
    ).toBe(true);
  });

  test("ignores ui timezone changes in interval mode", () => {
    expect(
      shouldRescheduleHeartbeatForTimezoneChange(
        { ui: { userTimezone: "America/New_York" }, heartbeat: {} },
        {
          ui: { userTimezone: "America/Los_Angeles" },
          heartbeat: {},
        },
      ),
    ).toBe(false);
  });

  test("ignores ui timezone changes when heartbeat.timezone is set", () => {
    expect(
      shouldRescheduleHeartbeatForTimezoneChange(
        {
          ui: { userTimezone: "America/New_York" },
          heartbeat: {
            cronExpression: "0 9 * * *",
            timezone: "UTC",
          },
        },
        {
          ui: { userTimezone: "America/Los_Angeles" },
          heartbeat: {
            cronExpression: "0 9 * * *",
            timezone: "UTC",
          },
        },
      ),
    ).toBe(false);
  });
});

// Mock runBackgroundJob — HeartbeatService now delegates the
// bootstrap/processMessage/timeout/failure-emit boundary to it.
const STUB_CONVERSATION_ID = "conv-heartbeat-test";

interface RunBackgroundJobCall {
  jobName: string;
  source: string;
  prompt: string;
  trustContext: { sourceChannel: string; trustClass: string };
  callSite: string;
  timeoutMs: number;
  origin: string;
  groupId?: string;
  onConversationCreated?: (id: string) => void;
}

const runBackgroundJobCalls: RunBackgroundJobCall[] = [];
let runBackgroundJobImpl: (opts: RunBackgroundJobCall) => Promise<{
  conversationId: string;
  ok: boolean;
  error?: Error;
  errorKind?: string;
}> = async () => ({
  conversationId: STUB_CONVERSATION_ID,
  ok: true,
});

const backgroundJobStub = {
  runBackgroundJob: async (opts: RunBackgroundJobCall) => {
    runBackgroundJobCalls.push(opts);
    // Mirror the real runner's contract: fire onConversationCreated with the
    // bootstrap-returned id BEFORE the job's processMessage finishes. Stub
    // it here so HeartbeatService tests can observe sidebar timing.
    opts.onConversationCreated?.(STUB_CONVERSATION_ID);
    return runBackgroundJobImpl(opts);
  },
};

// Stub the heartbeat-run-store so the tests don't need a populated SQLite
// schema. Each function is a no-op that returns sensible defaults.
let heartbeatRunIdCounter = 0;
let lastRunAtFromHistory: number | null = null;
const skipHeartbeatRunCalls: Array<{ runId: string; reason: string }> = [];
const completeHeartbeatRunCalls: Array<{
  runId: string;
  result: { status: string; error?: string };
}> = [];
const runStoreStub = {
  insertPendingHeartbeatRun: () => `heartbeat-run-${++heartbeatRunIdCounter}`,
  startHeartbeatRun: () => true,
  completeHeartbeatRun: (
    runId: string,
    result: { status: string; error?: string },
  ) => {
    completeHeartbeatRunCalls.push({ runId, result });
    return true;
  },
  skipHeartbeatRun: (runId: string, reason: string) => {
    skipHeartbeatRunCalls.push({ runId, reason });
  },
  supersedePendingRun: () => {},
  markStaleRunsAsMissed: () => 0,
  markStaleRunningAsError: () => 0,
  countCompletedHeartbeatRuns: () => 10,
  countCompletedRunsToday: () => 0,
  countRecentConsecutiveRuns: () => 0,
  getLastHeartbeatRunAt: () => lastRunAtFromHistory,
};

// Stub the drain quiesce lease so tests can flip it without a database.
// Defaults to INACTIVE so existing tests keep passing.
const realLifecycleQuiesce =
  await import("../persistence/lifecycle-quiesce.js");
let quiesceLeaseActive = false;
mock.module("../persistence/lifecycle-quiesce.js", () => ({
  ...realLifecycleQuiesce,
  isLifecycleQuiesced: () => quiesceLeaseActive,
}));

const { HeartbeatConfigSchema } =
  await import("../config/schemas/heartbeat.js");
// LLM spend per conversation, read by the service through its
// `readConversationCostUsd` dependency.
const conversationSpendUsd = new Map<string, number>();
function recordHeartbeatSpend(costUsd: number): void {
  conversationSpendUsd.set(
    STUB_CONVERSATION_ID,
    (conversationSpendUsd.get(STUB_CONVERSATION_ID) ?? 0) + costUsd,
  );
}
function serviceWithSpend() {
  return new HeartbeatService({
    readConversationCostUsd: (id) => conversationSpendUsd.get(id) ?? 0,
  });
}

describe("heartbeat with stubbed background jobs", () => {
  beforeAll(() => {
    mock.module("../runtime/background-job-runner.js", () => backgroundJobStub);
    mock.module("./heartbeat-run-store.js", () => runStoreStub);
    mockCheckAllCredentialsFail = false;
    mockCredentialHealthReport = null;
    mockGuardianPersona = null;
  });
  let origWorkspaceDir: string | undefined;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "cadet-hb-svc-"));
    origWorkspaceDir = process.env.CADET_WORKSPACE_DIR;
    process.env.CADET_WORKSPACE_DIR = workspaceDir;
    publishSpy.mockClear();
    broadcastedMessages.length = 0;
    onBroadcast = null;
    runBackgroundJobCalls.length = 0;
    skipHeartbeatRunCalls.length = 0;
    completeHeartbeatRunCalls.length = 0;
    lastRunAtFromHistory = null;
    preFirstMessageGateOpen = true;
    conversationSpendUsd.clear();
    seedHeartbeat();
    runBackgroundJobImpl = async () => ({
      conversationId: STUB_CONVERSATION_ID,
      ok: true,
    });
  });

  afterEach(() => {
    if (origWorkspaceDir === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = origWorkspaceDir;
    }
    try {
      rmSync(workspaceDir, { recursive: true, force: true });
    } catch {
      // best-effort
    }
  });

  describe("HeartbeatService", () => {
    test("invokes runBackgroundJob with expected options on each tick", async () => {
      const service = new HeartbeatService();

      await service.runOnce({ force: true });

      expect(runBackgroundJobCalls).toHaveLength(1);
      const call = runBackgroundJobCalls[0]!;
      expect(call.jobName).toBe("heartbeat");
      expect(call.source).toBe("heartbeat");
      expect(call.callSite).toBe("heartbeatAgent");
      expect(call.origin).toBe("heartbeat");
      // groupId is intentionally NOT passed — `system:background` is the
      // runner's default, so passing it explicitly was redundant.
      expect(call.groupId).toBeUndefined();
      expect(call.timeoutMs).toBeGreaterThan(0);
      expect(call.trustContext).toEqual({
        sourceChannel: "cadet",
        trustClass: "guardian",
      });
      expect(call.prompt).toContain("<heartbeat-checklist>");
      expect(call.prompt).toContain("<heartbeat-disposition>");
    });

    test("lastRunAt rehydrates from run history when unset in memory", async () => {
      const historicalRunAt = Date.now() - 60 * 60 * 1000;
      lastRunAtFromHistory = historicalRunAt;

      const service = new HeartbeatService();
      expect(service.lastRunAt).toBe(historicalRunAt);

      // An in-process run takes over from the rehydrated value.
      await service.runOnce({ force: true });
      expect(service.lastRunAt).toBeGreaterThan(historicalRunAt);
    });

    test("lastRunAt is null when no run has ever executed", () => {
      lastRunAtFromHistory = null;
      const service = new HeartbeatService();
      expect(service.lastRunAt).toBeNull();
    });

    test("fires onConversationCreated synchronously via the runner BEFORE the runner returns", async () => {
      const created: Array<{ conversationId: string; title: string }> = [];
      let runnerHasResolved = false;
      let callbackFiredBeforeRunnerResolved = false;

      runBackgroundJobImpl = async () => {
        // Force the runner to take longer than the synchronous callback so
        // we can verify the SSE entry is created before the job finishes.
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        runnerHasResolved = true;
        return { conversationId: STUB_CONVERSATION_ID, ok: true };
      };

      onBroadcast = (msg) => {
        if (msg.type === "heartbeat_conversation_created") {
          if (
            typeof msg.conversationId !== "string" ||
            typeof msg.title !== "string"
          ) {
            throw new Error(
              "Expected the heartbeat event to name the conversation",
            );
          }
          created.push({
            conversationId: msg.conversationId,
            title: msg.title,
          });
          callbackFiredBeforeRunnerResolved = !runnerHasResolved;
        }
      };

      const service = new HeartbeatService();

      await service.runOnce({ force: true });

      expect(created).toEqual([
        { conversationId: STUB_CONVERSATION_ID, title: "Heartbeat" },
      ]);
      expect(callbackFiredBeforeRunnerResolved).toBe(true);
    });

    test("does not race processMessage with an outer timeout — runner timeout is authoritative", async () => {
      // If the heartbeat were still running an outer Promise.race, a
      // long-running runner would surface as a 'Heartbeat execution timed out'
      // log entry. With the outer race removed, runOnce just awaits the
      // runner and returns whatever it produces.
      let runnerCompleted = false;
      runBackgroundJobImpl = async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        runnerCompleted = true;
        return { conversationId: STUB_CONVERSATION_ID, ok: true };
      };

      const service = new HeartbeatService();

      await service.runOnce({ force: true });

      expect(runnerCompleted).toBe(true);
    });

    test("records the failure on the run when the runner reports ok=false", async () => {
      runBackgroundJobImpl = async () => ({
        conversationId: STUB_CONVERSATION_ID,
        ok: false,
        error: new Error("LLM call failed"),
        errorKind: "exception",
      });

      const service = new HeartbeatService();

      await service.runOnce({ force: true });

      expect(completeHeartbeatRunCalls).toEqual([
        {
          runId: expect.any(String),
          result: expect.objectContaining({
            status: "error",
            error: "LLM call failed",
          }),
        },
      ]);
    });

    test("scheduled run skips with reason 'pre_first_user_message' when the user has not yet interacted", async () => {
      preFirstMessageGateOpen = false;
      const service = new HeartbeatService();
      // start() seeds `_pendingRunId` via `scheduleNextRun` so the skip is
      // recorded with the pending run id. Without start() the test still
      // passes the no-LLM-call assertion but the skip record would be a
      // silent miss (the same `if (runId)` guard the existing "disabled"
      // branch uses).
      service.start();
      skipHeartbeatRunCalls.length = 0;

      try {
        // A non-forced runOnce simulates the interval timer firing.
        const result = await service.runOnce({ force: false });

        expect(result).toBe(false);
        expect(runBackgroundJobCalls).toHaveLength(0);
        expect(
          skipHeartbeatRunCalls.some(
            (c) => c.reason === "pre_first_user_message",
          ),
        ).toBe(true);
      } finally {
        await service.stop();
      }
    });

    test("forced run bypasses the pre-first-message gate (manual operator action)", async () => {
      preFirstMessageGateOpen = false;
      const service = new HeartbeatService();

      await service.runOnce({ force: true });

      expect(runBackgroundJobCalls).toHaveLength(1);
      expect(
        skipHeartbeatRunCalls.some(
          (c) => c.reason === "pre_first_user_message",
        ),
      ).toBe(false);
    });

    test("scheduled run skips with reason 'quiesced' while the drain lease is active", async () => {
      quiesceLeaseActive = true;
      const service = new HeartbeatService();
      service.start();
      skipHeartbeatRunCalls.length = 0;

      try {
        const result = await service.runOnce({ force: false });

        expect(result).toBe(false);
        expect(runBackgroundJobCalls).toHaveLength(0);
        expect(skipHeartbeatRunCalls.some((c) => c.reason === "quiesced")).toBe(
          true,
        );
      } finally {
        await service.stop();
        quiesceLeaseActive = false;
      }
    });

    test("forced run bypasses the quiesce gate (manual operator action)", async () => {
      quiesceLeaseActive = true;
      const service = new HeartbeatService();

      try {
        await service.runOnce({ force: true });

        expect(runBackgroundJobCalls).toHaveLength(1);
        expect(skipHeartbeatRunCalls.some((c) => c.reason === "quiesced")).toBe(
          false,
        );
      } finally {
        quiesceLeaseActive = false;
      }
    });

    describe("max consecutive runs cap", () => {
      test("skips with reason 'max_consecutive_runs' after the cap is hit", async () => {
        seedHeartbeat({ maxConsecutiveRuns: 2 });
        const service = new HeartbeatService();

        expect(await service.runOnce({ force: false })).toBe(true);
        expect(await service.runOnce({ force: false })).toBe(true);
        expect(await service.runOnce({ force: false })).toBe(false);

        expect(runBackgroundJobCalls).toHaveLength(2);
        expect(
          skipHeartbeatRunCalls.some(
            (c) => c.reason === "max_consecutive_runs",
          ),
        ).toBe(true);
      });

      test("resetTimer() clears the counter so auto runs resume", async () => {
        seedHeartbeat({ maxConsecutiveRuns: 1 });
        const service = new HeartbeatService();
        service.start();
        try {
          await service.runOnce({ force: false });
          expect(await service.runOnce({ force: false })).toBe(false);

          service.resetTimer();
          expect(await service.runOnce({ force: false })).toBe(true);
          expect(runBackgroundJobCalls).toHaveLength(2);
        } finally {
          await service.stop();
        }
      });

      test("resetTimer() during an in-flight run is not undone by that run's increment", async () => {
        // Regression: if a guardian message arrives mid-run, `resetTimer()`
        // zeroes the counter but the in-flight run's `finally` block used to
        // unconditionally `_consecutiveRuns++`, leaving the counter at 1 and
        // tripping the cap-at-1 path one auto run too early.
        seedHeartbeat({ maxConsecutiveRuns: 1 });

        let releaseInflight: () => void = () => {};
        const inflight = new Promise<void>((resolve) => {
          releaseInflight = resolve;
        });
        runBackgroundJobImpl = async () => {
          await inflight;
          return { conversationId: STUB_CONVERSATION_ID, ok: true };
        };

        const service = new HeartbeatService();
        service.start();
        try {
          const runPromise = service.runOnce({ force: false });
          // Guardian message arrives while the run is still executing.
          service.resetTimer();
          releaseInflight();
          expect(await runPromise).toBe(true);

          // The reset during the in-flight run must survive: the next auto run
          // should proceed because the counter is still 0, not 1.
          runBackgroundJobImpl = async () => ({
            conversationId: STUB_CONVERSATION_ID,
            ok: true,
          });
          expect(await service.runOnce({ force: false })).toBe(true);
          expect(
            skipHeartbeatRunCalls.some(
              (c) => c.reason === "max_consecutive_runs",
            ),
          ).toBe(false);
        } finally {
          await service.stop();
        }
      });

      test("null disables the cap entirely", async () => {
        seedHeartbeat({ maxConsecutiveRuns: null });
        const service = new HeartbeatService();

        for (let i = 0; i < 5; i++) {
          expect(await service.runOnce({ force: false })).toBe(true);
        }
        expect(runBackgroundJobCalls).toHaveLength(5);
        expect(
          skipHeartbeatRunCalls.some(
            (c) => c.reason === "max_consecutive_runs",
          ),
        ).toBe(false);
      });

      test("force runs bypass the cap and do not increment the counter", async () => {
        seedHeartbeat({ maxConsecutiveRuns: 2 });
        const service = new HeartbeatService();

        // Five force runs would push us well past the cap if force counted.
        for (let i = 0; i < 5; i++) {
          expect(await service.runOnce({ force: true })).toBe(true);
        }
        // Two auto runs should still proceed because the counter is at zero.
        expect(await service.runOnce({ force: false })).toBe(true);
        expect(await service.runOnce({ force: false })).toBe(true);
        // The third auto run trips the cap.
        expect(await service.runOnce({ force: false })).toBe(false);
        expect(
          skipHeartbeatRunCalls.some(
            (c) => c.reason === "max_consecutive_runs",
          ),
        ).toBe(true);
      });

      test("reconfigure() resets the counter", async () => {
        seedHeartbeat({ maxConsecutiveRuns: 1 });
        const service = new HeartbeatService();
        service.start();
        try {
          await service.runOnce({ force: false });
          expect(await service.runOnce({ force: false })).toBe(false);

          service.reconfigure();
          expect(await service.runOnce({ force: false })).toBe(true);
        } finally {
          await service.stop();
        }
      });
    });
  });

  describe("HeartbeatService per-run spending limit", () => {
    function spendingRun(costUsd: number) {
      runBackgroundJobImpl = async () => {
        recordHeartbeatSpend(costUsd);
        return { conversationId: STUB_CONVERSATION_ID, ok: true };
      };
    }

    test("a run that spends past its limit is recorded as stopped over it", async () => {
      // GIVEN a $1.00 per-run limit and a run that spends $2.50
      seedHeartbeat({ maxRunCostUsd: 1 });
      spendingRun(2.5);

      await serviceWithSpend().runOnce({ force: true });

      // THEN the run is recorded as an error naming the spend and the limit
      expect(completeHeartbeatRunCalls).toHaveLength(1);
      const { result } = completeHeartbeatRunCalls[0]!;
      expect(result.status).toBe("error");
      expect(result.error).toContain("$2.50");
      expect(result.error).toContain("$1.00");
    });

    test("a run within its limit completes normally", async () => {
      seedHeartbeat({ maxRunCostUsd: 5 });
      spendingRun(2);

      await serviceWithSpend().runOnce({ force: true });

      expect(completeHeartbeatRunCalls[0]?.result.status).toBe("ok");
    });

    test("without a limit a run is never stopped for spend", async () => {
      // The default: no limit configured
      spendingRun(100);

      await serviceWithSpend().runOnce({ force: true });

      expect(completeHeartbeatRunCalls[0]?.result.status).toBe("ok");
    });

    test("a run that already failed keeps its own failure", async () => {
      seedHeartbeat({ maxRunCostUsd: 1 });
      runBackgroundJobImpl = async () => {
        recordHeartbeatSpend(2.5);
        return {
          conversationId: STUB_CONVERSATION_ID,
          ok: false,
          error: new Error("LLM call failed"),
          errorKind: "exception",
        };
      };

      await serviceWithSpend().runOnce({ force: true });

      expect(completeHeartbeatRunCalls[0]?.result).toMatchObject({
        status: "error",
        error: "LLM call failed",
      });
    });

    test("the config defaults to no limit and rejects one below $0.01", () => {
      expect(HeartbeatConfigSchema.parse({}).maxRunCostUsd).toBeNull();
      expect(
        HeartbeatConfigSchema.safeParse({ maxRunCostUsd: 0.001 }).success,
      ).toBe(false);
      expect(
        HeartbeatConfigSchema.parse({ maxRunCostUsd: 2 }).maxRunCostUsd,
      ).toBe(2);
    });
  });
});
