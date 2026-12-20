import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SQLQueryBindings } from "bun:sqlite";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { installFastTimers } from "../__tests__/fast-timers.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { getConfig, loadRawConfig, saveRawConfig } from "../config/loader.js";
import {
  type AbortContext,
  abortScheduledRun,
} from "../daemon/conversation-lifecycle.js";
import {
  MessageQueue,
  type QueuedDispatch,
} from "../daemon/conversation-queue-manager.js";
import {
  clearConversations,
  setConversation,
  setSubagentConversation,
} from "../daemon/conversation-registry.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import { PermissionPrompter } from "../permissions/prompter.js";
import { SecretPrompter } from "../permissions/secret-prompter.js";
import {
  addMessage,
  createConversation,
  deleteConversation,
  setConversationOriginChannelIfUnset,
} from "../persistence/conversation-crud.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { isPluginDirActivated } from "../plugins/mtime-cache.js";
import * as agentWake from "../runtime/agent-wake.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { getSubagentManager } from "../subagent/manager.js";
import type { SubagentState } from "../subagent/types.js";
import {
  _clearRegistryForTesting,
  cancelBackgroundTool,
  registerBackgroundTool,
  removeBackgroundTool,
} from "../tools/background-tool-registry.js";
import { getWorkspacePluginsDir } from "../util/layout.js";
import {
  type StartWorkflowOptions,
  WorkflowRunManager,
} from "../workflows/run-manager.js";
import { resolveDefaultScheduleInferenceProfile } from "./inference-profile.js";
import {
  createOwnerDeferredWake,
  createSchedule,
  deferClaimedSchedule,
  getSchedule,
  getScheduleRuns,
  updateSchedule,
  upsertDeclaredSchedule,
} from "./schedule-store.js";
import {
  runDueSchedulesOnce,
  runScheduleOnce,
  startScheduler,
} from "./scheduler.js";

let locked = false;
mock.module("../daemon/disk-pressure-background-gate.js", () => ({
  checkDiskPressureBackgroundGate: () =>
    locked
      ? {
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
            blockedCapabilities: [
              "agent-turns",
              "background-work",
              "remote-ingress",
            ],
            error: null,
          },
        }
      : {
          action: "allow",
          status: {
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
          },
        },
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

// Scripted quiesce-lease answers, consumed one per isLifecycleQuiesced()
// call; empty means "no lease" (the real fail-open default), so existing
// tests run ungated. Lets a test arm the lease BETWEEN the claim-site check
// and the per-job re-check, which no real interleaving can do determinstically.
let quiesceAnswers: boolean[] = [];
const realLifecycleQuiesce =
  await import("../persistence/lifecycle-quiesce.js");
mock.module("../persistence/lifecycle-quiesce.js", () => ({
  ...realLifecycleQuiesce,
  isLifecycleQuiesced: () => quiesceAnswers.shift() ?? false,
}));

let onRunBackgroundJobPrompt:
  | ((info: { conversationId: string; prompt: string }) => void)
  | null = null;

/**
 * Set by a test to model a turn that delegated: called with the run's
 * conversation id just before the runner resolves, exactly where a real turn
 * would already have spawned its child.
 */
let delegateOnRun: ((conversationId: string) => void) | undefined;

// Mock the shared `runBackgroundJob` runner so the scheduler's fresh-bootstrap
// talk-mode path stays observable in unit tests. Each invocation creates a new
// conversation row (so `getLastScheduleConversationId` lookups reflect reality)
// and pushes onto a shared log mirrored by the per-test `processMessage`
// callback used for the reuse path — that way assertions don't have to know
// which path a given run took.
const processedMessages: { conversationId: string; message: string }[] = [];
const runBackgroundJobOptions: Array<{
  conversationType?: string;
  scheduleJobId?: string;
  groupId?: string;
  suppressFailureNotifications?: boolean;
  onConversationCreated?: (id: string) => void;
}> = [];
let runBackgroundJobShouldFail = false;
let runBackgroundJobBootstrapFails = false;
// USD of LLM spend the stubbed run records against its cron run, the way real
// usage rows are stamped with `cron_run_id`.
let runBackgroundJobSpendUsd = 0;
mock.module("../runtime/background-job-runner.js", () => ({
  runBackgroundJob: async (opts: {
    prompt: string;
    groupId?: string;
    conversationType?: "background" | "scheduled";
    scheduleJobId?: string;
    suppressFailureNotifications?: boolean;
    onConversationCreated?: (id: string) => void;
    cronRunId?: string;
  }) => {
    runBackgroundJobOptions.push({
      conversationType: opts.conversationType,
      scheduleJobId: opts.scheduleJobId,
      groupId: opts.groupId,
      suppressFailureNotifications: opts.suppressFailureNotifications,
      onConversationCreated: opts.onConversationCreated,
    });
    // Bootstrap-failure path: the real runner returns conversationId: ""
    // when `bootstrapConversation` throws before assignment. Skip the
    // callback (it was never reached) and surface the empty id to the
    // scheduler so it can exercise the sentinel guard.
    if (runBackgroundJobBootstrapFails) {
      return {
        conversationId: "",
        ok: false,
        error: new Error("Bootstrap failure"),
        errorKind: "exception" as const,
      };
    }
    const conv = createConversation({
      title: "(test stub)",
      conversationType: opts.conversationType ?? "background",
      source: "schedule",
      ...(opts.groupId ? { groupId: opts.groupId } : {}),
      ...(opts.scheduleJobId ? { scheduleJobId: opts.scheduleJobId } : {}),
    });
    // Mirror the real runner's contract: fire the SSE callback synchronously
    // BEFORE the job's processMessage finishes, with the bootstrap-returned
    // conversation id.
    opts.onConversationCreated?.(conv.id);
    processedMessages.push({ conversationId: conv.id, message: opts.prompt });
    onRunBackgroundJobPrompt?.({
      conversationId: conv.id,
      prompt: opts.prompt,
    });
    if (runBackgroundJobSpendUsd > 0 && opts.cronRunId) {
      getSqlite().run(
        `INSERT INTO llm_usage_events
           (id, created_at, cron_run_id, actor, provider, model,
            input_tokens, output_tokens, estimated_cost_usd, pricing_status)
         VALUES (?, ?, ?, 'main_agent', 'test', 'test-model', 0, 0, ?, 'priced')`,
        [
          crypto.randomUUID(),
          Date.now(),
          opts.cronRunId,
          runBackgroundJobSpendUsd,
        ],
      );
    }
    if (runBackgroundJobShouldFail) {
      return {
        conversationId: conv.id,
        ok: false,
        error: new Error("Simulated failure"),
        errorKind: "exception" as const,
      };
    }
    delegateOnRun?.(conv.id);
    return { conversationId: conv.id, ok: true };
  },
}));

// The scheduler's reuse path dispatches into the existing conversation through
// `processMessage`; capture those calls into the same shared log as the
// fresh-bootstrap runner so assertions don't need to know which path ran. The
// real `processMessage` resolves to `{ messageId, turnFailure? }`, so the mock
// mirrors that shape — the scheduler destructures `turnFailure` off it.
type ProcessMessageResult = {
  messageId: string;
  turnFailure?: { failureCode?: string };
};
const captureProcessedMessage = async (
  conversationId: string,
  message: string,
): Promise<ProcessMessageResult> => {
  processedMessages.push({ conversationId, message });
  return { messageId: "test-message-id" };
};
let processMessageImpl: (
  conversationId: string,
  message: string,
) => Promise<ProcessMessageResult> = captureProcessedMessage;

const mockProcessMessage = mock((conversationId: string, message: string) =>
  processMessageImpl(conversationId, message),
);
mock.module("../daemon/process-message.js", () => ({
  processMessage: mockProcessMessage,
}));
const notifySignalCalls: Array<Record<string, unknown>> = [];
const mockEmitNotificationSignal = mock(
  async (payload: Record<string, unknown>) => {
    notifySignalCalls.push(payload);
    return {
      signalId: "sig-1",
      deduplicated: false,
      dispatched: true,
      reason: "ok",
      deliveryResults: [],
    };
  },
);
mock.module("../notifications/emit-signal.js", () => ({
  emitNotificationSignal: mockEmitNotificationSignal,
}));

interface CapturedCall {
  scheduleId: string;
  scheduleName: string;
  conversationId: string;
  runId: string;
  runStartedAt: number;
}
const producerCalls: CapturedCall[] = [];
/**
 * The conversation's latest assistant text at the moment the producer ran. The
 * real producer reads exactly this row, so capturing it here is what makes
 * "did the scheduler wait for the delegated reply?" observable.
 */
const producerSawText: (string | undefined)[] = [];
mock.module("../notifications/schedule-result-producer.js", () => ({
  emitScheduleResultNotification: async (params: CapturedCall) => {
    producerCalls.push(params);
    producerSawText.push(latestAssistantText(params.conversationId));
  },
}));

function latestAssistantText(conversationId: string): string | undefined {
  const rows = getSqlite()
    .query<{ content: string }, SQLQueryBindings[]>(
      `SELECT content FROM messages
         WHERE conversation_id = ? AND role = 'assistant'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .all(conversationId);
  return rows[0]?.content;
}

/**
 * Put a live child under `parentConversationId` so the scheduler sees that this
 * run delegated. Returns a handle that settles it, mirroring what a real
 * child's teardown does.
 */
function attachRunningChild(
  parentConversationId: string,
  cronRunId?: string,
): {
  settle: () => void;
} {
  const manager = getSubagentManager();
  const internals = manager;
  const subagentId = `sub-${parentConversationId}-${cronRunId ?? "default"}`;
  const state: SubagentState = {
    config: {
      id: subagentId,
      parentConversationId,
      cronRunId,
      label: "advisor",
      objective: "Advise on the briefing",
      role: "advisor",
    },
    status: "running",
    conversationId: `conv-${subagentId}`,
    isFork: false,
    createdAt: Date.now(),
    usage: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
  };
  const entry = {
    conversation: null,
    state,
    parentSendToClient: () => {},
    runInFlight: true,
  };
  internals["subagents"].set(subagentId, entry);
  const children =
    internals["parentToChildren"].get(parentConversationId) ??
    new Set<string>();
  children.add(subagentId);
  internals["parentToChildren"].set(parentConversationId, children);
  return {
    settle: () => {
      entry.state.status = "completed";
      entry.runInFlight = false;
    },
  };
}

/** Force a schedule to be due by setting next_run_at in the past. */
function forceScheduleDue(scheduleId: string): void {
  getSqlite().run("UPDATE cron_jobs SET next_run_at = ? WHERE id = ?", [
    Date.now() - 1000,
    scheduleId,
  ]);
}

// Build an RRULE expression anchored at the given start date, recurring every minute.
// This ensures the rule always has future occurrences relative to the test clock.
function buildEveryMinuteRrule(dtstart: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ds = `${dtstart.getUTCFullYear()}${pad(dtstart.getUTCMonth() + 1)}${pad(
    dtstart.getUTCDate(),
  )}T${pad(dtstart.getUTCHours())}${pad(dtstart.getUTCMinutes())}${pad(
    dtstart.getUTCSeconds(),
  )}Z`;
  return `DTSTART:${ds}\nRRULE:FREQ=MINUTELY;INTERVAL=1`;
}

// Build an RRULE expression that ended in the past (UNTIL already passed).
function buildEndedRrule(): string {
  const past = new Date(Date.now() - 86_400_000 * 30); // 30 days ago
  const until = new Date(Date.now() - 86_400_000); // 1 day ago
  const pad = (n: number) => String(n).padStart(2, "0");
  const ds = `${past.getUTCFullYear()}${pad(past.getUTCMonth() + 1)}${pad(
    past.getUTCDate(),
  )}T000000Z`;
  const us = `${until.getUTCFullYear()}${pad(until.getUTCMonth() + 1)}${pad(
    until.getUTCDate(),
  )}T235959Z`;
  return `DTSTART:${ds}\nRRULE:FREQ=DAILY;INTERVAL=1;UNTIL=${us}`;
}

// ── RRULE schedule fires through the scheduler ──────────────────────

await initializeDb();
beforeEach(() => {
  locked = false;
  onRunBackgroundJobPrompt = null;
  delegateOnRun = undefined;
  runBackgroundJobShouldFail = false;
  runBackgroundJobBootstrapFails = false;
  runBackgroundJobSpendUsd = 0;
  processMessageImpl = captureProcessedMessage;
  processedMessages.length = 0;
  runBackgroundJobOptions.length = 0;
  producerCalls.length = 0;
  producerSawText.length = 0;
  notifySignalCalls.length = 0;
  mockProcessMessage.mockClear();
  mockEmitNotificationSignal.mockClear();
  quiesceAnswers = [];
  const db = getDb();
  db.run("DELETE FROM cron_runs");
  db.run("DELETE FROM cron_jobs");
  db.run("DELETE FROM task_runs");
  db.run("DELETE FROM tasks");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
});

test("does not start the scheduler or worker before migrations complete", () => {
  expect(startScheduler()).toBeUndefined();
});

describe("scheduler disk pressure gate", () => {
  beforeEach(() => {
    locked = true;
  });

  test("skips before claiming due schedules while disk pressure is locked", async () => {
    const dueAt = Date.now() - 10_000;
    const schedule = await createSchedule({
      name: "Due reminder",
      message: "Do not fire while locked",
      mode: "notify",
      nextRunAt: dueAt,
    });

    const processed = await runScheduleOnce();

    expect(processed).toBe(0);
    expect(mockProcessMessage).not.toHaveBeenCalled();
    expect(mockEmitNotificationSignal).not.toHaveBeenCalled();

    const row = getSqlite()
      .query<
        { status: string; next_run_at: number },
        SQLQueryBindings[]
      >("SELECT status, next_run_at FROM cron_jobs WHERE id = ?")
      .get(schedule.id);
    expect(row).toEqual({ status: "active", next_run_at: dueAt });

    const runCount = getSqlite()
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM cron_runs")
      .get()!;
    expect(runCount.count).toBe(0);
  });
});

/**
 * `runDueSchedulesOnce` — the schedule worker's tick — claims and executes
 * every due schedule across modes. Schedule execution is owned by the schedule
 * worker process; the daemon's own scheduler tick runs only watchers and
 * sequences.
 */

/** One due recurring script schedule + one due recurring notify schedule. */
async function createDueScriptAndNotifyJobs() {
  const script = await createSchedule({
    name: "Script job",
    cronExpression: "* * * * *",
    message: "run script",
    mode: "script",
    script: "echo ran",
  });
  const notify = await createSchedule({
    name: "Notify job",
    cronExpression: "* * * * *",
    message: "ping",
    mode: "notify",
  });
  getSqlite().run("UPDATE cron_jobs SET next_run_at = ?", [Date.now() - 1000]);
  return { script, notify };
}

function runsFor(jobId: string): Array<{ status: string }> {
  return getSqlite()
    .query<
      { status: string },
      SQLQueryBindings[]
    >("SELECT status FROM cron_runs WHERE job_id = ?")
    .all(jobId);
}

describe("runDueSchedulesOnce (the schedule worker's tick)", () => {
  test("claims and executes due schedules across modes", async () => {
    const { script } = await createDueScriptAndNotifyJobs();

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(2);
    expect(result.completed).toBe(2);
    const scriptRuns = runsFor(script.id);
    expect(scriptRuns).toHaveLength(1);
    expect(scriptRuns[0].status).toBe("ok");
    // Notify mode fired through the notification pipeline.
    expect(mockEmitNotificationSignal).toHaveBeenCalledTimes(1);
  });

  test("completes a one-shot script schedule after a successful run", async () => {
    const oneShot = await createSchedule({
      name: "One-shot script",
      cronExpression: null,
      message: "run once",
      mode: "script",
      script: "true",
      nextRunAt: Date.now() - 1000,
    });

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    const row = getSqlite()
      .query<
        { status: string; enabled: number },
        SQLQueryBindings[]
      >("SELECT status, enabled FROM cron_jobs WHERE id = ?")
      .get(oneShot.id)!;
    expect(row.status).toBe("fired");
    expect(row.enabled).toBe(0);
  });

  test("a lease armed between claim and start defers the job back to the queue", async () => {
    const oneShot = await createSchedule({
      name: "Deferred notify",
      cronExpression: null,
      message: "ping",
      mode: "notify",
      nextRunAt: Date.now() - 1000,
    });

    // Call 1 is the claim-site gate (claimDueSchedules): no lease yet.
    // Call 2 is the per-job re-check: the lease has landed.
    quiesceAnswers = [false, true];
    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    // Nothing executed and nothing was lost: no notification fired, and the
    // one-shot is back in the queue with a near-future retry time.
    expect(mockEmitNotificationSignal).not.toHaveBeenCalled();
    const row = getSqlite()
      .query<
        { status: string; next_run_at: number },
        SQLQueryBindings[]
      >("SELECT status, next_run_at FROM cron_jobs WHERE id = ?")
      .get(oneShot.id)!;
    expect(row.status).toBe("active");
    expect(row.next_run_at).toBeGreaterThan(Date.now());
  });

  test("deferClaimedSchedule restores an exhausted recurring claim", async () => {
    const recurring = await createSchedule({
      name: "Bounded recurring",
      cronExpression: "* * * * *",
      message: "final occurrence",
      mode: "notify",
    });
    // A bounded recurring schedule's FINAL occurrence is claimed by
    // exhausting the job: enabled = false, nextRunAt = 0.
    getSqlite().run(
      "UPDATE cron_jobs SET enabled = 0, next_run_at = 0 WHERE id = ?",
      [recurring.id],
    );

    await deferClaimedSchedule(recurring.id, Date.now() + 30_000);

    const row = getSqlite()
      .query<
        {
          enabled: number;
          next_run_at: number;
          status: string;
        },
        SQLQueryBindings[]
      >("SELECT enabled, next_run_at, status FROM cron_jobs WHERE id = ?")
      .get(recurring.id)!;
    expect(row.enabled).toBe(1);
    expect(row.next_run_at).toBeGreaterThan(Date.now());
    expect(row.status).toBe("active");
  });

  test("records an error run and schedules a retry when a script fails", async () => {
    const failing = await createSchedule({
      name: "Failing script",
      cronExpression: "* * * * *",
      message: "fail",
      mode: "script",
      script: "echo boom >&2; exit 1",
    });
    getSqlite().run("UPDATE cron_jobs SET next_run_at = ?", [
      Date.now() - 1000,
    ]);

    const result = await runDueSchedulesOnce();

    expect(result.failed).toBe(1);
    const runs = getSqlite()
      .query<
        { status: string; error: string | null },
        SQLQueryBindings[]
      >("SELECT status, error FROM cron_runs WHERE job_id = ?")
      .all(failing.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toContain("boom");
    const row = getSqlite()
      .query<
        { retry_count: number; next_run_at: number },
        SQLQueryBindings[]
      >("SELECT retry_count, next_run_at FROM cron_jobs WHERE id = ?")
      .get(failing.id)!;
    expect(row.retry_count).toBe(1);
    expect(row.next_run_at).toBeGreaterThan(Date.now());
  });
});

describe("fire-time source-availability gate", () => {
  const PLUGIN_NAME = "example-plugin";
  const SCHEDULE_NAME = "daily-digest";
  const SOURCE_KEY = `plugin:${PLUGIN_NAME}/${SCHEDULE_NAME}`;
  const pluginDir = join(getWorkspacePluginsDir(), PLUGIN_NAME);
  const declarationDir = join(pluginDir, "schedules", SCHEDULE_NAME);
  const manifest = join(pluginDir, "package.json");
  // The marker lives outside the plugin directory so the uninstall case still
  // proves the script never ran: a `touch` into a deleted tree would fail on
  // its own and hide a guard that let the row through.
  const marker = join(getWorkspacePluginsDir(), "ran.txt");

  // The gate probes the declaration's on-disk presence and its plugin's
  // manifest, so the healthy fixture is a full plugin: a valid package.json
  // and a schedules/<name>/ declaration directory.
  beforeEach(() => {
    rmSync(pluginDir, { recursive: true, force: true });
    rmSync(marker, { force: true });
    mkdirSync(declarationDir, { recursive: true });
    writeFileSync(
      join(declarationDir, "config.json"),
      JSON.stringify({ expression: "* * * * *" }),
    );
    writeFileSync(join(declarationDir, "index.sh"), "#!/bin/sh\ntrue\n");
    writeFileSync(
      manifest,
      JSON.stringify({ name: PLUGIN_NAME, version: "1.0.0" }),
    );
  });

  function skipRunsFor(jobId: string): Array<{
    status: string;
    error: string | null;
  }> {
    return getSqlite()
      .query<
        { status: string; error: string | null },
        SQLQueryBindings[]
      >("SELECT status, error FROM cron_runs WHERE job_id = ?")
      .all(jobId);
  }

  /** A due plugin-sourced script row whose script leaves a marker when it runs. */
  async function seedDueSourcedScript() {
    const job = await upsertDeclaredSchedule(SOURCE_KEY, {
      name: "Daily digest",
      syntax: "cron",
      expression: "* * * * *",
      timezone: null,
      message: "",
      script: `touch ${marker}`,
      mode: "script",
      inferenceProfile: null,
      timeoutMs: null,
      enabled: true,
      definitionHash: "hash-1",
    });
    getSqlite().run("UPDATE cron_jobs SET next_run_at = ? WHERE id = ?", [
      Date.now() - 1000,
      job.id,
    ]);
    return job;
  }

  test("does not execute a due sourced row whose plugin is disabled", async () => {
    const job = await seedDueSourcedScript();
    writeFileSync(join(pluginDir, ".disabled"), "");

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    // The skip is recorded so it stays visible in the schedule's run history.
    const runs = skipRunsFor(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toContain("no longer declares this schedule");
  });

  test("does not execute a due sourced row whose plugin directory is gone", async () => {
    const job = await seedDueSourcedScript();
    // A local CLI uninstall removes the directory outright, with no daemon
    // call to disarm the row first.
    rmSync(pluginDir, { recursive: true, force: true });

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(skipRunsFor(job.id)).toHaveLength(1);
  });

  test("does not execute a due sourced row whose manifest no longer parses", async () => {
    const job = await seedDueSourcedScript();
    writeFileSync(manifest, "{ broken");

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(skipRunsFor(job.id)).toHaveLength(1);
  });

  test("does not execute a due sourced row whose declaration is gone", async () => {
    const job = await seedDueSourcedScript();
    rmSync(declarationDir, { recursive: true, force: true });

    const result = await runDueSchedulesOnce();

    expect(result.skipped).toBe(1);
    expect(existsSync(marker)).toBe(false);
    expect(skipRunsFor(job.id)).toHaveLength(1);
  });

  test("executes an armed sourced row even though no plugin is activated in this process", async () => {
    const job = await seedDueSourcedScript();
    // The tick runs in the schedule worker, which activates no plugins, so the
    // activation ledger is empty here. The gate must therefore read the disk
    // alone: reading activation would skip every plugin schedule. Arming is
    // the daemon-side reconciler's call.
    expect(isPluginDirActivated(pluginDir)).toBe(false);

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    expect(result.skipped).toBe(0);
    expect(existsSync(marker)).toBe(true);
    const runs = getSqlite()
      .query<
        { status: string },
        SQLQueryBindings[]
      >("SELECT status FROM cron_runs WHERE job_id = ?")
      .all(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("ok");
  });

  test("a skip spends no retry budget and keeps the row on its normal cadence", async () => {
    const job = await seedDueSourcedScript();
    // A non-zero starting budget proves the counter is left alone rather than
    // merely still reading zero.
    getSqlite().run("UPDATE cron_jobs SET retry_count = 2 WHERE id = ?", [
      job.id,
    ]);
    writeFileSync(join(pluginDir, ".disabled"), "");

    await runDueSchedulesOnce();

    const row = getSqlite()
      .query<
        { retry_count: number; next_run_at: number },
        SQLQueryBindings[]
      >("SELECT retry_count, next_run_at FROM cron_jobs WHERE id = ?")
      .get(job.id)!;
    expect(row.retry_count).toBe(2);
    // The next occurrence of `* * * * *` is at most a minute out. A retry at
    // this budget would have pushed it minutes further on backoff.
    expect(row.next_run_at).toBeGreaterThan(Date.now());
    expect(row.next_run_at).toBeLessThanOrEqual(Date.now() + 61_000);
  });

  test("executes a due sourced row whose plugin is enabled", async () => {
    const job = await seedDueSourcedScript();

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    expect(existsSync(marker)).toBe(true);
    const runs = getSqlite()
      .query<
        { status: string },
        SQLQueryBindings[]
      >("SELECT status FROM cron_runs WHERE job_id = ?")
      .all(job.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("ok");
  });
});

describe("scheduler RRULE execution", () => {
  test("RRULE schedule fires and creates cron_runs entry", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "RRULE Test",
      cronExpression: rruleExpr,
      message: "Hello from RRULE",
      syntax: "rrule",
      expression: rruleExpr,
    });

    // Verify it was stored with rrule syntax
    const stored = getSchedule(schedule.id);
    expect(stored).not.toBeNull();
    expect(stored!.syntax).toBe("rrule");

    // Force it to be due
    forceScheduleDue(schedule.id);

    const processedMessages: { conversationId: string; message: string }[] = [];
    onRunBackgroundJobPrompt = ({ conversationId, prompt }) => {
      processedMessages.push({ conversationId, message: prompt });
    };

    await runDueSchedulesOnce();

    // The runner should have been invoked with the RRULE message
    expect(
      processedMessages.some((m) => m.message === "Hello from RRULE"),
    ).toBe(true);

    // A cron_runs entry should have been created
    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("ok");
  });

  test("expired RRULE fires one final due run then is disabled", async () => {
    const endedExpr = buildEndedRrule();

    // Insert directly via raw SQL because createSchedule would throw when
    // computing nextRunAt for an already-ended RRULE. This simulates a
    // schedule that was valid when created but has since expired.
    const id = crypto.randomUUID();
    const now = Date.now();
    getSqlite().run(
      `INSERT INTO cron_jobs (id, name, enabled, cron_expression, schedule_syntax, timezone, message, next_run_at, last_run_at, last_status, retry_count, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        "Ended RRULE",
        1,
        endedExpr,
        "rrule",
        null,
        "Final expired run",
        now - 1000,
        null,
        null,
        0,
        "agent",
        now,
        now,
      ],
    );

    const processedMessages: string[] = [];
    onRunBackgroundJobPrompt = ({ prompt }) => {
      processedMessages.push(prompt);
    };

    // First tick: the expired schedule should fire its final due run
    await runDueSchedulesOnce();

    // The message IS delivered once
    expect(processedMessages).toContain("Final expired run");

    // One run record IS created with status 'ok'
    const runs = getScheduleRuns(id);
    expect(runs.length).toBe(1);
    expect(runs[0].status).toBe("ok");

    // After firing, the schedule is disabled with nextRunAt=0
    const afterSchedule = getSchedule(id);
    expect(afterSchedule).not.toBeNull();
    expect(afterSchedule!.enabled).toBe(false);
    expect(afterSchedule!.nextRunAt).toBe(0);

    // Second tick: the disabled schedule must NOT fire again
    processedMessages.length = 0;
    await runDueSchedulesOnce();

    expect(processedMessages).not.toContain("Final expired run");
    // No additional runs
    const runsAfter = getScheduleRuns(id);
    expect(runsAfter.length).toBe(1);
  });

  test("existing cron schedule behavior is unchanged", async () => {
    const schedule = await createSchedule({
      name: "Cron Schedule",
      cronExpression: "* * * * *",
      message: "Cron message",
      syntax: "cron",
    });

    // Verify it defaults to cron syntax
    const stored = getSchedule(schedule.id);
    expect(stored).not.toBeNull();
    expect(stored!.syntax).toBe("cron");

    forceScheduleDue(schedule.id);

    const processedMessages: { conversationId: string; message: string }[] = [];
    onRunBackgroundJobPrompt = ({ conversationId, prompt }) => {
      processedMessages.push({ conversationId, message: prompt });
    };

    await runDueSchedulesOnce();

    // The runner should have been invoked with the cron message
    expect(processedMessages.some((m) => m.message === "Cron message")).toBe(
      true,
    );

    // A cron_runs entry should have been created
    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("ok");
  });

  test("legacy run_task schedules are marked failed and never dispatched", async () => {
    const schedule = await createSchedule({
      name: "Legacy task schedule",
      cronExpression: "* * * * *",
      message: "run_task:some-task-id",
      syntax: "cron",
    });

    forceScheduleDue(schedule.id);

    const dispatched: string[] = [];
    onRunBackgroundJobPrompt = ({ prompt }) => {
      dispatched.push(prompt);
    };
    processMessageImpl = async (_conversationId, message) => {
      dispatched.push(message);
      return { messageId: "test-message-id" };
    };

    await runDueSchedulesOnce();

    // The raw `run_task:<id>` string must never reach the agent.
    expect(dispatched).toHaveLength(0);

    // A failed cron_run is recorded so the dead schedule stays visible.
    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("error");
  });

  test("RRULE set with EXDATE skips excluded occurrence and advances to next valid date", async () => {
    // Build an RRULE set that fires every minute but excludes the next immediate occurrence.
    // The scheduler should skip the excluded date and advance to the one after.
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");

    // DTSTART one hour ago so there are plenty of past occurrences
    const pastDate = new Date(now.getTime() - 3_600_000);
    const ds = `${pastDate.getUTCFullYear()}${pad(
      pastDate.getUTCMonth() + 1,
    )}${pad(pastDate.getUTCDate())}T${pad(pastDate.getUTCHours())}${pad(
      pastDate.getUTCMinutes(),
    )}${pad(pastDate.getUTCSeconds())}Z`;

    // Exclude the current minute's occurrence
    const currentMinuteDate = new Date(now);
    currentMinuteDate.setUTCSeconds(0);
    currentMinuteDate.setUTCMilliseconds(0);
    // Seconds must match DTSTART so the EXDATE aligns with a recurrence instance
    const exDate = `${currentMinuteDate.getUTCFullYear()}${pad(
      currentMinuteDate.getUTCMonth() + 1,
    )}${pad(currentMinuteDate.getUTCDate())}T${pad(
      currentMinuteDate.getUTCHours(),
    )}${pad(currentMinuteDate.getUTCMinutes())}${pad(
      pastDate.getUTCSeconds(),
    )}Z`;

    const expression = `DTSTART:${ds}\nRRULE:FREQ=MINUTELY;INTERVAL=1\nEXDATE:${exDate}`;

    const schedule = await createSchedule({
      name: "RRULE set EXDATE test",
      cronExpression: expression,
      message: "Set exclusion test",
      syntax: "rrule",
      expression,
    });

    // Force the schedule to be due
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    // The schedule should have been claimed and nextRunAt advanced
    const after = getSchedule(schedule.id);
    expect(after).not.toBeNull();
    expect(after!.lastRunAt).not.toBeNull();
    // nextRunAt should be in the future (not the excluded date)
    expect(after!.nextRunAt).toBeGreaterThan(Date.now() - 5000);
  });

  test("RRULE set schedule fires and creates cron_runs entry", async () => {
    // Use a recent DTSTART (1 hour ago) so rrule doesn't iterate through hundreds of
    // thousands of occurrences when computing the next run.
    const pastDate = new Date(Date.now() - 3_600_000);
    const pad = (n: number) => String(n).padStart(2, "0");
    const ds = `${pastDate.getUTCFullYear()}${pad(
      pastDate.getUTCMonth() + 1,
    )}${pad(pastDate.getUTCDate())}T${pad(pastDate.getUTCHours())}${pad(
      pastDate.getUTCMinutes(),
    )}${pad(pastDate.getUTCSeconds())}Z`;
    const exMinute = new Date(pastDate.getTime() + 60_000);
    const exDs = `${exMinute.getUTCFullYear()}${pad(
      exMinute.getUTCMonth() + 1,
    )}${pad(exMinute.getUTCDate())}T${pad(exMinute.getUTCHours())}${pad(
      exMinute.getUTCMinutes(),
    )}${pad(exMinute.getUTCSeconds())}Z`;
    const expression = [
      `DTSTART:${ds}`,
      "RRULE:FREQ=MINUTELY;INTERVAL=1",
      `EXDATE:${exDs}`,
    ].join("\n");

    const schedule = await createSchedule({
      name: "Set schedule fire test",
      cronExpression: expression,
      message: "Set fire test",
      syntax: "rrule",
      expression,
    });

    forceScheduleDue(schedule.id);

    const processedMessages: string[] = [];
    onRunBackgroundJobPrompt = ({ prompt }) => {
      processedMessages.push(prompt);
    };

    await runDueSchedulesOnce();

    expect(processedMessages).toContain("Set fire test");

    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("ok");
  });

  test("EXRULE schedule skips excluded occurrence and advances to next valid date", async () => {
    // RRULE: every minute from a known dtstart
    // EXRULE: every 2nd minute from the same dtstart (excludes offsets 0, 2, 4, ...)
    //
    // DTSTART is set to 59 minutes ago (floored to minute) so the first
    // occurrence after "now" without EXRULE would be at offset 60 (even).
    // With EXRULE active, offset 60 is excluded and the scheduler must
    // advance to offset 61 (odd). Using 59 minutes (not 60) is critical:
    // at 60 minutes the first post-now occurrence is offset 61 (odd), which
    // would pass the parity check even if EXRULE were completely ignored.
    //
    // We mock Date.now() so the scheduler's internal clock matches the test
    // baseline exactly, making the test fully deterministic regardless of
    // when it runs.
    const realNow = new Date();
    const frozenNow = new Date(realNow);
    frozenNow.setUTCSeconds(30);
    frozenNow.setUTCMilliseconds(0);

    const originalDateNow = Date.now;
    Date.now = () => frozenNow.getTime();

    try {
      const pad = (n: number) => String(n).padStart(2, "0");
      const pastDate = new Date(frozenNow.getTime() - 59 * 60_000);
      pastDate.setUTCSeconds(0);
      pastDate.setUTCMilliseconds(0);
      const ds = `${pastDate.getUTCFullYear()}${pad(
        pastDate.getUTCMonth() + 1,
      )}${pad(pastDate.getUTCDate())}T${pad(pastDate.getUTCHours())}${pad(
        pastDate.getUTCMinutes(),
      )}00Z`;

      const expression = `DTSTART:${ds}\nRRULE:FREQ=MINUTELY;INTERVAL=1\nEXRULE:FREQ=MINUTELY;INTERVAL=2`;

      // Compute what the next occurrence would be WITHOUT EXRULE — this should
      // be at an even offset that EXRULE must exclude.
      const withoutExrule = `DTSTART:${ds}\nRRULE:FREQ=MINUTELY;INTERVAL=1`;
      const { computeNextRunAt } = await import("./recurrence-engine.js");
      const nextWithoutExrule = computeNextRunAt(
        { syntax: "rrule", expression: withoutExrule },
        frozenNow.getTime(),
      );
      const offsetWithout = Math.round(
        (nextWithoutExrule - pastDate.getTime()) / 60_000,
      );
      // Sanity: the without-EXRULE occurrence must be even (would be excluded)
      expect(offsetWithout % 2).toBe(0);

      const schedule = await createSchedule({
        name: "EXRULE scheduler test",
        cronExpression: expression,
        message: "EXRULE scheduler fire",
        syntax: "rrule",
        expression,
      });

      forceScheduleDue(schedule.id);

      const processedMessages: string[] = [];
      onRunBackgroundJobPrompt = ({ prompt }) => {
        processedMessages.push(prompt);
      };

      await runDueSchedulesOnce();

      // The schedule should have fired
      expect(processedMessages).toContain("EXRULE scheduler fire");

      const after = getSchedule(schedule.id);
      expect(after).not.toBeNull();
      expect(after!.lastRunAt).not.toBeNull();
      expect(after!.nextRunAt).toBeGreaterThan(frozenNow.getTime() - 5000);

      // nextRunAt must NOT equal the without-EXRULE occurrence (which is excluded)
      expect(after!.nextRunAt).not.toBe(nextWithoutExrule);

      // nextRunAt must land on an odd-minute offset from dtstart
      const dtstartMs = pastDate.getTime();
      const minuteOffset = Math.round((after!.nextRunAt - dtstartMs) / 60_000);
      expect(minuteOffset % 2).toBe(1);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("RRULE schedule advances nextRunAt after firing", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Advancing RRULE",
      cronExpression: rruleExpr,
      message: "Advance test",
      syntax: "rrule",
      expression: rruleExpr,
    });

    const originalNextRunAt = getSchedule(schedule.id)!.nextRunAt;
    forceScheduleDue(schedule.id);
    const forcedDueAt = getSchedule(schedule.id)!.nextRunAt;

    await runDueSchedulesOnce();

    const after = getSchedule(schedule.id);
    expect(after).not.toBeNull();
    // nextRunAt must have moved forward from the forced-due value
    expect(after!.nextRunAt).toBeGreaterThan(forcedDueAt);
    // After claiming, MINUTELY recurrence advances nextRunAt by ~60s, so allow up to 65s tolerance
    expect(Math.abs(after!.nextRunAt - originalNextRunAt)).toBeLessThan(65000);
    expect(after!.lastRunAt).not.toBeNull();
  });

  // ── One-shot schedule tests ───────────────────────────────────────

  test("one-shot execute mode fires and marks schedule as fired", async () => {
    const schedule = await createSchedule({
      name: "One-shot execute",
      message: "Execute this once",
      mode: "execute",
      nextRunAt: Date.now() - 1000,
      // No expression = one-shot
    });

    expect(getSchedule(schedule.id)!.status).toBe("active");

    const processedMessages: { conversationId: string; message: string }[] = [];
    onRunBackgroundJobPrompt = ({ conversationId, prompt }) => {
      processedMessages.push({ conversationId, message: prompt });
    };

    await runDueSchedulesOnce();

    expect(
      processedMessages.some((m) => m.message === "Execute this once"),
    ).toBe(true);

    const after = getSchedule(schedule.id);
    expect(after).not.toBeNull();
    expect(after!.status).toBe("fired");
    expect(after!.enabled).toBe(false);

    // A cron_runs entry should have been created
    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("ok");
  });

  test("one-shot notify mode emits notification and marks schedule as fired", async () => {
    const schedule = await createSchedule({
      name: "One-shot notify",
      message: "Notify about this",
      mode: "notify",
      nextRunAt: Date.now() - 1000,
      routingIntent: "multi_channel",
      routingHints: { channel: "slack" },
    });

    expect(getSchedule(schedule.id)!.status).toBe("active");

    await runDueSchedulesOnce();

    expect(notifySignalCalls).toHaveLength(1);
    expect(notifySignalCalls[0]).toMatchObject({
      sourceEventName: "schedule.notify",
      sourceContextId: schedule.id,
      contextPayload: {
        scheduleId: schedule.id,
        label: "One-shot notify",
        message: "Notify about this",
      },
      routingIntent: "multi_channel",
      routingHints: { channel: "slack" },
    });

    const after = getSchedule(schedule.id);
    expect(after).not.toBeNull();
    expect(after!.status).toBe("fired");
    expect(after!.enabled).toBe(false);
  });

  test("one-shot failure reverts to active for retry", async () => {
    const schedule = await createSchedule({
      name: "One-shot fail",
      message: "This will fail",
      mode: "execute",
      nextRunAt: Date.now() - 1000,
    });

    expect(getSchedule(schedule.id)!.status).toBe("active");

    runBackgroundJobShouldFail = true;

    await runDueSchedulesOnce();

    const after = getSchedule(schedule.id);
    expect(after).not.toBeNull();
    expect(after!.status).toBe("active");
    expect(after!.enabled).toBe(true);
  });

  test("recurring + notify mode emits notification and continues recurring", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Recurring notify",
      cronExpression: rruleExpr,
      message: "Recurring notification",
      syntax: "rrule",
      expression: rruleExpr,
      mode: "notify",
      routingIntent: "single_channel",
      routingHints: { preferred: "email" },
    });

    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(notifySignalCalls).toHaveLength(1);
    expect(notifySignalCalls[0]).toMatchObject({
      sourceEventName: "schedule.notify",
      sourceContextId: schedule.id,
      contextPayload: {
        scheduleId: schedule.id,
        label: "Recurring notify",
        message: "Recurring notification",
      },
      routingIntent: "single_channel",
      routingHints: { preferred: "email" },
    });

    // Schedule should remain enabled and have a future nextRunAt (not fired/disabled)
    const after = getSchedule(schedule.id);
    expect(after).not.toBeNull();
    expect(after!.enabled).toBe(true);
    expect(after!.nextRunAt).toBeGreaterThan(Date.now() - 5000);
    // Status should still be "active" (not "fired")
    expect(after!.status).toBe("active");
  });

  test("one-shot notify mode passes routing intent and hints to notifier", async () => {
    const schedule = await createSchedule({
      name: "Routing test",
      message: "Check routing",
      mode: "notify",
      nextRunAt: Date.now() - 1000,
      routingIntent: "all_channels",
      routingHints: {
        requestedByUser: true,
        channelMentions: ["telegram", "slack"],
        priority: "high",
      },
    });

    await runDueSchedulesOnce();

    expect(notifySignalCalls).toHaveLength(1);
    expect(notifySignalCalls[0].routingIntent).toBe("all_channels");
    expect(notifySignalCalls[0].routingHints).toEqual({
      requestedByUser: true,
      channelMentions: ["telegram", "slack"],
      priority: "high",
    });

    // Should be marked as fired
    const after = getSchedule(schedule.id);
    expect(after!.status).toBe("fired");
  });
});

describe("scheduler conversation reuse", () => {
  test("recurring schedule with reuseConversation=true reuses conversation across runs", async () => {
    /**
     * When a recurring schedule has reuseConversation enabled, the second run
     * should reuse the conversation created by the first run.
     */

    // GIVEN a recurring schedule with reuseConversation enabled
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Reuse Test",
      cronExpression: rruleExpr,
      message: "Reuse conversation message",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    // WHEN the schedule fires for the first time
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    // THEN a conversation is created and recorded
    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;
    expect(firstConversationId).toBeTruthy();

    // AND a successful run is recorded
    const runs1 = getScheduleRuns(schedule.id);
    expect(runs1.length).toBe(1);
    expect(runs1[0].status).toBe("ok");
    expect(runs1[0].conversationId).toBe(firstConversationId);

    // WHEN the schedule fires for the second time
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN the same conversation is reused
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).toBe(firstConversationId);

    // AND the run references the reused conversation
    const runs2 = getScheduleRuns(schedule.id);
    expect(runs2.length).toBe(2);
    expect(runs2[0].conversationId).toBe(firstConversationId);
  });

  test("recurring schedule defaults to reuseConversation=false", async () => {
    /**
     * When no explicit reuseConversation is provided, recurring schedules
     * default to false — each run gets a fresh conversation. This keeps a
     * weak model's per-run context bounded instead of accumulating a long,
     * self-similar transcript that primes it to repeat or drift; durable
     * cross-run state belongs in workspace files and memory, not history.
     */

    // GIVEN a recurring schedule with no explicit reuseConversation
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Default Reuse Test",
      cronExpression: rruleExpr,
      message: "Default reuse message",
      syntax: "rrule",
      expression: rruleExpr,
      // no explicit reuseConversation — should default to false
    });

    // WHEN the schedule fires for the first time
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;
    expect(firstConversationId).toBeTruthy();

    // WHEN the schedule fires for the second time
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN a fresh conversation is created instead of reusing the first
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).not.toBe(firstConversationId);
  });

  test("recurring schedule with reuseConversation=false creates new conversation each run", async () => {
    /**
     * When explicitly opted out, each run creates a brand-new conversation.
     */

    // GIVEN a recurring schedule with reuseConversation explicitly disabled
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "No Reuse Test",
      cronExpression: rruleExpr,
      message: "New conv each run",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: false, // explicitly opt out of conversation reuse
    });

    // WHEN the schedule fires for the first time
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;

    // WHEN the schedule fires for the second time
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN a different conversation is created
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).not.toBe(firstConversationId);
  });

  test("reuseConversation creates a new conversation when prior one is deleted", async () => {
    /**
     * If the conversation from the last successful run has been deleted,
     * a fresh conversation should be bootstrapped.
     */

    // GIVEN a recurring schedule with reuseConversation enabled that has already run once
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Deleted Conv Test",
      cronExpression: rruleExpr,
      message: "Handle deleted conv",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const firstConversationId = processedMessages[0].conversationId;

    // AND the conversation is deleted
    deleteConversation(firstConversationId);

    // WHEN the schedule fires again
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;

    await runDueSchedulesOnce();

    // THEN a new conversation is created (not the deleted one)
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).not.toBe(firstConversationId);
  });

  test("one-shot schedule ignores reuseConversation flag", async () => {
    /**
     * One-shot schedules always create a new conversation regardless of the
     * reuseConversation flag since they only fire once.
     */

    // GIVEN a one-shot schedule with reuseConversation enabled
    const schedule = await createSchedule({
      name: "One-shot Reuse Ignored",
      message: "One-shot with reuse flag",
      mode: "execute",
      nextRunAt: Date.now() - 1000,
      reuseConversation: true,
      // No expression = one-shot
    });

    // WHEN the schedule fires
    await runDueSchedulesOnce();

    // THEN the message is processed with a new conversation
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).toBeTruthy();

    // AND the schedule is marked as fired
    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("ok");
  });

  test("reuseConversation uses the conversation from the most recent successful run", async () => {
    /**
     * When multiple runs exist, reuseConversation should pick the conversation
     * from the most recent successful run (not a failed one).
     */

    // GIVEN a recurring schedule with reuseConversation enabled
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Most Recent Success Test",
      cronExpression: rruleExpr,
      message: "Pick latest success",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    // AND a first successful run
    forceScheduleDue(schedule.id);

    let shouldFail = false;
    processMessageImpl = async (conversationId, message) => {
      processedMessages.push({ conversationId, message });
      if (shouldFail) {
        throw new Error("Simulated failure");
      }
      return { messageId: "test-message-id" };
    };

    await runDueSchedulesOnce();

    expect(processedMessages).toHaveLength(1);
    const successConversationId = processedMessages[0].conversationId;

    // AND a second run that fails
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;
    shouldFail = true;

    await runDueSchedulesOnce();

    // The failed run created a different conversation (since it failed
    // before the run could reuse — actually it does reuse the same one
    // because the lookup happens before the error). Let's verify the next
    // successful run still uses the original successful conversation.

    // AND a third run that succeeds
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;
    shouldFail = false;

    await runDueSchedulesOnce();

    // THEN the third run reuses the conversation from the first successful run
    // (the lookup queries for status="ok", so it picks the first run's conversation)
    expect(processedMessages).toHaveLength(1);
    expect(processedMessages[0].conversationId).toBe(successConversationId);
  });

  test("reuse path records an error when the turn fails without throwing", async () => {
    /**
     * Regression: an execute-mode LLM call that fails (e.g. an invalid
     * provider) ends the turn without throwing — `processMessage` resolves
     * normally and reports the failure via `turnFailure`. The scheduler must
     * record the run as an error, not "ok".
     */

    // GIVEN a recurring reuse schedule whose first run succeeds
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Turn Failure Reuse",
      cronExpression: rruleExpr,
      message: "Do the thing",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });

    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    const runs1 = getScheduleRuns(schedule.id);
    expect(runs1[0].status).toBe("ok");

    // WHEN the next run's turn fails at the LLM call (reported via turnFailure,
    // no exception thrown)
    forceScheduleDue(schedule.id);
    processedMessages.length = 0;
    processMessageImpl = async (conversationId, message) => {
      processedMessages.push({ conversationId, message });
      return {
        messageId: "test-message-id",
        turnFailure: { failureCode: "provider_error" },
      };
    };

    await runDueSchedulesOnce();

    // THEN the run is recorded as an error (not "ok") and carries the code
    const runs2 = getScheduleRuns(schedule.id);
    expect(runs2.length).toBe(2);
    expect(runs2[0].status).toBe("error");
    expect(runs2[0].error).toContain("provider_error");
  });

  test("reuse path times out a turn that never finishes", async () => {
    /**
     * A wedged reused-conversation turn is bounded by the schedule turn
     * timeout, so it cannot hold the worker (and every other schedule) forever.
     */

    // GIVEN a recurring reuse schedule whose first run succeeds
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Stuck Reuse",
      cronExpression: rruleExpr,
      message: "Do the thing",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    // AND a 1s turn timeout
    const originalConfig = loadRawConfig();
    saveRawConfig({
      ...originalConfig,
      timeouts: {
        ...z.object({}).passthrough().optional().parse(originalConfig.timeouts),
        scheduleTurnTimeoutSec: 1,
      },
    });

    try {
      // WHEN the next run's turn never finishes
      forceScheduleDue(schedule.id);
      processMessageImpl = () => new Promise<never>(() => {});

      await runDueSchedulesOnce();

      // THEN the run is recorded as a timeout error
      const runs = getScheduleRuns(schedule.id);
      expect(runs.length).toBe(2);
      expect(runs[0].status).toBe("error");
    } finally {
      saveRawConfig(originalConfig);
    }
  }, 10_000);
});

describe("scheduler talk-mode runner option propagation", () => {
  test("talk-mode propagates conversationType=scheduled and scheduleJobId", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Quiet Talk Mode",
      cronExpression: rruleExpr,
      message: "Background work",
      syntax: "rrule",
      expression: rruleExpr,
      quiet: true,
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(runBackgroundJobOptions).toHaveLength(1);
    const opts = runBackgroundJobOptions[0]!;
    expect(opts.conversationType).toBe("scheduled");
    expect(opts.scheduleJobId).toBe(schedule.id);
    expect(opts.groupId).toBe("system:scheduled");
  });

  test("talk-mode always suppresses the runner's per-attempt failure emission", async () => {
    // The retry policy owns the single user-facing alert for a failing
    // schedule (fired once, at exhaustion), so the runner must stay quiet
    // per attempt whether or not the schedule itself is quiet.
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Loud Talk Mode",
      cronExpression: rruleExpr,
      message: "Background work",
      syntax: "rrule",
      expression: rruleExpr,
      // quiet defaults to false
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(runBackgroundJobOptions).toHaveLength(1);
    expect(runBackgroundJobOptions[0]!.suppressFailureNotifications).toBe(true);
  });

  test("talk-mode bootstrap failure writes sentinel conversationId, not empty string", async () => {
    /**
     * Regression: `runBackgroundJob` returns `{ conversationId: "", ok: false }`
     * when bootstrap throws before the conversation row is assigned. The
     * scheduler previously stored that empty string in the cron_runs DB row.
     * Guard ensures we substitute a recognizable sentinel.
     */
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Bootstrap Failure",
      cronExpression: rruleExpr,
      message: "x",
      syntax: "rrule",
      expression: rruleExpr,
    });
    forceScheduleDue(schedule.id);
    runBackgroundJobBootstrapFails = true;

    await runDueSchedulesOnce();

    const runs = getScheduleRuns(schedule.id);
    expect(runs.length).toBe(1);
    expect(runs[0].status).toBe("error");
    // Critical: must NOT be empty — the DB column should carry a marker that
    // identifies this run as a bootstrap-failure case.
    expect(runs[0].conversationId).not.toBe("");
    expect(runs[0].conversationId).toBe(`bootstrap-error:${schedule.id}`);
  });

  test("talk-mode fires onScheduleConversationCreated synchronously via runner callback (BEFORE the runner returns)", async () => {
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "SSE timing",
      cronExpression: rruleExpr,
      message: "x",
      syntax: "rrule",
      expression: rruleExpr,
    });
    forceScheduleDue(schedule.id);

    const sseCalls: Array<{
      conversationId: string;
      scheduleJobId: string;
      title: string;
    }> = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        if (event.message.type === "schedule_conversation_created") {
          sseCalls.push({
            conversationId: event.message.conversationId,
            scheduleJobId: event.message.scheduleJobId,
            title: event.message.title,
          });
        }
      },
    });
    await runDueSchedulesOnce();
    subscription.dispose();

    expect(sseCalls).toHaveLength(1);
    expect(sseCalls[0]).toMatchObject({
      scheduleJobId: schedule.id,
      title: "SSE timing",
    });
    // The mock runner fires the callback synchronously after creating the
    // conversation row, so the conversationId must be the same id the runner
    // ultimately reports.
    expect(processedMessages).toHaveLength(1);
    expect(sseCalls[0].conversationId).toBe(
      processedMessages[0].conversationId,
    );
  });
});

describe("scheduler per-run spending limit", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM llm_usage_events");
  });

  async function createRecurringSchedule(name: string) {
    const rruleExpr = buildEveryMinuteRrule();
    return createSchedule({
      name,
      cronExpression: rruleExpr,
      message: "Summarize the day",
      syntax: "rrule",
      expression: rruleExpr,
    });
  }

  test("a run that spends past its limit fails and pauses the schedule instead of retrying", async () => {
    // GIVEN a recurring schedule limited to $1.00 per run
    const schedule = await createRecurringSchedule("Costly digest");
    await updateSchedule(schedule.id, { maxRunCostUsd: 1 });

    // WHEN a run spends $2.50
    runBackgroundJobSpendUsd = 2.5;
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    // THEN the run is recorded as an error naming the spend and the limit
    const runs = getScheduleRuns(schedule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("error");
    expect(runs[0].error).toContain("$2.50");
    expect(runs[0].error).toContain("$1.00");

    // AND the schedule is paused, so it does not run again even when due
    expect(getSchedule(schedule.id)?.enabled).toBe(false);
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();
    expect(getScheduleRuns(schedule.id)).toHaveLength(1);
  });

  test("a run within its limit completes normally", async () => {
    // GIVEN a recurring schedule limited to $5.00 per run
    const schedule = await createRecurringSchedule("Cheap digest");
    await updateSchedule(schedule.id, { maxRunCostUsd: 5 });

    // WHEN a run spends $2.00
    runBackgroundJobSpendUsd = 2;
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    // THEN the run succeeds and the schedule stays enabled
    expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
    expect(getSchedule(schedule.id)?.enabled).toBe(true);
  });

  test("a schedule without a limit is never stopped for spend", async () => {
    // GIVEN a recurring schedule with no limit
    const schedule = await createRecurringSchedule("Unlimited digest");
    expect(schedule.maxRunCostUsd).toBeNull();

    // WHEN a run spends $100.00
    runBackgroundJobSpendUsd = 100;
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    // THEN the run succeeds and the schedule stays enabled
    expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
    expect(getSchedule(schedule.id)?.enabled).toBe(true);
  });

  test("a run that times out and overspends keeps the timeout as the first error", async () => {
    /**
     * First error wins: the overspend is read after the run ends, so a run
     * that already failed for another reason keeps that reason. The overspend
     * text must not overwrite it, and the timeout path — not the cost stop —
     * owns the outcome.
     */

    // GIVEN a recurring reuse schedule limited to $1.00 per run whose first
    // run succeeds and creates the reused conversation
    const rruleExpr = buildEveryMinuteRrule();
    const schedule = await createSchedule({
      name: "Timeout overspend",
      cronExpression: rruleExpr,
      message: "Do the thing",
      syntax: "rrule",
      expression: rruleExpr,
      reuseConversation: true,
    });
    await updateSchedule(schedule.id, { maxRunCostUsd: 1 });
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    // AND a 1s turn timeout for the next firing
    const originalConfig = loadRawConfig();
    saveRawConfig({
      ...originalConfig,
      timeouts: {
        ...z.object({}).passthrough().optional().parse(originalConfig.timeouts),
        scheduleTurnTimeoutSec: 1,
      },
    });

    try {
      // WHEN the next run's turn never finishes but spends $2.50 while it runs
      processMessageImpl = async (conversationId: string) => {
        const runId = getScheduleRuns(schedule.id)[0]?.id;
        if (runId) {
          getSqlite().run(
            `INSERT INTO llm_usage_events
               (id, created_at, cron_run_id, actor, provider, model,
                input_tokens, output_tokens, estimated_cost_usd, pricing_status)
             VALUES (?, ?, ?, 'main_agent', 'test', 'test-model', 0, 0, ?, 'priced')`,
            [crypto.randomUUID(), Date.now(), runId, 2.5],
          );
        }
        processedMessages.push({ conversationId, message: "Do the thing" });
        return new Promise<never>(() => {});
      };

      forceScheduleDue(schedule.id);
      await runDueSchedulesOnce();

      // THEN the recorded error is the timeout, not the overspend
      const runs = getScheduleRuns(schedule.id);
      expect(runs).toHaveLength(2);
      expect(runs[0].status).toBe("error");
      expect(runs[0].error).toContain("time limit");
      expect(runs[0].error).not.toContain("$2.50");

      // AND the schedule is not paused — the cost stop never took the run
      expect(getSchedule(schedule.id)?.enabled).toBe(true);
    } finally {
      saveRawConfig(originalConfig);
      processMessageImpl = captureProcessedMessage;
    }
  }, 10_000);
});

describe("scheduler workflow-mode spending limit", () => {
  // The workflow run outlives the tick, so the run manager guards its spend;
  // these tests capture what the scheduler hands it.
  let started: StartWorkflowOptions[] = [];
  let startSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(() => {
    started = [];
    startSpy = spyOn(WorkflowRunManager.prototype, "start").mockImplementation(
      (opts: StartWorkflowOptions) => {
        started.push(opts);
        return { runId: `wf-run-${started.length}` };
      },
    );
  });

  afterEach(() => {
    startSpy?.mockRestore();
  });

  async function createWorkflowSchedule(name: string) {
    const rruleExpr = buildEveryMinuteRrule();
    return createSchedule({
      name,
      cronExpression: rruleExpr,
      message: "",
      syntax: "rrule",
      expression: rruleExpr,
      mode: "workflow",
      workflowName: "nightly-digest",
    });
  }

  test("a workflow run that goes over the schedule's limit pauses the schedule", async () => {
    // GIVEN a recurring workflow schedule limited to $1.00 per run
    const schedule = await createWorkflowSchedule("Costly workflow");
    await updateSchedule(schedule.id, { maxRunCostUsd: 1 });

    // WHEN it fires
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    // THEN the workflow run carries the limit and the launch is recorded
    expect(started).toHaveLength(1);
    expect(started[0]!.maxCostUsd).toBe(1);
    expect(getScheduleRuns(schedule.id)[0]?.status).toBe("ok");
    expect(getSchedule(schedule.id)?.enabled).toBe(true);

    // AND when the run manager reports $2.50 spent, the schedule is paused
    await started[0]!.onCostLimitExceeded?.(2.5);
    expect(getSchedule(schedule.id)?.enabled).toBe(false);
    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();
    expect(started).toHaveLength(1);
  });

  test("a workflow schedule without a limit starts an unguarded run", async () => {
    const schedule = await createWorkflowSchedule("Unlimited workflow");

    forceScheduleDue(schedule.id);
    await runDueSchedulesOnce();

    expect(started).toHaveLength(1);
    expect(started[0]).not.toHaveProperty("maxCostUsd");
    expect(started[0]).not.toHaveProperty("onCostLimitExceeded");
  });
});

/**
 * Wiring tests for the schedule-result notification: which schedule runs reach
 * the producer, and with what.
 *
 * The producer's own gates (already notified / nothing to say / flag off) are
 * covered in `notifications/schedule-result-producer.test.ts`. What
 * is checked here is the scheduler's half of the contract, which the producer
 * cannot verify about itself: that a successful execute-mode run calls it at
 * all, that a quiet successful execute-mode run does not, that a failed run
 * does not, that the other modes are left alone, and that `runStartedAt` is
 * captured before the run rather than after. The start bound keeps a reused
 * conversation's earlier notifications from silencing later runs.
 */

describe("schedule result notification wiring", () => {
  let restoreFastTimers: (() => void) | undefined;
  beforeAll(() => {
    restoreFastTimers = installFastTimers();
  });
  afterAll(() => {
    restoreFastTimers?.();
  });

  beforeEach(() => {
    clearConversations();
    _clearRegistryForTesting();
  });

  test("a successful execute-mode run reaches the producer", async () => {
    const schedule = await createSchedule({
      name: "Morning briefing",
      cronExpression: "0 9 * * *",
      message: "Summarize my inbox",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(producerCalls).toHaveLength(1);
    expect(producerCalls[0].scheduleId).toBe(schedule.id);
    expect(producerCalls[0].scheduleName).toBe("Morning briefing");
    expect(producerCalls[0].conversationId).toBeTruthy();

    // The producer must be handed the run the scheduler actually recorded, so
    // its dedupe key names this firing and not some other.
    const runs = getScheduleRuns(schedule.id);
    expect(producerCalls[0].runId).toBe(runs[0].id);
    expect(runs[0].conversationId).toBe(producerCalls[0].conversationId);
  });

  test("a successful quiet execute-mode run does not reach the producer", async () => {
    // Quiet suppresses the automatic schedule-result fallback. The run still
    // completes; only the completion notification is skipped.
    const schedule = await createSchedule({
      name: "Morning briefing",
      cronExpression: "0 9 * * *",
      message: "Summarize my inbox",
      syntax: "cron",
      expression: "0 9 * * *",
      quiet: true,
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
    expect(producerCalls).toHaveLength(0);
  });

  test("waits for a delegated advisor so the result is the informed reply", async () => {
    // A scheduled turn that consults an advisor resolves as soon as its own
    // reply is written. The advisor's guidance arrives later, through a
    // continuation turn, and the producer fires once and reads the latest row.
    // Without the wait the schedule ships the pre-consult reply and the
    // guidance never reaches the user at all.
    const schedule = await createSchedule({
      name: "Morning briefing",
      cronExpression: "0 9 * * *",
      message: "Summarize my inbox",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    forceScheduleDue(schedule.id);

    delegateOnRun = (conversationId) => {
      // The turn's own reply, written before the guidance exists.
      addMessage(conversationId, "assistant", "Here is a first pass.");

      const cronRunId = getScheduleRuns(schedule.id)[0].id;
      const child = attachRunningChild(conversationId, cronRunId);
      let continuationRunning = false;
      setConversation(
        conversationId,
        asConversation({
          isProcessing: () => continuationRunning,
          currentTurnCronRunId: cronRunId,
          snapshotQueuedMessages: () => [],
        }),
      );

      // The advisor settles, then its notification starts the continuation
      // that writes the reply its guidance informed.
      setTimeout(() => {
        child.settle();
        continuationRunning = true;
        setTimeout(() => {
          addMessage(
            conversationId,
            "assistant",
            "Revised with the advisor's guidance.",
          );
          continuationRunning = false;
        }, 120);
      }, 120);
    };

    await runDueSchedulesOnce();

    expect(producerCalls).toHaveLength(1);
    // The row the real producer would have read.
    expect(producerSawText[0]).toContain("advisor's guidance");
  });

  test("a run that delegated nothing reaches the producer without waiting", async () => {
    // The wait must cost an ordinary schedule nothing: no children means
    // there is nothing to settle.
    const schedule = await createSchedule({
      name: "Morning briefing",
      cronExpression: "0 9 * * *",
      message: "Summarize my inbox",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    forceScheduleDue(schedule.id);

    delegateOnRun = (conversationId) => {
      addMessage(conversationId, "assistant", "Done.");
    };

    const before = Date.now();
    await runDueSchedulesOnce();

    expect(producerCalls).toHaveLength(1);
    expect(producerSawText[0]).toContain("Done.");
    expect(Date.now() - before).toBeLessThan(200);
  });

  for (const quiet of [false, true]) {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      test(`waits for a ${status} background command and its final wake (quiet=${quiet})`, async () => {
        const schedule = await createSchedule({
          name: "Background report",
          message: "Run the report in the background",
          syntax: "cron",
          expression: "0 9 * * *",
          quiet,
        });
        forceScheduleDue(schedule.id);
        const started = Promise.withResolvers<string>();
        const finishWake = Promise.withResolvers<void>();
        delegateOnRun = (conversationId) => {
          addMessage(conversationId, "assistant", "The command is running.");
          setConversation(
            conversationId,
            asConversation({
              isProcessing: () => false,
              snapshotQueuedMessages: () => [],
            }),
          );
          registerBackgroundTool({
            id: "bg-scheduled",
            cronRunId: getScheduleRuns(schedule.id)[0].id,
            conversationId,
            toolName: "bash",
            command: "generate-report",
            startedAt: Date.now(),
            cancel: () => {},
          });
          if (status === "cancelled") {
            cancelBackgroundTool("bg-scheduled");
          }
          started.resolve(conversationId);
        };

        let scheduleSettled = false;
        const scheduledRun = runDueSchedulesOnce().then(() => {
          scheduleSettled = true;
        });
        const conversationId = await started.promise;
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(scheduleSettled).toBe(false);
        expect(producerCalls).toHaveLength(0);

        clearConversations();
        removeBackgroundTool("bg-scheduled");
        const wake = agentWake.wakeAgentForOpportunity(
          {
            conversationId,
            cronRunId: getScheduleRuns(schedule.id)[0].id,
            hint: `Background command ${status}`,
            source: "background-tool",
          },
          {
            resolveTarget: async () => {
              await finishWake.promise;
              addMessage(
                conversationId,
                "assistant",
                `Final result: ${status}.`,
              );
              return null;
            },
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(scheduleSettled).toBe(false);
        expect(producerCalls).toHaveLength(0);

        finishWake.resolve();
        await wake;
        await scheduledRun;
        expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
        expect(producerCalls).toHaveLength(quiet ? 0 : 1);
        if (!quiet) {
          expect(producerSawText).toEqual([`Final result: ${status}.`]);
        }
      });
    }
  }

  for (const quiet of [false, true]) {
    for (const kind of ["bash", "host_bash", "wake", "subagent"] as const) {
      test(`a timed-out ${kind} fails without a partial result (quiet=${quiet})`, async () => {
        const timeouts = getConfig().timeouts;
        setConfig("timeouts", { ...timeouts, scheduleTurnTimeoutSec: 1 });
        const schedule = await createSchedule({
          name: "Background report",
          message: "Prepare the report",
          syntax: "cron",
          expression: "0 9 * * *",
          maxRetries: 1,
          quiet,
        });
        forceScheduleDue(schedule.id);
        let cancelled = false;
        let parentAborted = false;
        let wake:
          | ReturnType<typeof agentWake.wakeAgentForOpportunity>
          | undefined;
        const finishLookup = Promise.withResolvers<void>();
        delegateOnRun = (conversationId) => {
          addMessage(
            conversationId,
            "assistant",
            "The report is still running.",
          );
          const cronRunId = getScheduleRuns(schedule.id)[0].id;
          setConversation(
            conversationId,
            asConversation({
              isProcessing: () => false,
              snapshotQueuedMessages: () => [],
              abortScheduledRun: (runId: string) => {
                expect(runId).toBe(cronRunId);
                parentAborted = true;
              },
            }),
          );
          if (kind === "wake") {
            wake = agentWake.wakeAgentForOpportunity(
              {
                conversationId,
                cronRunId: getScheduleRuns(schedule.id)[0].id,
                source: "background-tool",
                hint: "The command finished",
              },
              {
                resolveTarget: async () => {
                  await finishLookup.promise;
                  return asConversation({
                    waitForIdle: async () => true,
                    isProcessing: () => false,
                  });
                },
              },
            );
          } else {
            let toolConversationId = conversationId;
            if (kind === "subagent") {
              attachRunningChild(conversationId, cronRunId);
              toolConversationId =
                getSubagentManager().getChildrenOf(conversationId)[0]
                  .conversationId;
            }
            registerBackgroundTool({
              id: "bg-timeout",
              cronRunId,
              conversationId: toolConversationId,
              toolName: kind,
              command: "generate-report",
              startedAt: Date.now(),
              cancel: () => {
                cancelled = true;
                removeBackgroundTool("bg-timeout");
              },
            });
          }
        };
        try {
          const result = await runDueSchedulesOnce();
          expect(getScheduleRuns(schedule.id)[0]).toMatchObject({
            status: "error",
            error: "Scheduled work did not finish before its time limit",
          });
          expect(producerCalls).toHaveLength(0);
          expect(parentAborted).toBe(true);
          if (kind !== "wake") {
            expect(cancelled).toBe(true);
          }
          finishLookup.resolve();
          if (wake) {
            expect(await wake).toMatchObject({
              invoked: false,
              reason: "timeout",
            });
          }
          expect(result.failed).toBe(1);
        } finally {
          finishLookup.resolve();
          await wake;
          removeBackgroundTool("bg-timeout");
          setConfig("timeouts", timeouts);
        }
      });
    }
  }

  for (const userTurnActive of [true, false]) {
    test(`timeout preserves unrelated work (user turn active=${userTurnActive})`, async () => {
      const timeouts = getConfig().timeouts;
      setConfig("timeouts", { ...timeouts, scheduleTurnTimeoutSec: 1 });
      const schedule = await createSchedule({
        name: "Report",
        message: "Prepare a report",
        syntax: "cron",
        expression: "0 9 * * *",
        maxRetries: 1,
      });
      forceScheduleDue(schedule.id);
      const controller = new AbortController();
      const queue = new MessageQueue();
      const userEvents: string[] = [];
      const cancelledTools: string[] = [];
      let conversationId = "";
      let runId = "";
      let settleUserChild: (() => void) | undefined;
      delegateOnRun = (id) => {
        conversationId = id;
        runId = getScheduleRuns(schedule.id)[0].id;
        const ctx: AbortContext = {
          conversationId: id,
          currentTurnCronRunId: userTurnActive ? undefined : runId,
          isProcessing: () => true,
          setProcessing: () => {},
          abortController: controller,
          queue,
          pendingInterruptRepair: false,
          prompter: new PermissionPrompter(() => {}),
          secretPrompter: new SecretPrompter(),
          pendingSurfaceActions: new Map(),
          surfaceActionRequestIds: new Set(),
          surfaceState: new Map(),
          accumulatedSurfaceState: new Map(),
          kickDrainQueue: async () => {},
        };
        setConversation(
          id,
          asConversation({
            ...ctx,
            surfaceState: new Map(),
            snapshotQueuedMessages: () => queue.snapshot(),
            abortScheduledRun: (run: string) => abortScheduledRun(ctx, run),
          }),
        );
        for (const owner of [undefined, runId, "run-other"]) {
          queue.push({
            content: "Follow-up",
            attachments: [],
            requestId: `queued-${owner ?? "user"}`,
            sentAt: Date.now(),
            cronRunId: owner,
            onEvent: (event) => {
              if (owner !== runId) {
                userEvents.push(event.type);
              }
            },
          });
          const id = `tool-${owner ?? "user"}`;
          registerBackgroundTool({
            id,
            cronRunId: owner,
            conversationId,
            toolName: "bash",
            command: "example-command",
            startedAt: Date.now(),
            cancel: () => {
              cancelledTools.push(id);
              removeBackgroundTool(id);
            },
          });
        }
        attachRunningChild(id, runId);
        settleUserChild = attachRunningChild(id).settle;
      };
      try {
        await runDueSchedulesOnce();
        expect(controller.signal.aborted).toBe(!userTurnActive);
        expect(queue.snapshot().map((message) => message.requestId)).toEqual([
          "queued-user",
          "queued-run-other",
        ]);
        expect(userEvents).toEqual([]);
        expect(cancelledTools).toEqual([`tool-${runId}`]);
        const children = getSubagentManager().getChildrenOf(conversationId);
        expect(
          children.find((child) => child.config.cronRunId === runId)?.status,
        ).toBe("aborted");
        expect(
          children.find((child) => child.config.cronRunId === undefined)
            ?.status,
        ).toBe("running");
        expect(producerCalls).toHaveLength(0);
      } finally {
        settleUserChild?.();
        _clearRegistryForTesting();
        setConfig("timeouts", timeouts);
      }
    });
  }

  for (const kind of [
    "turn",
    "queue",
    "command",
    "child",
    "wake",
    "dispatch",
  ] as const) {
    test(`unrelated ${kind} does not keep a settled firing open`, async () => {
      const timeouts = getConfig().timeouts;
      setConfig("timeouts", { ...timeouts, scheduleTurnTimeoutSec: 1 });
      const schedule = await createSchedule({
        name: "Report",
        message: "Prepare a report",
        syntax: "cron",
        expression: "0 9 * * *",
      });
      forceScheduleDue(schedule.id);
      const delegated = Promise.withResolvers<void>();
      const releaseWake = Promise.withResolvers<void>();
      let wake:
        | ReturnType<typeof agentWake.wakeAgentForOpportunity>
        | undefined;
      let userChild: ReturnType<typeof attachRunningChild> | undefined;
      let conversationId = "";
      delegateOnRun = (id) => {
        conversationId = id;
        const runId = getScheduleRuns(schedule.id)[0].id;
        const queue = new MessageQueue();
        if (kind === "queue") {
          queue.push({
            content: "User follow-up",
            attachments: [],
            requestId: "queued-user",
            sentAt: Date.now(),
            onEvent: () => {},
          });
        }
        setConversation(
          id,
          asConversation({
            isProcessing: () => kind === "turn",
            currentTurnCronRunId: undefined,
            pendingQueuedDispatches:
              kind === "dispatch"
                ? new Map<string | null, Set<QueuedDispatch>>([
                    [
                      "run-other",
                      new Set([
                        { controller: new AbortController(), messages: [] },
                      ]),
                    ],
                    [
                      null,
                      new Set([
                        { controller: new AbortController(), messages: [] },
                      ]),
                    ],
                  ])
                : new Map(),
            snapshotQueuedMessages: () => queue.snapshot(),
          }),
        );
        registerBackgroundTool({
          id: "owned-command",
          conversationId: id,
          cronRunId: runId,
          toolName: "bash",
          command: "report",
          startedAt: Date.now(),
          cancel: () => {},
        });
        if (kind === "command") {
          registerBackgroundTool({
            id: "user-command",
            conversationId: id,
            toolName: "bash",
            command: "user-work",
            startedAt: Date.now(),
            cancel: () => {},
          });
        }
        if (kind === "child") {
          userChild = attachRunningChild(id);
        }
        if (kind === "wake") {
          wake = agentWake.wakeAgentForOpportunity(
            {
              conversationId: id,
              source: "background-tool",
              hint: "Unrelated result",
              cronRunId: "run-other",
            },
            {
              resolveTarget: async () => {
                await releaseWake.promise;
                return null;
              },
            },
          );
        }
        delegated.resolve();
      };
      try {
        const scheduledRun = runDueSchedulesOnce();
        await delegated.promise;
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(producerCalls).toHaveLength(0);
        addMessage(conversationId, "assistant", "Report finished.");
        removeBackgroundTool("owned-command");
        await scheduledRun;
        expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
        expect(producerSawText).toEqual(["Report finished."]);
      } finally {
        releaseWake.resolve();
        await wake;
        userChild?.settle();
        _clearRegistryForTesting();
        setConfig("timeouts", timeouts);
      }
    });
  }

  for (const location of [
    "parent",
    "completed-child",
    "reused-child",
  ] as const) {
    test(`waits for owned queued work in a ${location}`, async () => {
      const schedule = await createSchedule({
        name: "Report",
        message: "Prepare a report",
        syntax: "cron",
        expression: "0 9 * * *",
      });
      forceScheduleDue(schedule.id);
      const delegated = Promise.withResolvers<string>();
      const queue = new MessageQueue();
      delegateOnRun = (id) => {
        const runId = getScheduleRuns(schedule.id)[0].id;
        queue.push({
          content: "Continue report",
          attachments: [],
          requestId: "queued-schedule",
          sentAt: Date.now(),
          cronRunId: runId,
          onEvent: () => {},
        });
        const live = asConversation({
          isProcessing: () => false,
          snapshotQueuedMessages: () => queue.snapshot(),
        });
        if (location === "parent") {
          setConversation(id, live);
        } else {
          attachRunningChild(
            id,
            location === "reused-child" ? undefined : runId,
          ).settle();
          setSubagentConversation(
            getSubagentManager().getChildrenOf(id)[0].conversationId,
            live,
          );
        }
        delegated.resolve(id);
      };
      const scheduledRun = runDueSchedulesOnce();
      const id = await delegated.promise;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(producerCalls).toHaveLength(0);
      addMessage(id, "assistant", "Final report.");
      queue.clear();
      await scheduledRun;
      expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
      expect(producerSawText).toEqual(["Final report."]);
    });
  }

  test("waits for a dequeued dispatch before its processing claim", async () => {
    const schedule = await createSchedule({
      name: "Report",
      message: "Prepare report",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    forceScheduleDue(schedule.id);
    const entered = Promise.withResolvers<string>();
    const dispatches = new Map<string, Set<QueuedDispatch>>();
    delegateOnRun = (id) => {
      dispatches.set(
        getScheduleRuns(schedule.id)[0].id,
        new Set([{ controller: new AbortController(), messages: [] }]),
      );
      setConversation(
        id,
        asConversation({
          isProcessing: () => false,
          snapshotQueuedMessages: () => [],
          pendingQueuedDispatches: dispatches,
        }),
      );
      entered.resolve(id);
    };
    const scheduledRun = runDueSchedulesOnce();
    const id = await entered.promise;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(producerCalls).toHaveLength(0);
    addMessage(id, "assistant", "Final report.");
    dispatches.clear();
    await scheduledRun;
    expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
    expect(producerSawText).toEqual(["Final report."]);
  });

  test("captures runStartedAt before the run, not after", async () => {
    const before = Date.now();
    const schedule = await createSchedule({
      name: "Morning briefing",
      cronExpression: "0 9 * * *",
      message: "Summarize my inbox",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    // Stamped at or after the moment this test began and at or before the
    // run's own reply. A timestamp taken after the run would sit past any
    // notification the run emitted, so the probe would miss it and every
    // well-authored schedule would notify twice.
    const runs = getScheduleRuns(schedule.id);
    expect(producerCalls[0].runStartedAt).toBeGreaterThanOrEqual(before);
    expect(producerCalls[0].runStartedAt).toBeLessThanOrEqual(
      runs[0].startedAt,
    );
  });

  test("a failed run does not reach the producer", async () => {
    // A failure has its own alerting path (the retry policy's exhaustion
    // alert). Notifying here would pair every failure with a second message
    // carrying whatever half-finished text the run left behind.
    runBackgroundJobShouldFail = true;
    const schedule = await createSchedule({
      name: "Morning briefing",
      cronExpression: "0 9 * * *",
      message: "Summarize my inbox",
      syntax: "cron",
      expression: "0 9 * * *",
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(getScheduleRuns(schedule.id)[0].status).toBe("error");
    expect(producerCalls).toHaveLength(0);
  });

  test("notify-mode schedules are left alone", async () => {
    // Notify mode already is a notification; the fallback would duplicate it.
    const schedule = await createSchedule({
      name: "Drink water",
      cronExpression: "0 9 * * *",
      message: "Time to drink water",
      syntax: "cron",
      expression: "0 9 * * *",
      mode: "notify",
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(getScheduleRuns(schedule.id)[0].status).toBe("ok");
    expect(producerCalls).toHaveLength(0);
  });

  test("script-mode schedules are left alone", async () => {
    // No agent turn runs, so there is no reply to carry and nothing the
    // producer could say.
    const schedule = await createSchedule({
      name: "Rotate logs",
      cronExpression: "0 9 * * *",
      message: "unused",
      syntax: "cron",
      expression: "0 9 * * *",
      mode: "script",
      script: "true",
    });
    forceScheduleDue(schedule.id);

    await runDueSchedulesOnce();

    expect(producerCalls).toHaveLength(0);
  });
});

describe("scheduled agent wakes", () => {
  const mockWakeAgentForOpportunity = mock(
    async (_opts: agentWake.WakeOptions): Promise<agentWake.WakeResult> => ({
      invoked: true,
      producedToolCalls: false,
    }),
  );
  let wakeSpy: ReturnType<typeof spyOn>;
  beforeAll(() => {
    wakeSpy = spyOn(agentWake, "wakeAgentForOpportunity").mockImplementation(
      mockWakeAgentForOpportunity,
    );
  });
  afterAll(() => {
    wakeSpy.mockRestore();
  });

  describe("scheduler wake mode", () => {
    beforeEach(() => {
      mockWakeAgentForOpportunity.mockClear();
    });

    test("wake schedule calls wakeAgentForOpportunity with correct args", async () => {
      // GIVEN a one-shot wake schedule targeting a local conversation
      createConversation({ id: "conv-xyz" });
      const schedule = await createOwnerDeferredWake({
        conversationId: "conv-xyz",
        hint: "Check back on this",
        fireAt: Date.now() - 1000,
        name: "Wake Test",
      });
      forceScheduleDue(schedule.id);

      // WHEN the scheduler fires
      await runDueSchedulesOnce();

      // THEN wakeAgentForOpportunity is called with the correct arguments,
      // including the target conversation's guardian resting trust, which the
      // resumed turn runs under.
      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(mockWakeAgentForOpportunity).toHaveBeenCalledWith({
        conversationId: "conv-xyz",
        hint: "Check back on this",
        source: "defer",
        persistTriggerAsEvent: true,
        trustContext: INTERNAL_GUARDIAN_TRUST_CONTEXT,
        // Every schedule is pinned at creation, so the row always carries a
        // profile for the woken turn to run under.
        forceOverrideProfile: resolveDefaultScheduleInferenceProfile()!,
        // The firing's run id, which stamps the woken turn's usage.
        cronRunId: expect.any(String),
      });

      // AND processMessage is never called (wake mode doesn't use it)
      expect(mockProcessMessage).not.toHaveBeenCalled();
    });

    test("a wake on a remote-channel conversation carries no elevated trust", async () => {
      // GIVEN a wake schedule whose target conversation originated on a remote
      // channel, so no resting trust can be reconstructed for it
      createConversation({ id: "conv-telegram" });
      setConversationOriginChannelIfUnset("conv-telegram", "telegram");
      const schedule = await createSchedule({
        name: "Remote Wake",
        message: "Follow up",
        mode: "wake",
        wakeConversationId: "conv-telegram",
        nextRunAt: Date.now() - 1000,
      });
      forceScheduleDue(schedule.id);

      // WHEN the scheduler fires
      await runDueSchedulesOnce();

      // THEN the wake runs with no trust context at all, so the turn resolves the
      // fail-closed `unknown` class and sensitive tools stay denied
      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(mockWakeAgentForOpportunity).toHaveBeenCalledWith({
        conversationId: "conv-telegram",
        hint: "Follow up",
        source: "defer",
        persistTriggerAsEvent: true,
        forceOverrideProfile: resolveDefaultScheduleInferenceProfile()!,
        // The firing's run id, which stamps the woken turn's usage.
        cronRunId: expect.any(String),
      });
    });

    test("missing wakeConversationId logs warning and completes (not fails)", async () => {
      // GIVEN a one-shot wake schedule WITHOUT a conversation ID
      // We need to create it with a wakeConversationId first (validation requires it),
      // then clear it at the DB level to simulate a missing value at runtime.
      const schedule = await createSchedule({
        name: "Wake No Conv",
        message: "Missing conv",
        mode: "wake",
        wakeConversationId: "conv-placeholder",
        nextRunAt: Date.now() - 1000,
      });
      getSqlite().run(
        "UPDATE cron_jobs SET wake_conversation_id = NULL WHERE id = ?",
        [schedule.id],
      );
      forceScheduleDue(schedule.id);

      // WHEN the scheduler fires
      await runDueSchedulesOnce();

      // THEN wakeAgentForOpportunity is NOT called
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();

      // AND the one-shot is completed (not failed) — check status is 'fired' not 'cancelled'
      const row = getSqlite()
        .query<
          { status: string },
          SQLQueryBindings[]
        >("SELECT status FROM cron_jobs WHERE id = ?")
        .get(schedule.id);
      expect(row?.status).toBe("fired");
    });

    test("successful wake marks one-shot as completed", async () => {
      // GIVEN a one-shot wake schedule
      mockWakeAgentForOpportunity.mockResolvedValueOnce({
        invoked: true,
        producedToolCalls: false,
      });

      const schedule = await createSchedule({
        name: "Wake Complete",
        message: "Should complete",
        mode: "wake",
        wakeConversationId: "conv-abc",
        nextRunAt: Date.now() - 1000,
      });
      forceScheduleDue(schedule.id);

      // WHEN the scheduler fires
      await runDueSchedulesOnce();

      // THEN the one-shot is marked as completed (status = 'fired')
      const row = getSqlite()
        .query<
          { status: string },
          SQLQueryBindings[]
        >("SELECT status FROM cron_jobs WHERE id = ?")
        .get(schedule.id);
      expect(row?.status).toBe("fired");
    });

    test("failed wake marks one-shot as failed", async () => {
      // GIVEN a one-shot wake schedule where wakeAgentForOpportunity throws
      mockWakeAgentForOpportunity.mockRejectedValueOnce(
        new Error("Wake failed"),
      );

      const schedule = await createSchedule({
        name: "Wake Fail",
        message: "Should fail",
        mode: "wake",
        wakeConversationId: "conv-fail",
        nextRunAt: Date.now() - 1000,
      });
      forceScheduleDue(schedule.id);

      // WHEN the scheduler fires
      await runDueSchedulesOnce();

      // THEN the one-shot is reverted to 'active' for retry (failOneShot behavior)
      const row = getSqlite()
        .query<
          { status: string },
          SQLQueryBindings[]
        >("SELECT status FROM cron_jobs WHERE id = ?")
        .get(schedule.id);
      expect(row?.status).toBe("active");
    });

    test("retries wake when wakeAgentForOpportunity returns timeout", async () => {
      // GIVEN wakeAgentForOpportunity returns timeout on first call, then succeeds
      mockWakeAgentForOpportunity
        .mockResolvedValueOnce({
          invoked: false,
          producedToolCalls: false,
          reason: "timeout",
        })
        .mockResolvedValueOnce({
          invoked: true,
          producedToolCalls: false,
        });

      const schedule = await createSchedule({
        name: "Wake Retry",
        message: "Retry after timeout",
        mode: "wake",
        wakeConversationId: "conv-retry",
        nextRunAt: Date.now() - 1000,
      });
      forceScheduleDue(schedule.id);

      // WHEN the first tick runs
      await runDueSchedulesOnce();

      // THEN the job is NOT completed — it's reverted to 'active' for retry
      const rowAfterFirst = getSqlite()
        .query<
          { status: string; retry_count: number },
          SQLQueryBindings[]
        >("SELECT status, retry_count FROM cron_jobs WHERE id = ?")
        .get(schedule.id);
      expect(rowAfterFirst?.status).toBe("active");
      expect(rowAfterFirst?.retry_count).toBe(1);

      // WHEN the second tick fires
      await runDueSchedulesOnce();

      // THEN the job IS completed (status = 'fired')
      const rowAfterSecond = getSqlite()
        .query<
          { status: string },
          SQLQueryBindings[]
        >("SELECT status FROM cron_jobs WHERE id = ?")
        .get(schedule.id);
      expect(rowAfterSecond?.status).toBe("fired");

      // AND wakeAgentForOpportunity was called twice total
      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(2);
    });

    test("fails wake after max retries on persistent timeout", async () => {
      // GIVEN wakeAgentForOpportunity always returns timeout
      mockWakeAgentForOpportunity.mockResolvedValue({
        invoked: false,
        producedToolCalls: false,
        reason: "timeout",
      });

      const schedule = await createSchedule({
        name: "Wake Max Retry",
        message: "Always busy",
        mode: "wake",
        wakeConversationId: "conv-busy",
        nextRunAt: Date.now() - 1000,
      });
      forceScheduleDue(schedule.id);

      // Simulate having already retried up to the max (set retry_count = 20)
      getSqlite().run("UPDATE cron_jobs SET retry_count = 20 WHERE id = ?", [
        schedule.id,
      ]);

      // WHEN the scheduler fires
      await runDueSchedulesOnce();

      // THEN the job is permanently failed (status = 'cancelled', enabled = false)
      const row = getSqlite()
        .query<
          { status: string; enabled: number },
          SQLQueryBindings[]
        >("SELECT status, enabled FROM cron_jobs WHERE id = ?")
        .get(schedule.id);
      expect(row?.status).toBe("cancelled");
      expect(row?.enabled).toBe(0);
    });
  });

  describe("scheduler wake mode run records and spending limit", () => {
    beforeEach(() => {
      const db = getDb();
      db.run("DELETE FROM llm_usage_events");
      mockWakeAgentForOpportunity.mockClear();
      mockWakeAgentForOpportunity.mockImplementation(() =>
        Promise.resolve({ invoked: true, producedToolCalls: false }),
      );
    });

    /** A wake that records `costUsd` of LLM spend against its firing's run. */
    function wakeSpending(costUsd: number) {
      mockWakeAgentForOpportunity.mockImplementation(async (opts) => {
        getSqlite().run(
          `INSERT INTO llm_usage_events
           (id, created_at, cron_run_id, actor, provider, model,
            input_tokens, output_tokens, estimated_cost_usd, pricing_status)
         VALUES (?, ?, ?, 'main_agent', 'test', 'test-model', 0, 0, ?, 'priced')`,
          [crypto.randomUUID(), Date.now(), opts?.cronRunId ?? null, costUsd],
        );
        return { invoked: true, producedToolCalls: false };
      });
    }

    async function createRecurringWake(name: string) {
      createConversation({ id: "conv-wake" });
      return createSchedule({
        name,
        message: "Check in",
        mode: "wake",
        wakeConversationId: "conv-wake",
        syntax: "cron",
        expression: "0 9 * * *",
        cronExpression: "0 9 * * *",
      });
    }

    test("a recurring wake that runs is recorded against its conversation", async () => {
      const schedule = await createRecurringWake("Recurring wake");
      forceScheduleDue(schedule.id);

      await runDueSchedulesOnce();

      const runs = getScheduleRuns(schedule.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: "ok",
        conversationId: "conv-wake",
      });
    });

    test("a wake that does not run leaves no run record", async () => {
      mockWakeAgentForOpportunity.mockImplementation(() =>
        Promise.resolve({
          invoked: false,
          producedToolCalls: false,
          reason: "not_found",
        }),
      );
      const schedule = await createRecurringWake("Missing target");
      forceScheduleDue(schedule.id);

      await runDueSchedulesOnce();

      expect(getScheduleRuns(schedule.id)).toHaveLength(0);
    });

    test("a wake that spends past its limit fails and pauses the schedule", async () => {
      // GIVEN a recurring wake limited to $1.00 per run
      const schedule = await createRecurringWake("Costly wake");
      await updateSchedule(schedule.id, { maxRunCostUsd: 1 });

      // WHEN its woken turn spends $2.50
      wakeSpending(2.5);
      forceScheduleDue(schedule.id);
      await runDueSchedulesOnce();

      // THEN the run is an error naming the spend and the limit
      const runs = getScheduleRuns(schedule.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]?.status).toBe("error");
      expect(runs[0]?.error).toContain("$2.50");
      expect(runs[0]?.error).toContain("$1.00");

      // AND the schedule is paused, so it does not wake again even when due
      expect(getSchedule(schedule.id)?.enabled).toBe(false);
      forceScheduleDue(schedule.id);
      await runDueSchedulesOnce();
      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    });

    test("a wake within its limit completes normally", async () => {
      const schedule = await createRecurringWake("Cheap wake");
      await updateSchedule(schedule.id, { maxRunCostUsd: 5 });

      wakeSpending(2);
      forceScheduleDue(schedule.id);
      await runDueSchedulesOnce();

      expect(getScheduleRuns(schedule.id)[0]?.status).toBe("ok");
      expect(getSchedule(schedule.id)?.enabled).toBe(true);
    });
  });
});
