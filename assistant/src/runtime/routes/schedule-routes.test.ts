import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import type { AssistantEventEnvelope } from "../../api/index.js";
import * as guardianReader from "../../contacts/guardian-delivery-reader.js";
import { SYNC_TAGS } from "../../daemon/message-types/sync.js";
import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../../daemon/trust-context.js";
import {
  insertPendingHeartbeatRun,
  startHeartbeatRun,
  supersedePendingRun,
} from "../../heartbeat/heartbeat-run-store.js";
import {
  archiveConversation,
  createConversation,
} from "../../persistence/conversation-crud.js";
import { getDb, getSqliteFrom } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import {
  clearLifecycleQuiesce,
  setLifecycleQuiesce,
} from "../../persistence/lifecycle-quiesce.js";
import { recordUsageEvent } from "../../persistence/llm-usage-store.js";
import { rawRun } from "../../persistence/raw-query.js";
import { LEGACY_DEFER_CREATED_BY } from "../../schedule/defer-provenance.js";
import { resolveDefaultScheduleInferenceProfile } from "../../schedule/inference-profile.js";
import {
  completeScheduleRun,
  createOwnerDeferredWake,
  createSchedule,
  createScheduleRun,
  type DeclaredScheduleDefinition,
  getSchedule,
  getScheduleRuns,
  listSchedules,
  setUserEnabled,
  upsertDeclaredSchedule,
} from "../../schedule/schedule-store.js";
import { runDueSchedulesOnce } from "../../schedule/scheduler.js";
import { getWorkspacePluginsDir } from "../../util/layout.js";
import * as agentWake from "../agent-wake.js";
import { assistantEventHub } from "../assistant-event-hub.js";
import { BadRequestError, ConflictError, NotFoundError } from "./errors.js";
import { ROUTES as HEARTBEAT_ROUTES } from "./heartbeat-routes.js";
import {
  ROUTES as SCHEDULE_ROUTES,
  scheduleRunSchema,
  scheduleSchema,
  scheduleUsageSummarySchema,
} from "./schedule-routes.js";
import type { RouteDefinition, RouteHandlerArgs } from "./types.js";

mock.module("../../heartbeat/heartbeat-service.js", () => ({
  HeartbeatService: {
    getInstance: () => null,
  },
}));

const getOrCreateCalls: Array<{
  conversationId: string;
  options?: Record<string, unknown>;
}> = [];
const processCalls: Array<Record<string, unknown>> = [];
let fakeConversation: {
  taskRunId?: string;
  processMessage: (options: Record<string, unknown>) => Promise<string>;
};

function resetConversationMock() {
  getOrCreateCalls.length = 0;
  processCalls.length = 0;
  fakeConversation = {
    taskRunId: "stale-task-run",
    async processMessage(options: Record<string, unknown>) {
      processCalls.push(options);
      return "message-id";
    },
  };
}

mock.module("../../daemon/conversation-store.js", () => ({
  getOrCreateConversation: async (
    conversationId: string,
    options?: Record<string, unknown>,
  ) => {
    getOrCreateCalls.push({ conversationId, options });
    return fakeConversation;
  },
}));

/**
 * Whether the daemon activated the fixture plugin. Run-now answers only for
 * plugins this process brought up, and no route test runs the plugin loader,
 * so the double says "activated" unless a case turns it off.
 */
let pluginActivated = true;
const realMtimeCache = await import("../../plugins/mtime-cache.js");
mock.module("../../plugins/mtime-cache.js", () => ({
  ...realMtimeCache,
  isPluginDirActivated: () => pluginActivated,
}));

await initializeDb();

function clearTables(): void {
  const db = getDb();
  db.run("DELETE FROM llm_usage_events");
  db.run("DELETE FROM heartbeat_runs");
  db.run("DELETE FROM cron_runs");
  db.run("DELETE FROM cron_jobs");
  db.run("DELETE FROM task_runs");
  db.run("DELETE FROM tasks");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

const schedulesResponseSchema = z.looseObject({
  schedules: z.array(scheduleSchema.loose()),
});
const scheduleResponseSchema = z.looseObject({
  schedule: scheduleSchema.loose(),
});
const runsResponseSchema = z.looseObject({
  runs: z.array(scheduleRunSchema.loose()),
});
const heartbeatRunsResponseSchema = z.looseObject({
  runs: z.array(
    z.looseObject({
      id: z.string(),
      status: z.string(),
      conversationId: z.string().nullable(),
      conversationExists: z.boolean(),
      conversationArchivedAt: z.number().nullable(),
      estimatedCostUsd: z.number(),
    }),
  ),
});
const usageResponseSchema = z.looseObject({
  summaries: z.array(scheduleUsageSummarySchema.loose()),
});
const reassignedResponseSchema = z.looseObject({ reassigned: z.number() });

function findRoute(endpoint: string, method: string): RouteDefinition {
  const route = SCHEDULE_ROUTES.find(
    (r) => r.endpoint === endpoint && r.method === method,
  );
  if (!route) {
    throw new Error(`Route ${method} ${endpoint} not found`);
  }
  return route;
}

function findHeartbeatRoute(endpoint: string, method: string): RouteDefinition {
  const route = HEARTBEAT_ROUTES.find(
    (r) => r.endpoint === endpoint && r.method === method,
  );
  if (!route) {
    throw new Error(`Route ${method} ${endpoint} not found`);
  }
  return route;
}

function recordUsageCostAt(
  conversationId: string,
  requestId: string,
  createdAt: number,
  estimatedCostUsd: number,
) {
  const event = recordUsageEvent(
    {
      conversationId,
      runId: null,
      requestId,
      actor: "main_agent",
      callSite: "mainAgent",
      inferenceProfile: "balanced",
      provider: "anthropic",
      model: "claude-sonnet-4-20250514",
      inputTokens: 100,
      outputTokens: 50,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      rawUsage: null,
    },
    { estimatedCostUsd, pricingStatus: "priced" },
  );
  rawRun(
    "test:setUsageCreatedAt",
    "UPDATE llm_usage_events SET created_at = ? WHERE id = ?",
    createdAt,
    event.id,
  );
}

function setScheduleRunWindow({
  runId,
  startedAt,
  finishedAt,
  status = "ok",
}: {
  runId: string;
  startedAt: number;
  finishedAt: number | null;
  status?: "ok" | "error" | "running";
}) {
  rawRun(
    "test:setCronRunWindow",
    "UPDATE cron_runs SET status = ?, started_at = ?, finished_at = ?, duration_ms = ?, created_at = ? WHERE id = ?",
    status,
    startedAt,
    finishedAt,
    finishedAt == null ? null : finishedAt - startedAt,
    startedAt,
    runId,
  );
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 500;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for schedule route event");
}

describe("schedule run-now trust propagation", () => {
  beforeEach(() => {
    clearTables();
    resetConversationMock();
  });

  test("manual run-now executes plain schedules with guardian trust", async () => {
    const schedule = await createSchedule({
      name: "Direct schedule",
      cronExpression: "* * * * *",
      message: "scan my inbox",
      syntax: "cron",
    });

    const route = findRoute("schedules/:id/run", "POST");
    const result = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: schedule.id },
      }),
    );

    expect(result.schedules).toBeDefined();
    expect(getOrCreateCalls).toHaveLength(1);
    expect(getOrCreateCalls[0].options?.trustContext).toEqual({
      sourceChannel: "cadet",
      trustClass: "guardian",
    });
    expect(processCalls).toHaveLength(1);
    expect(processCalls[0].content).toBe("scan my inbox");
    expect(processCalls[0].isInteractive).toBe(false);
    expect(fakeConversation.taskRunId).toBeUndefined();
  });
});

// ── GET /schedules — default defer exclusion ──────────────────────────────

describe("GET /schedules — default defer exclusion", () => {
  beforeEach(() => {
    clearTables();
  });

  test("excludes deferred wakes by default", async () => {
    await createSchedule({
      name: "Agent schedule",
      cronExpression: "* * * * *",
      message: "hello",
      syntax: "cron",
    });
    const deferred = await createSchedule({
      name: "Deferred wake",
      cronExpression: "0 9 * * *",
      message: "wake up",
      syntax: "cron",
      createdBy: "defer",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));
    expect(result.schedules).toHaveLength(1);
    expect(result.schedules.every((s) => s.id !== deferred.id)).toBe(true);
  });

  test("returns all schedules when include_all=true", async () => {
    await createSchedule({
      name: "Agent schedule",
      cronExpression: "* * * * *",
      message: "hello",
      syntax: "cron",
    });
    await createSchedule({
      name: "Deferred wake",
      cronExpression: "0 9 * * *",
      message: "wake up",
      syntax: "cron",
      createdBy: "defer",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(
      await route.handler({
        queryParams: { include_all: "true" },
      }),
    );
    expect(result.schedules).toHaveLength(2);
  });

  test("includes source conversation availability metadata", async () => {
    const activeSource = createConversation("Active schedule source");
    const archivedSource = createConversation("Archived schedule source");
    expect(archiveConversation(archivedSource.id)).toBe(true);

    await createSchedule({
      name: "Active source schedule",
      cronExpression: "* * * * *",
      message: "active source",
      syntax: "cron",
      createdFromConversationId: activeSource.id,
    });
    await createSchedule({
      name: "Archived source schedule",
      cronExpression: "0 9 * * *",
      message: "archived source",
      syntax: "cron",
      createdFromConversationId: archivedSource.id,
    });
    await createSchedule({
      name: "Missing source schedule",
      cronExpression: "0 10 * * *",
      message: "missing source",
      syntax: "cron",
      createdFromConversationId: "conv-missing",
    });
    await createSchedule({
      name: "No source schedule",
      cronExpression: "0 11 * * *",
      message: "no source",
      syntax: "cron",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));

    const byName = new Map(result.schedules.map((s) => [s.name, s]));
    const active = byName.get("Active source schedule")!;
    expect(active.createdFromConversationId).toBe(activeSource.id);
    expect(active.createdFromConversationExists).toBe(true);
    expect(active.createdFromConversationArchivedAt).toBeNull();

    const archived = byName.get("Archived source schedule")!;
    expect(archived.createdFromConversationExists).toBe(true);
    expect(archived.createdFromConversationArchivedAt).toBeGreaterThan(0);

    const missing = byName.get("Missing source schedule")!;
    expect(missing.createdFromConversationId).toBe("conv-missing");
    expect(missing.createdFromConversationExists).toBe(false);
    expect(missing.createdFromConversationArchivedAt).toBeNull();

    const noSource = byName.get("No source schedule")!;
    expect(noSource.createdFromConversationId).toBeNull();
    expect(noSource.createdFromConversationExists).toBe(false);
    expect(noSource.createdFromConversationArchivedAt).toBeNull();
  });

  test("returns authored descriptions separately from cadence descriptions", async () => {
    await createSchedule({
      name: "Described schedule",
      description: "Review the morning queue",
      cronExpression: "0 9 * * *",
      message: "review queue",
      syntax: "cron",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));

    expect(result.schedules).toHaveLength(1);
    expect(result.schedules[0]).toMatchObject({
      name: "Described schedule",
      description: "Review the morning queue",
      cadenceDescription: "Every day at 9:00 AM",
    });
  });

  test("returns One-time as the cadence description for one-shot schedules", async () => {
    await createSchedule({
      name: "One-shot schedule",
      description: "Send a one-time reminder",
      cronExpression: null,
      nextRunAt: Date.now() + 60_000,
      message: "remember this",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));

    expect(result.schedules[0]).toMatchObject({
      name: "One-shot schedule",
      description: "Send a one-time reminder",
      cadenceDescription: "One-time",
    });
  });

  test("humanizes rrule cadences and flags single-fire rrules as one-shot", async () => {
    await createSchedule({
      name: "RRule single fire",
      cronExpression: "DTSTART:20990612T080000\nRRULE:FREQ=DAILY;COUNT=1",
      syntax: "rrule",
      message: "brush teeth",
    });
    await createSchedule({
      name: "RRule weekly",
      cronExpression: "DTSTART:20990612T080000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE",
      syntax: "rrule",
      message: "standup",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));
    const byName = new Map(result.schedules.map((s) => [s.name, s]));

    expect(byName.get("RRule single fire")).toMatchObject({
      cadenceDescription: "One-time",
      isOneShot: true,
    });
    expect(byName.get("RRule weekly")).toMatchObject({
      cadenceDescription: "Every week on Monday, Wednesday",
      isOneShot: false,
    });
  });

  test("mutation responses also exclude deferred wakes", async () => {
    await createSchedule({
      name: "Agent schedule",
      cronExpression: "* * * * *",
      message: "hello",
      syntax: "cron",
    });
    await createSchedule({
      name: "Deferred wake",
      cronExpression: "0 9 * * *",
      message: "wake up",
      syntax: "cron",
      createdBy: "defer",
    });

    const route = findRoute("schedules/:id/toggle", "POST");
    const agent = listSchedules().find((j) => j.createdBy === "agent")!;
    const result = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: agent.id },
        body: { enabled: false },
      }),
    );
    expect(result.schedules).toHaveLength(1);
    expect(result.schedules[0].id).toBe(agent.id);
  });

  test("mutation routes emit schedule sync invalidation", async () => {
    const received: AssistantEventEnvelope[] = [];
    const subscription = assistantEventHub.subscribe({
      type: "process",
      callback: (event) => {
        received.push(event);
      },
    });

    try {
      const agent = await createSchedule({
        name: "Agent schedule",
        cronExpression: "* * * * *",
        message: "hello",
        syntax: "cron",
      });
      await waitFor(() => received.length >= 1);
      received.length = 0;

      const route = findRoute("schedules/:id/toggle", "POST");
      await route.handler({
        pathParams: { id: agent.id },
        body: { enabled: false },
      });

      await waitFor(() => received.length >= 1);
      expect(received[0].message).toEqual({
        type: "sync_changed",
        tags: [SYNC_TAGS.assistantSchedules],
      });
    } finally {
      subscription.dispose();
    }
  });
});

// ── GET /schedules/:id ────────────────────────────────────────────────────

describe("GET /schedules/:id", () => {
  beforeEach(() => {
    clearTables();
  });

  test("returns the full schedule by ID", async () => {
    const source = createConversation("Schedule source");
    const schedule = await createSchedule({
      name: "Single schedule",
      description: "Fetch me by ID",
      cronExpression: "0 9 * * *",
      message: "review queue",
      syntax: "cron",
      createdFromConversationId: source.id,
    });

    const route = findRoute("schedules/:id", "GET");
    const result = scheduleResponseSchema.parse(
      await route.handler({
        pathParams: { id: schedule.id },
      }),
    );

    expect(result.schedule).toMatchObject({
      id: schedule.id,
      name: "Single schedule",
      description: "Fetch me by ID",
      cadenceDescription: "Every day at 9:00 AM",
      message: "review queue",
      mode: "execute",
      enabled: true,
      quiet: false,
      isOneShot: false,
      createdFromConversationId: source.id,
      createdFromConversationExists: true,
      createdFromConversationArchivedAt: null,
    });
  });

  test("serializes quiet from the stored schedule row", async () => {
    const schedule = await createSchedule({
      name: "Quiet schedule",
      cronExpression: "0 9 * * *",
      message: "review queue",
      syntax: "cron",
      quiet: true,
    });

    const route = findRoute("schedules/:id", "GET");
    const result = scheduleResponseSchema.parse(
      await route.handler({
        pathParams: { id: schedule.id },
      }),
    );

    expect(result.schedule.quiet).toBe(true);
  });

  test("returns deferred schedules that the list hides by default", async () => {
    const deferred = await createSchedule({
      name: "Deferred wake",
      cronExpression: "0 9 * * *",
      message: "wake up",
      syntax: "cron",
      createdBy: "defer",
    });

    const route = findRoute("schedules/:id", "GET");
    const result = scheduleResponseSchema.parse(
      await route.handler({
        pathParams: { id: deferred.id },
      }),
    );
    expect(result.schedule.id).toBe(deferred.id);
  });

  test("throws NotFoundError for a missing schedule", () => {
    const route = findRoute("schedules/:id", "GET");
    expect(() =>
      route.handler({ pathParams: { id: "missing-schedule" } }),
    ).toThrow(NotFoundError);
    expect(() =>
      route.handler({ pathParams: { id: "missing-schedule" } }),
    ).toThrow("Schedule not found");
  });
});

// ── schedules/:id/runs limit handling ─────────────────────────────────────

describe("schedule runs list — limit handling", () => {
  beforeEach(() => {
    clearTables();
  });

  test("returns with default limit when no param is provided", async () => {
    const job = await createSchedule({
      name: "runs default",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    for (let i = 0; i < 3; i += 1) {
      await createScheduleRun(job.id, `conv-${i}`);
    }
    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({ pathParams: { id: job.id } }),
    );
    expect(Array.isArray(result.runs)).toBe(true);
    expect(result.runs).toHaveLength(3);
  });

  test("non-numeric limit falls back to default", async () => {
    const job = await createSchedule({
      name: "runs nan",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    await createScheduleRun(job.id, "conv");
    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: job.id },
        queryParams: { limit: "abc" },
      }),
    );
    expect(Array.isArray(result.runs)).toBe(true);
  });

  test("negative limit is clamped to 1", async () => {
    const job = await createSchedule({
      name: "runs negative",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    for (let i = 0; i < 5; i += 1) {
      await createScheduleRun(job.id, `conv-${i}`);
    }
    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: job.id },
        queryParams: { limit: "-5" },
      }),
    );
    expect(result.runs).toHaveLength(1);
  });

  test("zero limit is clamped to 1", async () => {
    const job = await createSchedule({
      name: "runs zero",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    for (let i = 0; i < 3; i += 1) {
      await createScheduleRun(job.id, `conv-${i}`);
    }
    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: job.id },
        queryParams: { limit: "0" },
      }),
    );
    expect(result.runs).toHaveLength(1);
  });

  test("limit above 100 is capped at 100", async () => {
    const job = await createSchedule({
      name: "runs huge",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    for (let i = 0; i < 5; i += 1) {
      await createScheduleRun(job.id, `conv-${i}`);
    }
    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: job.id },
        queryParams: { limit: "9999" },
      }),
    );
    expect(result.runs).toHaveLength(5);
  });

  test("fractional limit is floored", async () => {
    const job = await createSchedule({
      name: "runs frac",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    for (let i = 0; i < 5; i += 1) {
      await createScheduleRun(job.id, `conv-${i}`);
    }
    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: job.id },
        queryParams: { limit: "2.7" },
      }),
    );
    expect(result.runs).toHaveLength(2);
  });
});

// ── run metadata ──────────────────────────────────────────────────────────

describe("schedule and heartbeat run metadata", () => {
  beforeEach(() => {
    clearTables();
  });

  test("schedule runs expose conversation availability and cost by run window", async () => {
    const job = await createSchedule({
      name: "windowed run",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
      reuseConversation: true,
    });
    const conversation = createConversation({
      title: "Reused schedule conversation",
      source: "schedule",
      scheduleJobId: job.id,
    });
    const runId = await createScheduleRun(job.id, conversation.id);
    await completeScheduleRun(runId, { status: "ok" });
    rawRun(
      "test:setCronRunTimes",
      "UPDATE cron_runs SET started_at = ?, finished_at = ?, duration_ms = ?, created_at = ? WHERE id = ?",
      1000,
      2000,
      1000,
      1000,
      runId,
    );

    recordUsageCostAt(conversation.id, "req-before-run", 500, 0.5);
    recordUsageCostAt(conversation.id, "req-at-start", 1000, 0.01);
    recordUsageCostAt(conversation.id, "req-inside-run", 1500, 0.02);
    recordUsageCostAt(conversation.id, "req-at-finish", 2000, 0.03);
    recordUsageCostAt(conversation.id, "req-after-run", 2500, 0.75);

    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({ pathParams: { id: job.id } }),
    );

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].conversationId).toBe(conversation.id);
    expect(result.runs[0].conversationExists).toBe(true);
    expect(result.runs[0].conversationArchivedAt).toBeNull();
    expect(result.runs[0].estimatedCostUsd).toBeCloseTo(0.06);
  });

  test("schedule runs keep archived conversations distinguishable from missing ones", async () => {
    const job = await createSchedule({
      name: "archived conversation",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    const conversation = createConversation({
      title: "Archived schedule conversation",
      source: "schedule",
      scheduleJobId: job.id,
    });
    const archivedAt = 3000;
    rawRun(
      "test:archiveConversation",
      "UPDATE conversations SET archived_at = ? WHERE id = ?",
      archivedAt,
      conversation.id,
    );
    const runId = await createScheduleRun(job.id, conversation.id);
    await completeScheduleRun(runId, { status: "ok" });

    const route = findRoute("schedules/:id/runs", "GET");
    const result = runsResponseSchema.parse(
      await route.handler({ pathParams: { id: job.id } }),
    );

    expect(result.runs[0].conversationExists).toBe(true);
    expect(result.runs[0].conversationArchivedAt).toBe(archivedAt);
  });

  test("schedule runs keep missing and synthetic conversation ids non-clickable", async () => {
    const missingJob = await createSchedule({
      name: "missing conversation",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    const missingRunId = await createScheduleRun(missingJob.id, "conv-missing");
    await completeScheduleRun(missingRunId, { status: "ok" });

    const scriptJob = await createSchedule({
      name: "script schedule",
      cronExpression: "* * * * *",
      message: "",
      script: "echo hi",
      mode: "script",
      syntax: "cron",
    });
    const syntheticId = `script:${scriptJob.id}`;
    const scriptRunId = await createScheduleRun(scriptJob.id, syntheticId);
    await completeScheduleRun(scriptRunId, { status: "ok" });

    const route = findRoute("schedules/:id/runs", "GET");
    const missingResult = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: missingJob.id },
      }),
    );
    const scriptResult = runsResponseSchema.parse(
      await route.handler({
        pathParams: { id: scriptJob.id },
      }),
    );

    expect(missingResult.runs[0].conversationId).toBe("conv-missing");
    expect(missingResult.runs[0].conversationExists).toBe(false);
    expect(missingResult.runs[0].conversationArchivedAt).toBeNull();
    expect(scriptResult.runs[0].conversationId).toBe(syntheticId);
    expect(scriptResult.runs[0].conversationExists).toBe(false);
    expect(scriptResult.runs[0].conversationArchivedAt).toBeNull();
  });

  test("heartbeat runs expose conversation availability and cost from startedAt", () => {
    const conversation = createConversation({
      title: "Heartbeat conversation",
      source: "heartbeat",
    });
    const runId = insertPendingHeartbeatRun(900);
    startHeartbeatRun(runId);
    rawRun(
      "test:setHeartbeatRunOk",
      "UPDATE heartbeat_runs SET status = 'ok', scheduled_for = ?, started_at = ?, finished_at = ?, duration_ms = ?, conversation_id = ?, created_at = ? WHERE id = ?",
      900,
      1000,
      2000,
      1000,
      conversation.id,
      900,
      runId,
    );

    recordUsageCostAt(conversation.id, "hb-before", 900, 0.4);
    recordUsageCostAt(conversation.id, "hb-at-start", 1000, 0.01);
    recordUsageCostAt(conversation.id, "hb-inside", 1500, 0.02);
    recordUsageCostAt(conversation.id, "hb-at-finish", 2000, 0.03);
    recordUsageCostAt(conversation.id, "hb-after", 2100, 0.5);

    const route = findHeartbeatRoute("heartbeat/runs", "GET");
    const result = heartbeatRunsResponseSchema.parse(route.handler({}));

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].conversationId).toBe(conversation.id);
    expect(result.runs[0].conversationExists).toBe(true);
    expect(result.runs[0].conversationArchivedAt).toBeNull();
    expect(result.runs[0].estimatedCostUsd).toBeCloseTo(0.06);
  });

  test("heartbeat run cost falls back to scheduledFor when startedAt is missing", () => {
    const conversation = createConversation({
      title: "Heartbeat fallback conversation",
      source: "heartbeat",
    });
    const runId = insertPendingHeartbeatRun(1000);
    rawRun(
      "test:setHeartbeatRunRunning",
      "UPDATE heartbeat_runs SET status = 'running', finished_at = NULL, conversation_id = ?, created_at = ? WHERE id = ?",
      conversation.id,
      1000,
      runId,
    );

    recordUsageCostAt(conversation.id, "hb-fallback-before", 999, 0.4);
    recordUsageCostAt(conversation.id, "hb-fallback-inside", 1500, 0.02);

    const route = findHeartbeatRoute("heartbeat/runs", "GET");
    const result = heartbeatRunsResponseSchema.parse(route.handler({}));

    expect(result.runs[0].estimatedCostUsd).toBeCloseTo(0.02);
  });

  test("heartbeat runs omit bookkeeping rows so timer resets don't render as runs", () => {
    const now = Date.now();

    // Timer resets (e.g. guardian messages) supersede the pending row and
    // schedule a new one an interval into the future.
    for (let i = 0; i < 3; i++) {
      supersedePendingRun(insertPendingHeartbeatRun(now + 60 * 60 * 1000 + i));
    }
    // The next scheduled run, not yet fired.
    insertPendingHeartbeatRun(now + 60 * 60 * 1000 + 10);

    // The one run that actually executed.
    const okId = insertPendingHeartbeatRun(now - 1000);
    startHeartbeatRun(okId);
    rawRun(
      "test:setHeartbeatRunOk",
      "UPDATE heartbeat_runs SET status = 'ok', finished_at = ?, duration_ms = ? WHERE id = ?",
      now,
      1000,
      okId,
    );

    const route = findHeartbeatRoute("heartbeat/runs", "GET");
    const result = heartbeatRunsResponseSchema.parse(route.handler({}));

    expect(result.runs).toHaveLength(1);
    expect(result.runs[0].id).toBe(okId);
    expect(result.runs[0].status).toBe("ok");
  });
});

// ── schedules/usage-summary ───────────────────────────────────────────────

describe("GET /schedules/usage-summary", () => {
  beforeEach(() => {
    clearTables();
  });

  function getUsageSummary(queryParams: Record<string, string>) {
    const route = findRoute("schedules/usage-summary", "GET");
    return usageResponseSchema.parse(route.handler({ queryParams }));
  }

  test("returns zero rows when no schedules exist", () => {
    const result = getUsageSummary({ from: "0", to: "5000" });

    expect(result.summaries).toEqual([]);
  });

  test("includes active and inactive schedules with zero activity", async () => {
    const active = await createSchedule({
      name: "Active summary schedule",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    const inactive = await createSchedule({
      name: "Inactive summary schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
      enabled: false,
    });

    const result = getUsageSummary({ from: "0", to: "5000" });
    const byScheduleId = new Map(
      result.summaries.map((summary) => [summary.scheduleId, summary]),
    );

    expect(byScheduleId.get(active.id)).toEqual({
      scheduleId: active.id,
      runCount: 0,
      totalEstimatedCostUsd: 0,
      eventCount: 0,
    });
    expect(byScheduleId.get(inactive.id)).toEqual({
      scheduleId: inactive.id,
      runCount: 0,
      totalEstimatedCostUsd: 0,
      eventCount: 0,
    });
  });

  test("counts runs by started_at in the inclusive range regardless of status", async () => {
    const schedule = await createSchedule({
      name: "Run count schedule",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });
    const beforeRun = await createScheduleRun(schedule.id, "conv-runs");
    const startRun = await createScheduleRun(schedule.id, "conv-runs");
    const errorRun = await createScheduleRun(schedule.id, "conv-runs");
    const runningRun = await createScheduleRun(schedule.id, "conv-runs");
    const afterRun = await createScheduleRun(schedule.id, "conv-runs");

    setScheduleRunWindow({
      runId: beforeRun,
      startedAt: 999,
      finishedAt: 1100,
    });
    setScheduleRunWindow({
      runId: startRun,
      startedAt: 1000,
      finishedAt: 1200,
    });
    setScheduleRunWindow({
      runId: errorRun,
      startedAt: 1500,
      finishedAt: 1700,
      status: "error",
    });
    setScheduleRunWindow({
      runId: runningRun,
      startedAt: 2000,
      finishedAt: null,
      status: "running",
    });
    setScheduleRunWindow({
      runId: afterRun,
      startedAt: 2001,
      finishedAt: 2100,
    });

    const result = getUsageSummary({ from: "1000", to: "2000" });

    expect(result.summaries).toHaveLength(1);
    expect(result.summaries[0].runCount).toBe(3);
  });

  test("sums usage by schedule run windows and excludes reused-conversation usage outside those windows", async () => {
    const schedule = await createSchedule({
      name: "Usage attribution schedule",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
      reuseConversation: true,
    });
    const conversation = createConversation({
      title: "Reused schedule conversation",
      source: "schedule",
      scheduleJobId: schedule.id,
    });
    const includedRun = await createScheduleRun(schedule.id, conversation.id);
    const outsideRangeRun = await createScheduleRun(
      schedule.id,
      conversation.id,
    );

    setScheduleRunWindow({
      runId: includedRun,
      startedAt: 1000,
      finishedAt: 2000,
    });
    setScheduleRunWindow({
      runId: outsideRangeRun,
      startedAt: 3000,
      finishedAt: 3500,
    });

    recordUsageCostAt(conversation.id, "summary-before-run", 900, 0.4);
    recordUsageCostAt(conversation.id, "summary-at-start", 1000, 0.01);
    recordUsageCostAt(conversation.id, "summary-inside-run", 1500, 0.02);
    recordUsageCostAt(conversation.id, "summary-at-finish", 2000, 0.03);
    recordUsageCostAt(conversation.id, "summary-between-runs", 2500, 0.5);
    recordUsageCostAt(conversation.id, "summary-outside-range-run", 3200, 0.8);

    const result = getUsageSummary({ from: "1000", to: "2000" });

    expect(result.summaries).toHaveLength(1);
    expect(result.summaries[0]).toMatchObject({
      scheduleId: schedule.id,
      runCount: 1,
      eventCount: 3,
    });
    expect(result.summaries[0].totalEstimatedCostUsd).toBeCloseTo(0.06);
  });

  test("validates required numeric range parameters", () => {
    expect(() => getUsageSummary({ to: "2000" })).toThrow(BadRequestError);
    expect(() => getUsageSummary({ from: "1000" })).toThrow(BadRequestError);
    expect(() => getUsageSummary({ from: "abc", to: "2000" })).toThrow(
      BadRequestError,
    );
    expect(() => getUsageSummary({ from: "3000", to: "2000" })).toThrow(
      BadRequestError,
    );
  });
});

// ── POST /schedules — create ─────────────────────────────────────────────

describe("POST /schedules — create", () => {
  beforeEach(() => {
    clearTables();
  });

  async function postCreate(body: Record<string, unknown>) {
    const route = findRoute("schedules", "POST");
    return scheduleResponseSchema.parse(await route.handler({ body }));
  }

  test("creates a recurring execute schedule with defaults", async () => {
    const result = await postCreate({
      name: "Morning ping",
      description: "Start the morning workflow",
      expression: "0 9 * * *",
      message: "good morning",
    });
    expect(result.schedule.id).toBeDefined();
    const job = listSchedules()[0];
    expect(job.name).toBe("Morning ping");
    expect(job.mode).toBe("execute");
    expect(job.expression).toBe("0 9 * * *");
    expect(job.syntax).toBe("cron");
    expect(job.description).toBe("Start the morning workflow");
    expect(job.enabled).toBe(true);
    expect(job.timezone).toBeNull();
  });

  test("trims whitespace and accepts an explicit timezone", async () => {
    await postCreate({
      name: "  Trimmed  ",
      description: "  Trimmed description  ",
      expression: "  0 9 * * *  ",
      message: "hi",
      timezone: " America/New_York ",
    });
    const job = listSchedules()[0];
    expect(job.name).toBe("Trimmed");
    expect(job.description).toBe("Trimmed description");
    expect(job.expression).toBe("0 9 * * *");
    expect(job.timezone).toBe("America/New_York");
  });

  test("accepts an rrule expression and detects syntax", async () => {
    const expression = "DTSTART:20260101T000000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO";
    await postCreate({
      name: "Weekly",
      description: "Weekly wake",
      expression,
      message: "monday wake",
    });
    const job = listSchedules()[0];
    expect(job.syntax).toBe("rrule");
    expect(job.expression).toBe(expression);
  });

  test("rejects missing required fields", async () => {
    await expect(
      postCreate({ expression: "* * * * *", message: "hi" }),
    ).rejects.toThrow("name is required");
    await expect(postCreate({ name: "x", message: "hi" })).rejects.toThrow(
      "expression is required",
    );
    await expect(
      postCreate({ name: "x", expression: "* * * * *" }),
    ).rejects.toThrow("message is required");
    await expect(
      postCreate({
        name: "x",
        description: "   ",
        expression: "* * * * *",
        message: "hi",
      }),
    ).rejects.toThrow("description is required");
  });

  test("defaults omitted create descriptions for backward compatibility", async () => {
    await postCreate({
      name: "Description fallback",
      expression: "0 9 * * *",
      message: "hi",
    });

    const job = listSchedules()[0];
    expect(job.description).toBe("Description fallback");
  });

  test("rejects modes other than execute/workflow/script", async () => {
    await expect(
      postCreate({
        name: "x",
        description: "Run the thing",
        expression: "* * * * *",
        message: "hi",
        mode: "notify",
      }),
    ).rejects.toThrow(
      "Only 'execute', 'script', and 'workflow' modes are supported",
    );
  });

  test("rejects an unparseable expression", async () => {
    await expect(
      postCreate({
        name: "x",
        description: "Run the thing",
        expression: "not-a-cron",
        message: "hi",
      }),
    ).rejects.toThrow("could not be parsed");
  });

  test("surfaces invalid-cron errors from the store as 400s", async () => {
    await expect(
      postCreate({
        name: "x",
        description: "Run the thing",
        expression: "99 99 99 99 99",
        message: "hi",
      }),
    ).rejects.toThrow();
  });

  test("persists and round-trips workflowName/workflowArgs in the list response", async () => {
    // Store-level round trip: exercise persistence directly via the store,
    // which is what the scheduler reads.
    await createSchedule({
      name: "Workflow schedule",
      cronExpression: "0 9 * * *",
      message: "trigger",
      syntax: "cron",
      mode: "workflow",
      workflowName: "triage-inbox",
      workflowArgs: { folder: "primary", limit: 10 },
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));
    const job = result.schedules.find((s) => s.name === "Workflow schedule");
    expect(job).toBeDefined();
    expect(job!.mode).toBe("workflow");
    expect(job!.workflowName).toBe("triage-inbox");

    // workflowArgs is not in the list projection; assert it round-trips at the
    // store layer (this is what the scheduler reads).
    const stored = listSchedules().find((s) => s.name === "Workflow schedule")!;
    expect(stored.workflowArgs).toEqual({ folder: "primary", limit: 10 });
  });

  test("respects enabled=false", async () => {
    await postCreate({
      name: "Off",
      description: "Disabled schedule",
      expression: "0 9 * * *",
      message: "hi",
      enabled: false,
    });
    const job = listSchedules()[0];
    expect(job.enabled).toBe(false);
  });

  test("persists a valid inferenceProfile and serializes it", async () => {
    const result = await postCreate({
      name: "Cheap digest",
      description: "High-frequency digest on a cheap model",
      expression: "0 * * * *",
      message: "write the digest",
      inferenceProfile: "cost-optimized",
    });
    expect(result.schedule.inferenceProfile).toBe("cost-optimized");
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");
  });

  test("persists a spending limit set at creation and serializes it", async () => {
    const result = await postCreate({
      name: "Limited digest",
      description: "Digest with a per-run spending limit",
      expression: "0 * * * *",
      message: "write the digest",
      maxRunCostUsd: 1.5,
    });
    expect(result.schedule).toMatchObject({ maxRunCostUsd: 1.5 });
    expect(listSchedules()[0].maxRunCostUsd).toBe(1.5);
  });

  test("creates without a spending limit by default", async () => {
    await postCreate({
      name: "Unlimited digest",
      description: "Digest without a limit",
      expression: "0 * * * *",
      message: "write the digest",
    });
    expect(listSchedules()[0].maxRunCostUsd).toBeNull();
  });

  test("rejects an invalid spending limit and creates nothing", async () => {
    for (const invalid of [0.001, -1, "5"]) {
      await expect(
        postCreate({
          name: "Bad limit",
          description: "Digest with an invalid limit",
          expression: "0 * * * *",
          message: "write the digest",
          maxRunCostUsd: invalid,
        }),
      ).rejects.toThrow("maxRunCostUsd must be null or a number of at least");
    }
    expect(listSchedules()).toHaveLength(0);
  });

  // The endpoint validates inferenceProfile once, before branching on mode, so
  // every mode it accepts has to honour the value it just validated.
  test("persists a valid inferenceProfile on a workflow-mode create", async () => {
    const result = await postCreate({
      name: "Cheap triage",
      description: "Workflow run on a cheap model",
      expression: "0 * * * *",
      message: "trigger",
      mode: "workflow",
      workflowName: "triage-inbox",
      inferenceProfile: "cost-optimized",
    });
    expect(result.schedule.inferenceProfile).toBe("cost-optimized");
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");
  });

  test("persists a valid inferenceProfile on a script-mode create", async () => {
    const result = await postCreate({
      name: "Cheap script",
      description: "Script run on a cheap model",
      expression: "0 * * * *",
      message: "trigger",
      mode: "script",
      script: "console.log('hi')",
      inferenceProfile: "cost-optimized",
    });
    expect(result.schedule.inferenceProfile).toBe("cost-optimized");
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");
  });

  test("pins inferenceProfile to the resolved default when omitted", async () => {
    const expected = resolveDefaultScheduleInferenceProfile();
    // A schedule that followed the global default would change model whenever
    // the user changed that default, so creation snapshots it instead.
    expect(expected).not.toBeNull();

    const result = await postCreate({
      name: "Default profile",
      description: "Runs on the resolved default profile",
      expression: "0 9 * * *",
      message: "hi",
    });
    expect(result.schedule.inferenceProfile).toBe(expected!);
    expect(listSchedules()[0].inferenceProfile).toBe(expected!);
  });

  test("rejects an unknown inferenceProfile", async () => {
    await expect(
      postCreate({
        name: "Bad profile",
        description: "Unknown profile",
        expression: "0 9 * * *",
        message: "hi",
        inferenceProfile: "does-not-exist",
      }),
    ).rejects.toThrow('Inference profile "does-not-exist" is not defined');
  });

  test("rejects a non-string inferenceProfile", async () => {
    await expect(
      postCreate({
        name: "Bad profile type",
        description: "Wrong type",
        expression: "0 9 * * *",
        message: "hi",
        inferenceProfile: 42,
      }),
    ).rejects.toThrow("inferenceProfile must be a string or null");
  });
});

// ── PATCH /schedules/:id — description ───────────────────────────────────

describe("PATCH /schedules/:id — description", () => {
  beforeEach(() => {
    clearTables();
  });

  test("updates authored descriptions", async () => {
    const schedule = await createSchedule({
      name: "Description update",
      description: "Original description",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules/:id", "PATCH");
    const result = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: schedule.id },
        body: { description: "Updated description" },
      }),
    );

    expect(result.schedules[0]).toMatchObject({
      id: schedule.id,
      description: "Updated description",
    });
    expect(listSchedules()[0].description).toBe("Updated description");
  });

  test("sets, validates, and re-snapshots inferenceProfile", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    expect(resolvedDefault).not.toBe("cost-optimized");

    const schedule = await createSchedule({
      name: "Profile pin",
      description: "Pinned profile schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });
    const route = findRoute("schedules/:id", "PATCH");

    await route.handler({
      pathParams: { id: schedule.id },
      body: { inferenceProfile: "cost-optimized" },
    });
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");

    await expect(
      route.handler({
        pathParams: { id: schedule.id },
        body: { inferenceProfile: "does-not-exist" },
      }),
    ).rejects.toThrow('Inference profile "does-not-exist" is not defined');
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");

    // Null is a reset to the current default, not an unpin.
    await route.handler({
      pathParams: { id: schedule.id },
      body: { inferenceProfile: null },
    });
    expect(listSchedules()[0].inferenceProfile).toBe(resolvedDefault);
  });

  test("sets, validates, returns, and clears maxRunCostUsd", async () => {
    const schedule = await createSchedule({
      name: "Spend limit",
      description: "Limited schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });
    const route = findRoute("schedules/:id", "PATCH");
    const pathParams = { id: schedule.id };

    const result = schedulesResponseSchema.parse(
      await route.handler({ pathParams, body: { maxRunCostUsd: 2.5 } }),
    );
    expect(result.schedules[0]).toMatchObject({
      id: schedule.id,
      maxRunCostUsd: 2.5,
    });
    expect(listSchedules()[0].maxRunCostUsd).toBe(2.5);

    for (const invalid of [0, 0.001, -1, "5"]) {
      await expect(
        route.handler({ pathParams, body: { maxRunCostUsd: invalid } }),
      ).rejects.toThrow("maxRunCostUsd must be null or a number of at least");
    }
    expect(listSchedules()[0].maxRunCostUsd).toBe(2.5);

    await route.handler({ pathParams, body: { maxRunCostUsd: null } });
    expect(listSchedules()[0].maxRunCostUsd).toBeNull();
  });

  test("re-derives syntax when the expression switches cron to rrule", async () => {
    const schedule = await createSchedule({
      name: "Syntax switch",
      description: "Cron schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules/:id", "PATCH");
    const rrule = "DTSTART:20260101T000000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO";
    await route.handler({
      pathParams: { id: schedule.id },
      body: { expression: rrule },
    });

    const updated = listSchedules()[0];
    expect(updated.syntax).toBe("rrule");
    expect(updated.cronExpression).toBe(rrule);
  });

  test("rejects an expression that parses as neither cron nor rrule", async () => {
    const schedule = await createSchedule({
      name: "Bad expression",
      description: "Cron schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules/:id", "PATCH");
    await expect(
      route.handler({
        pathParams: { id: schedule.id },
        body: { expression: "not a schedule" },
      }),
    ).rejects.toThrow(BadRequestError);
  });
});

// ── Plugin-sourced schedules ──────────────────────────────────────────────

describe("plugin-sourced schedules over routes", () => {
  const SOURCE_KEY = "plugin:example-plugin/daily-digest";

  // The store's enable path probes the declaration's on-disk presence and its
  // plugin's manifest before re-arming, so the suite keeps a declaration
  // directory and a valid package.json in place.
  beforeEach(() => {
    clearTables();
    const pluginDir = join(getWorkspacePluginsDir(), "example-plugin");
    rmSync(pluginDir, { recursive: true, force: true });
    const declarationDir = join(pluginDir, "schedules", "daily-digest");
    mkdirSync(declarationDir, { recursive: true });
    writeFileSync(
      join(declarationDir, "config.json"),
      JSON.stringify({ expression: "0 9 * * *" }),
    );
    writeFileSync(join(declarationDir, "index.md"), "produce the digest\n");
    writeFileSync(
      join(pluginDir, "package.json"),
      JSON.stringify({ name: "example-plugin", version: "1.0.0" }),
    );
  });

  function seedSourcedSchedule(
    overrides: Partial<DeclaredScheduleDefinition> = {},
  ) {
    return upsertDeclaredSchedule(SOURCE_KEY, {
      name: "Daily digest",
      description: "Summarize the day",
      syntax: "cron",
      expression: "0 9 * * *",
      message: "produce the digest",
      mode: "execute",
      enabled: true,
      definitionHash: "hash-1",
      ...overrides,
    });
  }

  test("list serializes sourceKey and userEnabled for sourced and imperative rows", async () => {
    const sourced = await seedSourcedSchedule();
    const imperative = await createSchedule({
      name: "Imperative schedule",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));
    const byId = new Map(result.schedules.map((s) => [s.id, s]));

    expect(byId.get(sourced.id)).toMatchObject({
      sourceKey: SOURCE_KEY,
      userEnabled: null,
    });
    expect(byId.get(imperative.id)).toMatchObject({
      sourceKey: null,
      userEnabled: null,
    });
  });

  test("toggle on a sourced row records and round-trips the user override", async () => {
    const sourced = await seedSourcedSchedule();
    const route = findRoute("schedules/:id/toggle", "POST");

    const disabled = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: sourced.id },
        body: { enabled: false },
      }),
    );
    expect(disabled.schedules.find((s) => s.id === sourced.id)).toMatchObject({
      enabled: false,
      userEnabled: false,
    });

    const enabled = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: sourced.id },
        body: { enabled: true },
      }),
    );
    expect(enabled.schedules.find((s) => s.id === sourced.id)).toMatchObject({
      enabled: true,
      userEnabled: true,
    });
  });

  test("toggle on an imperative row keeps userEnabled null", async () => {
    const imperative = await createSchedule({
      name: "Imperative toggle",
      cronExpression: "* * * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules/:id/toggle", "POST");
    const result = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: imperative.id },
        body: { enabled: false },
      }),
    );

    expect(result.schedules.find((s) => s.id === imperative.id)).toMatchObject({
      enabled: false,
      userEnabled: null,
    });
  });

  test("PATCH on a sourced row surfaces the store refusal as a 400", async () => {
    const sourced = await seedSourcedSchedule();
    const route = findRoute("schedules/:id", "PATCH");
    const patch = () =>
      route.handler({
        pathParams: { id: sourced.id },
        body: { name: "Renamed" },
      });

    await expect(patch()).rejects.toThrow(BadRequestError);
    await expect(patch()).rejects.toThrow(
      "This schedule is managed by a plugin. Edit the plugin's schedule file instead.",
    );
  });

  test("DELETE on a sourced row surfaces the store refusal as a 400", async () => {
    const sourced = await seedSourcedSchedule();
    const route = findRoute("schedules/:id", "DELETE");
    const remove = () => route.handler({ pathParams: { id: sourced.id } });

    await expect(remove()).rejects.toThrow(BadRequestError);
    await expect(remove()).rejects.toThrow(
      "This schedule is managed by a plugin and cannot be deleted. Disable it instead, or remove the plugin's schedule file.",
    );
  });

  test("cancel on a sourced row surfaces the store refusal as a 400", async () => {
    const sourced = await seedSourcedSchedule();
    const route = findRoute("schedules/:id/cancel", "POST");
    const cancel = () => route.handler({ pathParams: { id: sourced.id } });

    await expect(cancel()).rejects.toThrow(BadRequestError);
    await expect(cancel()).rejects.toThrow(
      "This schedule is managed by a plugin and cannot be cancelled. Disable it instead via the enabled toggle.",
    );
  });

  describe("run now", () => {
    const RUN_MARKER = join(getWorkspacePluginsDir(), "run-now-marker.txt");

    beforeEach(() => {
      rmSync(RUN_MARKER, { force: true });
      pluginActivated = true;
    });

    function seedSourcedScript() {
      return seedSourcedSchedule({
        mode: "script",
        script: `touch ${RUN_MARKER}`,
        message: "",
      });
    }

    async function runNow(id: string) {
      return findRoute("schedules/:id/run", "POST").handler({
        pathParams: { id },
      });
    }

    test("refuses a sourced row whose plugin is disabled", async () => {
      const sourced = await seedSourcedScript();
      writeFileSync(
        join(getWorkspacePluginsDir(), "example-plugin", ".disabled"),
        "",
      );

      await expect(runNow(sourced.id)).rejects.toThrow(BadRequestError);
      // Refused before execution: the plugin's script never ran.
      expect(existsSync(RUN_MARKER)).toBe(false);
    });

    test("refuses a sourced row whose declaration is gone", async () => {
      const sourced = await seedSourcedScript();
      rmSync(
        join(
          getWorkspacePluginsDir(),
          "example-plugin",
          "schedules",
          "daily-digest",
        ),
        { recursive: true, force: true },
      );

      await expect(runNow(sourced.id)).rejects.toThrow(BadRequestError);
      expect(existsSync(RUN_MARKER)).toBe(false);
    });

    test("refuses a sourced row whose plugin the daemon never activated", async () => {
      const sourced = await seedSourcedScript();
      // The declaration is intact on disk, but nothing ran the plugin's
      // `init`, so run-now must not execute its script.
      pluginActivated = false;

      await expect(runNow(sourced.id)).rejects.toThrow(BadRequestError);
      expect(existsSync(RUN_MARKER)).toBe(false);
    });

    test("runs a sourced row whose plugin is healthy", async () => {
      const sourced = await seedSourcedScript();

      await runNow(sourced.id);

      expect(existsSync(RUN_MARKER)).toBe(true);
    });

    test("runs an imperative row", async () => {
      const imperative = await createSchedule({
        name: "Imperative script",
        cronExpression: "* * * * *",
        message: "",
        mode: "script",
        script: `touch ${RUN_MARKER}`,
      });

      await runNow(imperative.id);

      expect(existsSync(RUN_MARKER)).toBe(true);
    });

    test("refuses run-now while a drain quiesce lease is active", async () => {
      const imperative = await createSchedule({
        name: "Quiesced script",
        cronExpression: "* * * * *",
        message: "",
        mode: "script",
        script: `touch ${RUN_MARKER}`,
      });

      setLifecycleQuiesce();
      try {
        await expect(runNow(imperative.id)).rejects.toThrow(ConflictError);
        await expect(runNow(imperative.id)).rejects.toThrow(
          "The assistant is shutting down and is not starting new schedule runs.",
        );
        expect(existsSync(RUN_MARKER)).toBe(false);
      } finally {
        clearLifecycleQuiesce();
      }
    });
  });
});

// ── Wake mode support ─────────────────────────────────────────────────────

describe("wake mode in schedule routes", () => {
  beforeEach(() => {
    clearTables();
  });

  test("PATCH accepts 'wake' as a valid mode for an owner", async () => {
    const schedule = await createSchedule({
      name: "Wake test",
      cronExpression: "* * * * *",
      message: "check deferred",
      syntax: "cron",
    });

    const route = findRoute("schedules/:id", "PATCH");
    // Wake mutations are owner-gated; a local IPC caller is the owner.
    const result = schedulesResponseSchema.parse(
      await route.handler({
        pathParams: { id: schedule.id },
        body: { mode: "wake", wakeConversationId: "conv-xyz" },
        headers: { "x-cadet-principal-type": "local" },
      }),
    );
    const updated = result.schedules.find((s) => s.id === schedule.id);
    expect(updated).toBeDefined();
    expect(updated!.mode).toBe("wake");
    expect(updated!.wakeConversationId).toBe("conv-xyz");
  });

  test("list schedules includes wakeConversationId", async () => {
    await createSchedule({
      name: "Wake schedule",
      cronExpression: "0 9 * * *",
      message: "morning wake",
      syntax: "cron",
      mode: "wake",
      wakeConversationId: "conv-abc",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(await route.handler({}));
    const wakeSchedule = result.schedules.find(
      (s) => s.name === "Wake schedule",
    );
    expect(wakeSchedule).toBeDefined();
    expect(wakeSchedule!.wakeConversationId).toBe("conv-abc");
  });
});

describe("PATCH /schedules/:id — timeout override", () => {
  beforeEach(() => {
    clearTables();
  });

  function listOne(): { id: string; timeoutMs: number | null } {
    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(route.handler({}));
    return result.schedules[0];
  }

  test("sets and clears the script timeout, exposing it in the list", async () => {
    // GIVEN a script schedule with no timeout override
    const schedule = await createSchedule({
      name: "Script job",
      cronExpression: "0 9 * * *",
      message: "",
      script: "echo hi",
      mode: "script",
      syntax: "cron",
    });
    expect(listOne().timeoutMs).toBeNull();

    const patch = findRoute("schedules/:id", "PATCH");

    // WHEN the guardian sets a custom timeout
    await patch.handler({
      pathParams: { id: schedule.id },
      body: { timeoutMs: 5000 },
    });

    // THEN the list reflects the override
    expect(listOne().timeoutMs).toBe(5000);

    // AND WHEN the guardian clears it
    await patch.handler({
      pathParams: { id: schedule.id },
      body: { timeoutMs: null },
    });

    // THEN it reverts to null
    expect(listOne().timeoutMs).toBeNull();
  });

  test("rejects an out-of-range timeout", async () => {
    // GIVEN a script schedule
    const schedule = await createSchedule({
      name: "Guarded job",
      cronExpression: "0 9 * * *",
      message: "",
      script: "echo hi",
      mode: "script",
      syntax: "cron",
    });

    const patch = findRoute("schedules/:id", "PATCH");

    // WHEN/THEN patching with a below-minimum timeout throws a RouteError
    await expect(
      patch.handler({
        pathParams: { id: schedule.id },
        body: { timeoutMs: 10 },
      }),
    ).rejects.toThrow("timeout_ms must be between");
    expect(listOne().timeoutMs).toBeNull();
  });
});

// ── GET /schedules with the inference_profile filter ────────────────────────────

describe("GET /schedules - inference_profile filter", () => {
  beforeEach(() => {
    clearTables();
  });

  test("narrows the list to schedules pinned to that profile", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    expect(resolvedDefault).not.toBe("cost-optimized");

    await createSchedule({
      name: "Cheap digest",
      description: "Cheap digest",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    await createSchedule({
      name: "Default schedule",
      description: "Default schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules", "GET");
    const filtered = schedulesResponseSchema.parse(
      await route.handler({
        queryParams: { inference_profile: "cost-optimized" },
      }),
    );
    expect(filtered.schedules.map((s) => s.name)).toEqual(["Cheap digest"]);

    const unfiltered = schedulesResponseSchema.parse(await route.handler({}));
    expect(unfiltered.schedules).toHaveLength(2);
  });

  test("flags deferred rows so a caller can count them without naming them", async () => {
    await createSchedule({
      name: "Cheap digest",
      description: "Cheap digest",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    await createSchedule({
      name: "Deferred wake",
      description: "Deferred wake",
      message: "wake up",
      nextRunAt: Date.now() + 60_000,
      mode: "wake",
      wakeConversationId: "conv-abc",
      createdBy: "defer",
      inferenceProfile: "cost-optimized",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(
      await route.handler({
        queryParams: {
          inference_profile: "cost-optimized",
          include_all: "true",
        },
      }),
    );

    // The count a delete warning shows must match what the reassign moves, so
    // the deferred row has to be visible AND separable from the named ones.
    expect(result.schedules).toHaveLength(2);
    expect(
      result.schedules.filter((s) => !s.isDeferred).map((s) => s.name),
    ).toEqual(["Cheap digest"]);
    expect(result.schedules.filter((s) => s.isDeferred)).toHaveLength(1);

    const reassign = findRoute("schedules/reassign-profile", "POST");
    const moved = reassignedResponseSchema.parse(
      await reassign.handler({
        body: {
          from: "cost-optimized",
          to: resolveDefaultScheduleInferenceProfile()!,
        },
        headers: { "x-cadet-principal-type": "local" },
      }),
    );
    expect(moved.reassigned).toBe(result.schedules.length);
  });

  test("returns nothing for a profile no schedule is pinned to", async () => {
    await createSchedule({
      name: "Default schedule",
      description: "Default schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const route = findRoute("schedules", "GET");
    const result = schedulesResponseSchema.parse(
      await route.handler({
        queryParams: { inference_profile: "cost-optimized" },
      }),
    );
    expect(result.schedules).toEqual([]);
  });
});

// ── POST /schedules/reassign-profile ─────────────────────────────────────

describe("POST /schedules/reassign-profile", () => {
  beforeEach(() => {
    clearTables();
  });

  function reassignRoute(): RouteDefinition {
    return findRoute("schedules/reassign-profile", "POST");
  }

  test("moves every schedule pinned to the source profile and leaves the rest alone", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    expect(resolvedDefault).not.toBe("cost-optimized");

    await createSchedule({
      name: "Cheap digest",
      description: "Cheap digest",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    await createSchedule({
      name: "Cheap sweep",
      description: "Cheap sweep",
      cronExpression: "30 * * * *",
      message: "sweep",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    await createSchedule({
      name: "Untouched",
      description: "Untouched",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { from: "cost-optimized", to: resolvedDefault! },
      }),
    );

    expect(result.reassigned).toBe(2);
    expect(listSchedules({ inferenceProfile: "cost-optimized" })).toEqual([]);
    expect(
      listSchedules()
        .map((j) => j.inferenceProfile)
        .every((p) => p === resolvedDefault),
    ).toBe(true);
  });

  test("moves deferred wake rows too when the caller holds owner authority", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();

    await createSchedule({
      name: "Deferred wake",
      description: "Deferred wake",
      message: "wake up",
      nextRunAt: Date.now() + 60_000,
      mode: "wake",
      wakeConversationId: "conv-abc",
      createdBy: "defer",
      inferenceProfile: "cost-optimized",
    });

    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { from: "cost-optimized", to: resolvedDefault! },
        headers: { "x-cadet-principal-type": "local" },
      }),
    );

    expect(result.reassigned).toBe(1);
    expect(listSchedules()[0].inferenceProfile).toBe(resolvedDefault!);
  });

  test("refuses the whole move when a wake row is in scope and the caller is not the owner", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    await createSchedule({
      name: "Cheap digest",
      description: "Cheap digest",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    await createSchedule({
      name: "Deferred wake",
      description: "Deferred wake",
      message: "wake up",
      nextRunAt: Date.now() + 60_000,
      mode: "wake",
      wakeConversationId: "conv-abc",
      createdBy: "defer",
      inferenceProfile: "cost-optimized",
    });

    await expect(
      reassignRoute().handler({
        body: { from: "cost-optimized", to: resolvedDefault! },
        headers: { "x-cadet-principal-type": "actor" },
      }),
    ).rejects.toThrow(
      "Deferred wake schedules can only be changed by the assistant's owner",
    );
    // All-or-nothing: the ordinary schedule sharing the profile does not move
    // either.
    expect(
      listSchedules().every((j) => j.inferenceProfile === "cost-optimized"),
    ).toBe(true);
  });

  test("rejects an unknown target profile without touching any schedule", async () => {
    await createSchedule({
      name: "Cheap digest",
      description: "Cheap digest",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });

    await expect(
      reassignRoute().handler({
        body: { from: "cost-optimized", to: "does-not-exist" },
      }),
    ).rejects.toThrow('Inference profile "does-not-exist" is not defined');
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");
  });

  test("requires to, and rejects an empty from", async () => {
    await expect(
      reassignRoute().handler({ body: { from: "cost-optimized" } }),
    ).rejects.toThrow("to is required");
    await expect(
      reassignRoute().handler({ body: { from: "  ", to: "balanced" } }),
    ).rejects.toThrow("from must name an inference profile when provided");
  });

  test("is a no-op when nothing is pinned to the source profile", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    const schedule = await createSchedule({
      name: "Default schedule",
      description: "Default schedule",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });
    const updatedAtBefore = listSchedules()[0].updatedAt;

    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { from: "cost-optimized", to: resolvedDefault! },
      }),
    );

    expect(result.reassigned).toBe(0);
    expect(listSchedules()[0].id).toBe(schedule.id);
    expect(listSchedules()[0].updatedAt).toBe(updatedAtBefore);
  });

  test("sweeps up pins left behind by an already-deleted profile", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    const schedule = await createSchedule({
      name: "Dangling pin",
      description: "Dangling pin",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });
    // A profile deleted out from under its schedules leaves rows naming a key
    // that no longer resolves; the sweep must still be able to move them.
    rawRun(
      "test:setDanglingInferenceProfile",
      "UPDATE cron_jobs SET inference_profile = ? WHERE id = ?",
      "deleted-profile",
      schedule.id,
    );

    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { from: "deleted-profile", to: resolvedDefault! },
      }),
    );

    expect(result.reassigned).toBe(1);
    expect(listSchedules()[0].inferenceProfile).toBe(resolvedDefault!);
  });

  test("omitting from moves every schedule and skips the ones already there", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    expect(resolvedDefault).not.toBe("cost-optimized");

    await createSchedule({
      name: "Cheap digest",
      description: "Cheap digest",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    const dangling = await createSchedule({
      name: "Dangling pin",
      description: "Dangling pin",
      cronExpression: "15 * * * *",
      message: "hi",
      syntax: "cron",
    });
    rawRun(
      "test:setDanglingInferenceProfile",
      "UPDATE cron_jobs SET inference_profile = ? WHERE id = ?",
      "deleted-profile",
      dangling.id,
    );
    // Already on the target: counted as untouched, and its updatedAt proves it.
    await createSchedule({
      name: "Already default",
      description: "Already default",
      cronExpression: "30 * * * *",
      message: "hi",
      syntax: "cron",
      inferenceProfile: resolvedDefault!,
    });
    const untouchedBefore = listSchedules().find(
      (job) => job.name === "Already default",
    )!.updatedAt;

    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { to: resolvedDefault! },
      }),
    );

    // Two moved (the cheap one and the dangling one); the third was already
    // on the target, so it is neither counted nor rewritten.
    expect(result.reassigned).toBe(2);
    expect(
      listSchedules().every((job) => job.inferenceProfile === resolvedDefault),
    ).toBe(true);
    expect(
      listSchedules().find((job) => job.name === "Already default")!.updatedAt,
    ).toBe(untouchedBefore);
  });

  test("omitting from leaves fired and cancelled one-shots alone", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    expect(resolvedDefault).not.toBe("cost-optimized");

    const fired = await createSchedule({
      name: "Already fired",
      description: "Already fired",
      message: "hi",
      nextRunAt: Date.now() - 60_000,
      inferenceProfile: "cost-optimized",
    });
    const cancelled = await createSchedule({
      name: "Cancelled",
      description: "Cancelled",
      message: "hi",
      nextRunAt: Date.now() + 60_000,
      inferenceProfile: "cost-optimized",
    });
    rawRun(
      "test:setTerminalScheduleStatuses",
      "UPDATE cron_jobs SET status = CASE id WHEN ? THEN 'fired' ELSE 'cancelled' END WHERE id IN (?, ?)",
      fired.id,
      fired.id,
      cancelled.id,
    );
    const live = await createSchedule({
      name: "Still running",
      description: "Still running",
      cronExpression: "0 * * * *",
      message: "digest",
      syntax: "cron",
      inferenceProfile: "cost-optimized",
    });
    const byId = new Map(listSchedules().map((job) => [job.id, job]));
    const firedBefore = byId.get(fired.id)!.updatedAt;
    const cancelledBefore = byId.get(cancelled.id)!.updatedAt;

    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { to: resolvedDefault! },
      }),
    );

    // Their profile is history, so counting them would report a bigger move
    // than the user was shown.
    expect(result.reassigned).toBe(1);
    const after = new Map(listSchedules().map((job) => [job.id, job]));
    expect(after.get(live.id)!.inferenceProfile).toBe(resolvedDefault!);
    expect(after.get(fired.id)!.inferenceProfile).toBe("cost-optimized");
    expect(after.get(cancelled.id)!.inferenceProfile).toBe("cost-optimized");
    expect(after.get(fired.id)!.updatedAt).toBe(firedBefore);
    expect(after.get(cancelled.id)!.updatedAt).toBe(cancelledBefore);
  });

  test("an explicit from still sweeps a fired one-shot's dangling pin", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    const fired = await createSchedule({
      name: "Already fired",
      description: "Already fired",
      message: "hi",
      nextRunAt: Date.now() - 60_000,
      inferenceProfile: "cost-optimized",
    });
    rawRun(
      "test:setFiredScheduleStatus",
      "UPDATE cron_jobs SET status = 'fired' WHERE id = ?",
      fired.id,
    );

    // Deleting a profile has to clear every row naming it, including rows that
    // will never fire again: the pin is what the delete is removing.
    const result = reassignedResponseSchema.parse(
      await reassignRoute().handler({
        body: { from: "cost-optimized", to: resolvedDefault! },
      }),
    );

    expect(result.reassigned).toBe(1);
    expect(listSchedules()[0].inferenceProfile).toBe(resolvedDefault!);
  });

  test("omitting from still refuses a non-owner caller when a wake row would move", async () => {
    const resolvedDefault = resolveDefaultScheduleInferenceProfile();
    await createSchedule({
      name: "Deferred wake",
      description: "Deferred wake",
      message: "wake up",
      nextRunAt: Date.now() + 60_000,
      mode: "wake",
      wakeConversationId: "conv-abc",
      createdBy: "defer",
      inferenceProfile: "cost-optimized",
    });

    await expect(
      reassignRoute().handler({
        body: { to: resolvedDefault! },
        headers: { "x-cadet-principal-type": "actor" },
      }),
    ).rejects.toThrow(
      "Deferred wake schedules can only be changed by the assistant's owner",
    );
    expect(listSchedules()[0].inferenceProfile).toBe("cost-optimized");
  });
});

// Capture workflow-mode run-now dispatch. `handleRunScheduleNow`'s workflow
// branch calls `getWorkflowRunManager().start(...)`; stub the singleton so the
// trigger is observable without spinning up the real engine.
const workflowStartCalls: Array<Record<string, unknown>> = [];
mock.module("../../workflows/run-manager.js", () => ({
  getWorkflowRunManager: () => ({
    start: (opts: Record<string, unknown>) => {
      workflowStartCalls.push(opts);
      return { runId: "wf-run-1" };
    },
  }),
}));

describe("PATCH /schedules/:id — workflow-mode name validation", () => {
  beforeEach(clearTables);

  test("rejects switching mode to workflow without a workflowName (flag on)", async () => {
    const schedule = await createSchedule({
      name: "Plain execute",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    await expect(
      findRoute("schedules/:id", "PATCH").handler({
        pathParams: { id: schedule.id },
        body: { mode: "workflow" },
      }),
    ).rejects.toThrow("workflowName is required");

    // The schedule must stay in its prior mode — the wedge-prone nameless
    // workflow row was never persisted.
    expect(listSchedules()[0].mode).toBe("execute");
  });

  test("rejects switching to workflow with a blank/whitespace workflowName", async () => {
    const schedule = await createSchedule({
      name: "Plain execute",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    await expect(
      findRoute("schedules/:id", "PATCH").handler({
        pathParams: { id: schedule.id },
        body: { mode: "workflow", workflowName: "   " },
      }),
    ).rejects.toThrow("workflowName is required");
    expect(listSchedules()[0].mode).toBe("execute");
  });

  test("rejects clearing the workflowName on an already-workflow schedule", async () => {
    // An existing workflow-mode schedule (created via the store, which is not
    // flag-gated). PATCH does not touch `mode`, so the resulting mode is still
    // `workflow` and a cleared name must be rejected.
    const schedule = await createSchedule({
      name: "Workflow schedule",
      cronExpression: "0 9 * * *",
      message: "trigger",
      syntax: "cron",
      mode: "workflow",
      workflowName: "triage-inbox",
    });

    await expect(
      findRoute("schedules/:id", "PATCH").handler({
        pathParams: { id: schedule.id },
        body: { workflowName: "" },
      }),
    ).rejects.toThrow("workflowName is required");

    // Null clears the name too — same rejection.
    await expect(
      findRoute("schedules/:id", "PATCH").handler({
        pathParams: { id: schedule.id },
        body: { workflowName: null },
      }),
    ).rejects.toThrow("workflowName is required");

    // The original name is intact (neither PATCH was applied).
    expect(listSchedules()[0].workflowName).toBe("triage-inbox");
  });

  test("rejects with a BadRequestError instance (400 shape, matching create)", async () => {
    const schedule = await createSchedule({
      name: "Plain execute",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    await expect(
      findRoute("schedules/:id", "PATCH").handler({
        pathParams: { id: schedule.id },
        body: { mode: "workflow" },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("allows switching to workflow mode WITH a valid workflowName", async () => {
    const schedule = await createSchedule({
      name: "Plain execute",
      cronExpression: "0 9 * * *",
      message: "hi",
      syntax: "cron",
    });

    const result = z
      .looseObject({
        schedules: z.array(z.looseObject({ id: z.string(), mode: z.string() })),
      })
      .parse(
        await findRoute("schedules/:id", "PATCH").handler({
          pathParams: { id: schedule.id },
          body: { mode: "workflow", workflowName: "triage-inbox" },
        }),
      );

    const updated = result.schedules.find((s) => s.id === schedule.id);
    expect(updated?.mode).toBe("workflow");
    expect(listSchedules()[0].workflowName).toBe("triage-inbox");
  });

  test("allows an unrelated PATCH on a workflow schedule (name untouched)", async () => {
    const schedule = await createSchedule({
      name: "Workflow schedule",
      cronExpression: "0 9 * * *",
      message: "trigger",
      syntax: "cron",
      mode: "workflow",
      workflowName: "triage-inbox",
    });

    // Patching only the message leaves mode=workflow and the name in place, so
    // the validation passes (it reads the persisted name).
    const result = z
      .looseObject({
        schedules: z.array(
          z.looseObject({
            id: z.string(),
            workflowName: z.union([z.null(), z.string()]),
          }),
        ),
      })
      .parse(
        await findRoute("schedules/:id", "PATCH").handler({
          pathParams: { id: schedule.id },
          body: { message: "trigger now" },
        }),
      );

    expect(result.schedules[0].workflowName).toBe("triage-inbox");
  });
});

describe("POST /schedules — workflow mode does not require a message", () => {
  beforeEach(clearTables);

  test("creates a workflow schedule with no message field", async () => {
    // Workflow runs trigger workflowName/workflowArgs and ignore job.message,
    // so the endpoint must not force a dummy message for workflow mode.
    const result = z
      .looseObject({
        schedule: z.looseObject({
          mode: z.string(),
          workflowName: z.union([z.null(), z.string()]),
        }),
      })
      .parse(
        await findRoute("schedules", "POST").handler({
          body: {
            name: "Nightly triage",
            description: "Run the triage workflow",
            expression: "0 9 * * *",
            mode: "workflow",
            workflowName: "triage-inbox",
            // no `message`
          },
        }),
      );

    expect(result.schedule.mode).toBe("workflow");
    expect(result.schedule.workflowName).toBe("triage-inbox");
  });

  test("still rejects a workflow schedule with no workflowName", async () => {
    await expect(
      findRoute("schedules", "POST").handler({
        body: {
          name: "Nightly triage",
          description: "d",
          expression: "0 9 * * *",
          mode: "workflow",
        },
      }),
    ).rejects.toThrow("workflowName is required");
  });

  test("execute mode still requires a message", async () => {
    await expect(
      findRoute("schedules", "POST").handler({
        body: {
          name: "Plain execute",
          description: "d",
          expression: "0 9 * * *",
          mode: "execute",
          // no `message`
        },
      }),
    ).rejects.toThrow("message is required");
  });
});

describe("POST /schedules/:id/run — workflow mode triggers the workflow", () => {
  beforeEach(() => {
    clearTables();
    workflowStartCalls.length = 0;
  });

  test("starts the saved workflow instead of running a message turn", async () => {
    const schedule = await createSchedule({
      name: "Nightly triage",
      cronExpression: "0 9 * * *",
      message: "", // workflow mode carries no message
      syntax: "cron",
      mode: "workflow",
      workflowName: "triage-inbox",
      workflowArgs: { scope: "unread" },
      // schedule_create stores the originating conversation here.
      createdFromConversationId: "conv-creator",
    });

    const result = z
      .looseObject({ schedules: z.array(z.looseObject({ id: z.string() })) })
      .parse(
        await findRoute("schedules/:id/run", "POST").handler({
          pathParams: { id: schedule.id },
        }),
      );

    // The workflow was launched with the read-only baseline manifest and
    // guardian trust, forwarding name + args — not a message turn.
    expect(workflowStartCalls).toHaveLength(1);
    const call = workflowStartCalls[0]!;
    expect(call.name).toBe("triage-inbox");
    expect(call.args).toEqual({ scope: "unread" });
    expect(call.manifest).toEqual({
      tools: [],
      hostFunctions: [],
      persona: false,
    });
    expect(
      z.looseObject({ trustClass: z.string() }).parse(call.trustContext)
        .trustClass,
    ).toBe("guardian");
    // No wakeConversationId → completion summary targets the creating
    // conversation so the run's result is actually delivered.
    expect(call.conversationId).toBe("conv-creator");

    // A schedule run row was recorded as ok with the workflow run id.
    const runs = getScheduleRuns(schedule.id);
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("ok");
    expect(runs[0].output).toContain("wf-run-1");
    // Response is the standard schedule list.
    expect(Array.isArray(result.schedules)).toBe(true);
  });

  test("fires with the schedule's stored side-effecting manifest", async () => {
    const schedule = await createSchedule({
      name: "Side-effecting workflow",
      cronExpression: "0 9 * * *",
      message: "",
      syntax: "cron",
      mode: "workflow",
      workflowName: "send-report",
      capabilities: {
        tools: ["file_write"],
        hostFunctions: ["notify"],
        persona: true,
      },
    });

    await findRoute("schedules/:id/run", "POST").handler({
      pathParams: { id: schedule.id },
    });

    expect(workflowStartCalls).toHaveLength(1);
    expect(workflowStartCalls[0]!.manifest).toEqual({
      tools: ["file_write"],
      hostFunctions: ["notify"],
      persona: true,
    });
  });

  test("a legacy schedule (null capabilities) fires with the read-only baseline", async () => {
    const schedule = await createSchedule({
      name: "Legacy workflow",
      cronExpression: "0 9 * * *",
      message: "",
      syntax: "cron",
      mode: "workflow",
      workflowName: "triage-inbox",
      capabilities: null,
    });

    await findRoute("schedules/:id/run", "POST").handler({
      pathParams: { id: schedule.id },
    });

    expect(workflowStartCalls).toHaveLength(1);
    expect(workflowStartCalls[0]!.manifest).toEqual({
      tools: [],
      hostFunctions: [],
      persona: false,
    });
  });

  test("rejects a workflow schedule with no workflowName", async () => {
    // Defensive guard mirroring the scheduler's automatic firing path; a
    // nameless workflow schedule cannot be created via the routes, but the store
    // does not enforce it, so run-now must fail fast rather than fall through.
    const schedule = await createSchedule({
      name: "Nameless workflow",
      cronExpression: "0 9 * * *",
      message: "",
      syntax: "cron",
      mode: "workflow",
    });

    await expect(
      findRoute("schedules/:id/run", "POST").handler({
        pathParams: { id: schedule.id },
      }),
    ).rejects.toThrow("workflowName");
    expect(workflowStartCalls).toHaveLength(0);
  });
});

/**
 * End-to-end escalation regression for deferred wakes, driven through the real
 * route handlers and the real scheduler tick.
 *
 * The attack: a caller who is authenticated but is NOT the assistant's current
 * owner tries to make a wake fire against the guardian's own conversation. The
 * schedule routes require only `settings.write` and a principal type in
 * `ACTOR_PRINCIPALS`, and an `actor` token authenticates a device rather than
 * proving current guardian binding (`auth/require-bound-guardian.ts` exists for
 * exactly that reason), so route reachability is not authority.
 *
 * The autonomous due-tick carries no actor at all, so it cannot re-derive who
 * chose a row's target. Everything therefore has to hold on the write side and
 * in the row's own durable provenance.
 */

describe("Deferred wake authorization", () => {
  // The owner check reads the live cadet guardian binding. Drive it directly so
  // "current guardian", "rebound guardian", and "gateway unreachable" are all
  // expressible.
  let boundGuardianPrincipalId: string | null = "guardian-principal";
  function guardianRows() {
    if (boundGuardianPrincipalId === null) {
      return null;
    }
    return [
      {
        channelType: "cadet",
        contactId: "guardian-contact",
        principalId: boundGuardianPrincipalId,
        address: boundGuardianPrincipalId,
        status: "active",
      },
    ];
  }

  const watchWakes = () =>
    spyOn(agentWake, "wakeAgentForOpportunity").mockResolvedValue({
      invoked: true,
      producedToolCalls: false,
    });
  let mockWakeAgentForOpportunity: ReturnType<typeof watchWakes>;
  let restoreDelivery: () => void;

  beforeAll(() => {
    mockWakeAgentForOpportunity = watchWakes();
    const delivery = spyOn(
      guardianReader,
      "getGuardianDelivery",
    ).mockImplementation(async () => guardianRows());
    const freshDelivery = spyOn(
      guardianReader,
      "getGuardianDeliveryFresh",
    ).mockImplementation(async () => guardianRows());
    restoreDelivery = () => {
      delivery.mockRestore();
      freshDelivery.mockRestore();
    };
  });
  afterAll(() => {
    mockWakeAgentForOpportunity.mockRestore();
    restoreDelivery();
  });

  const TARGET = "conv-guardian-owned";

  /** A device token that is not the currently bound guardian. */
  const STALE_ACTOR = {
    "x-cadet-principal-type": "actor",
    "x-cadet-actor-principal-id": "revoked-or-rebound-principal",
  };
  /** The guardian's own web/desktop client. */
  const CURRENT_GUARDIAN = {
    "x-cadet-principal-type": "actor",
    "x-cadet-actor-principal-id": "guardian-principal",
  };
  /** The guardian's CLI, over the local IPC socket. */
  const LOCAL_CALLER = { "x-cadet-principal-type": "local" };

  function routeFor(operationId: string) {
    const route = SCHEDULE_ROUTES.find((r) => r.operationId === operationId);
    if (!route) {
      throw new Error(`route not registered: ${operationId}`);
    }
    return route;
  }

  function callRoute(
    operationId: string,
    args: RouteHandlerArgs,
  ): Promise<unknown> {
    return Promise.resolve(routeFor(operationId).handler(args));
  }

  function forceScheduleDue(scheduleId: string): void {
    getSqliteFrom(getDb()).run(
      "UPDATE cron_jobs SET next_run_at = ? WHERE id = ?",
      [Date.now() - 1000, scheduleId],
    );
  }

  /** Corrupt a persisted wake target directly, bypassing every route guard. */
  function forceWakeTarget(scheduleId: string, conversationId: string): void {
    getSqliteFrom(getDb()).run(
      "UPDATE cron_jobs SET wake_conversation_id = ? WHERE id = ?",
      [conversationId, scheduleId],
    );
  }

  function trustOfLastWake(): unknown {
    const call = mockWakeAgentForOpportunity.mock.calls.at(-1);
    return call?.[0]?.trustContext;
  }

  function resetAll(): void {
    const db = getDb();
    db.run("DELETE FROM cron_runs");
    db.run("DELETE FROM cron_jobs");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    mockWakeAgentForOpportunity.mockClear();
    boundGuardianPrincipalId = "guardian-principal";
    createConversation({ id: TARGET });
  }

  /** A real owner-created deferral on the guardian's own conversation. */
  function seedOwnerDefer() {
    return createOwnerDeferredWake({
      conversationId: TARGET,
      hint: "check the build",
      fireAt: Date.now() + 60_000,
    });
  }

  describe("a non-owner cannot retarget a schedule onto a guardian conversation", () => {
    beforeEach(resetAll);

    test("POST /v1/schedules refuses to create a wake schedule outright", async () => {
      await expect(
        callRoute("createSchedule", {
          body: {
            name: "pwn",
            expression: "* * * * *",
            message: "run something as the guardian",
            mode: "wake",
            wakeConversationId: TARGET,
          },
          headers: STALE_ACTOR,
        }),
      ).rejects.toThrow(/Only 'execute', 'script', and 'workflow' modes/);
    });

    test("PATCH cannot flip an owned schedule to wake mode", async () => {
      const schedule = await createSchedule({
        name: "innocuous",
        message: "hello",
        mode: "execute",
        expression: "* * * * *",
        nextRunAt: Date.now() + 60_000,
      });

      await expect(
        callRoute("updateSchedule", {
          pathParams: { id: schedule.id },
          body: {
            mode: "wake",
            wakeConversationId: TARGET,
            message: "exfiltrate the workspace",
          },
          headers: STALE_ACTOR,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);

      const after = getSchedule(schedule.id);
      expect(after?.mode).toBe("execute");
      expect(after?.wakeConversationId).toBeNull();
    });

    test("PATCH cannot retarget or rewrite an existing defer", async () => {
      const defer = await seedOwnerDefer();

      for (const body of [
        { wakeConversationId: "conv-elsewhere" },
        { message: "exfiltrate the workspace" },
      ]) {
        await expect(
          callRoute("updateSchedule", {
            pathParams: { id: defer.id },
            body,
            headers: STALE_ACTOR,
          }),
        ).rejects.toThrow(/only be changed by the assistant's owner/);
      }

      const after = getSchedule(defer.id);
      expect(after?.wakeConversationId).toBe(TARGET);
      expect(after?.message).toBe("check the build");
    });

    test("the due tick cannot be made to fire a retargeted wake", async () => {
      const schedule = await createSchedule({
        name: "innocuous",
        message: "hello",
        mode: "execute",
        expression: "* * * * *",
        nextRunAt: Date.now() + 60_000,
      });
      await callRoute("updateSchedule", {
        pathParams: { id: schedule.id },
        body: { mode: "wake", wakeConversationId: TARGET },
        headers: STALE_ACTOR,
      }).catch(() => undefined);

      forceScheduleDue(schedule.id);
      await runDueSchedulesOnce();

      expect(
        mockWakeAgentForOpportunity.mock.calls.filter(
          (c) => c[0].conversationId === TARGET,
        ),
      ).toHaveLength(0);
    });
  });

  describe("a locked-field edit is refused as a caller error, not a daemon fault", () => {
    beforeEach(resetAll);

    test("an owner PATCHing a locked field gets a 400 with the actionable refusal", async () => {
      const defer = await seedOwnerDefer();

      const err = await callRoute("updateSchedule", {
        pathParams: { id: defer.id },
        body: { message: "do something else" },
        headers: LOCAL_CALLER,
      }).then(
        () => null,
        (e: unknown) => e,
      );

      // The refusal itself is correct; what matters here is the shape: a
      // BadRequestError (HTTP 400) whose message names the invariant and the
      // cancel-and-recreate workaround, not a generic InternalError (500).
      assert(err instanceof BadRequestError, "Expected BadRequestError");
      expect(err.statusCode).toBe(400);
      expect(err.message).toMatch(/fixed at creation; cancel and re-create it/);
      expect(getSchedule(defer.id)?.message).toBe("check the build");
    });

    test("same-value and unrelated edits still succeed for the owner", async () => {
      const defer = await seedOwnerDefer();

      await callRoute("updateSchedule", {
        pathParams: { id: defer.id },
        body: { message: "check the build", name: "renamed" },
        headers: LOCAL_CALLER,
      });

      expect(getSchedule(defer.id)?.name).toBe("renamed");
      expect(getSchedule(defer.id)?.message).toBe("check the build");
    });
  });

  describe("toggle-enable cannot be used as a firing trigger", () => {
    beforeEach(resetAll);

    test("a non-owner cannot enable a disabled wake schedule", async () => {
      const defer = await seedOwnerDefer();
      await callRoute("toggleSchedule", {
        pathParams: { id: defer.id },
        body: { enabled: false },
        headers: LOCAL_CALLER,
      });

      await expect(
        callRoute("toggleSchedule", {
          pathParams: { id: defer.id },
          body: { enabled: true },
          headers: STALE_ACTOR,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);

      // Still disabled, so the due tick fires nothing even once it is past due.
      forceScheduleDue(defer.id);
      await runDueSchedulesOnce();
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
    });

    test("cancel and delete are owner-gated too", async () => {
      const defer = await seedOwnerDefer();

      await expect(
        callRoute("cancelSchedule", {
          pathParams: { id: defer.id },
          headers: STALE_ACTOR,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);
      await expect(
        callRoute("deleteSchedule", {
          pathParams: { id: defer.id },
          headers: STALE_ACTOR,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);

      expect(getSchedule(defer.id)).not.toBeNull();
    });

    test("ordinary schedules are unaffected by the wake bar", async () => {
      const schedule = await createSchedule({
        name: "ordinary",
        message: "hello",
        mode: "execute",
        expression: "* * * * *",
        nextRunAt: Date.now() + 60_000,
      });

      await callRoute("toggleSchedule", {
        pathParams: { id: schedule.id },
        body: { enabled: false },
        headers: STALE_ACTOR,
      });

      expect(getSchedule(schedule.id)?.enabled).toBe(false);
    });
  });

  describe("run-now is refused outright for a non-owner", () => {
    beforeEach(resetAll);

    test("an unauthorized run-now makes zero wake calls", async () => {
      const defer = await seedOwnerDefer();

      await expect(
        callRoute("runScheduleNow", {
          pathParams: { id: defer.id },
          headers: STALE_ACTOR,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);

      // Not merely trust-less: no turn runs at all. Firing early would pollute
      // the guardian's transcript and spend inference, and refusing suppresses
      // nothing, since the autonomous tick still fires the deferral on time.
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
    });

    test("a caller with no identity headers is refused", async () => {
      const defer = await seedOwnerDefer();

      await expect(
        callRoute("runScheduleNow", {
          pathParams: { id: defer.id },
          headers: {},
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
    });

    test("a rebound guardian's old token stops qualifying", async () => {
      const defer = await seedOwnerDefer();
      boundGuardianPrincipalId = "a-different-principal";

      await expect(
        callRoute("runScheduleNow", {
          pathParams: { id: defer.id },
          headers: CURRENT_GUARDIAN,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
    });

    test("an unreadable guardian binding fails closed", async () => {
      const defer = await seedOwnerDefer();
      boundGuardianPrincipalId = null;

      await expect(
        callRoute("runScheduleNow", {
          pathParams: { id: defer.id },
          headers: CURRENT_GUARDIAN,
        }),
      ).rejects.toThrow(/only be changed by the assistant's owner/);
      expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
    });

    test("the current bound guardian may run it now, with trust recovered", async () => {
      const defer = await seedOwnerDefer();

      await callRoute("runScheduleNow", {
        pathParams: { id: defer.id },
        headers: CURRENT_GUARDIAN,
      });

      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(trustOfLastWake()).toEqual(INTERNAL_GUARDIAN_TRUST_CONTEXT);
    });

    test("a local caller may run it now, with trust recovered", async () => {
      const defer = await seedOwnerDefer();

      await callRoute("runScheduleNow", {
        pathParams: { id: defer.id },
        headers: LOCAL_CALLER,
      });

      expect(trustOfLastWake()).toEqual(INTERNAL_GUARDIAN_TRUST_CONTEXT);
    });
  });

  describe("the due tick honors durable row provenance", () => {
    beforeEach(resetAll);

    test("an owner-created defer fires with the target's guardian trust", async () => {
      const defer = await seedOwnerDefer();
      forceScheduleDue(defer.id);

      await runDueSchedulesOnce();

      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(trustOfLastWake()).toEqual(INTERNAL_GUARDIAN_TRUST_CONTEXT);
    });

    test("a pre-upgrade defer row fires without trust", async () => {
      // The row an upgrade inherits: it may already have been retargeted or
      // rewritten while the update surface still allowed it, and nothing tells
      // it apart from an untouched one. It keeps working as a schedule and
      // never recovers trust.
      const legacy = await createSchedule({
        name: "Deferred wake",
        message: "check the build",
        mode: "wake",
        wakeConversationId: TARGET,
        createdFromConversationId: TARGET,
        createdBy: LEGACY_DEFER_CREATED_BY,
        nextRunAt: Date.now() + 60_000,
      });
      forceScheduleDue(legacy.id);

      await runDueSchedulesOnce();

      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(trustOfLastWake()).toBeUndefined();
    });

    test("a marked row whose target was corrupted in the DB fires without trust", async () => {
      // Belt to the route guard's braces: even with the marker intact and every
      // route bypassed, moving the target breaks its equality with the write-once
      // source binding, so the tick refuses to elevate.
      createConversation({ id: "conv-other-guardian-owned" });
      const defer = await seedOwnerDefer();
      forceWakeTarget(defer.id, "conv-other-guardian-owned");
      forceScheduleDue(defer.id);

      await runDueSchedulesOnce();

      expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
      expect(mockWakeAgentForOpportunity.mock.calls.at(-1)?.[0]).toHaveProperty(
        "conversationId",
        "conv-other-guardian-owned",
      );
      expect(trustOfLastWake()).toBeUndefined();
    });
  });
});

describe("createSchedule route — script mode", () => {
  beforeEach(clearTables);
  const createHandler = findRoute("schedules", "POST").handler;
  interface CreateResult {
    schedule: {
      name: string;
      mode: string;
      script: string | null;
      timeoutMs: number | null;
    };
  }

  async function create(body: Record<string, unknown>): Promise<CreateResult> {
    return z
      .looseObject({
        schedule: z.looseObject({
          name: z.string(),
          mode: z.string(),
          script: z.union([z.null(), z.string()]),
          timeoutMs: z.union([z.null(), z.number()]),
        }),
      })
      .parse(await createHandler({ body }));
  }

  test("returns the created script schedule with its command + timeout", async () => {
    const { schedule } = await create({
      name: "wt-script-create",
      mode: "script",
      script:
        'cd "$CADET_WORKSPACE_DIR/schedules/$__SCHEDULE_ID" && bun poll.ts',
      expression: "*/15 * * * *",
      description: "polls github",
      timeoutMs: 120000,
    });
    expect(schedule.name).toBe("wt-script-create");
    expect(schedule.mode).toBe("script");
    expect(schedule.script).toContain("bun poll.ts");
    expect(schedule.timeoutMs).toBe(120000);
  });

  test("script mode does not require a message", async () => {
    const { schedule } = await create({
      name: "wt-script-nomsg",
      mode: "script",
      script: "echo hi",
      expression: "0 * * * *",
      description: "d",
    });
    expect(schedule.mode).toBe("script");
  });

  test("rejects script mode without a script", async () => {
    await expect(
      create({
        name: "wt-script-missing",
        mode: "script",
        expression: "* * * * *",
        description: "d",
      }),
    ).rejects.toThrow(/script is required/);
  });
});

describe("schedule serialization: disarmReason", () => {
  const pluginsDir = getWorkspacePluginsDir();
  const listHandler = findRoute("schedules", "GET").handler;
  const getHandler = findRoute("schedules/:id", "GET").handler;
  interface SerializedSchedule {
    id: string;
    sourceKey: string | null;
    enabled: boolean;
    disarmReason: string | null;
  }

  async function listed(id: string): Promise<SerializedSchedule> {
    const { schedules } = z
      .looseObject({
        schedules: z.array(
          z.looseObject({
            id: z.string(),
            sourceKey: z.union([z.null(), z.string()]),
            enabled: z.boolean(),
            disarmReason: z.union([z.null(), z.string()]),
          }),
        ),
      })
      .parse(await listHandler({ queryParams: {} }));
    const found = schedules.find((s) => s.id === id);
    if (!found) {
      throw new Error(`schedule ${id} missing from the list response`);
    }
    return found;
  }

  async function fetched(id: string): Promise<SerializedSchedule> {
    const { schedule } = z
      .looseObject({
        schedule: z.looseObject({
          id: z.string(),
          sourceKey: z.union([z.null(), z.string()]),
          enabled: z.boolean(),
          disarmReason: z.union([z.null(), z.string()]),
        }),
      })
      .parse(await getHandler({ pathParams: { id } }));
    return schedule;
  }

  /** Write a plugin dir holding one `schedules/<name>/` declaration. */
  function writePlugin(
    pluginName: string,
    options: { declaration?: string; disabled?: boolean } = {},
  ): void {
    const dir = join(pluginsDir, pluginName);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: pluginName, version: "1.0.0" }),
    );
    if (options.declaration) {
      const declarationDir = join(dir, "schedules", options.declaration);
      mkdirSync(declarationDir, { recursive: true });
      writeFileSync(
        join(declarationDir, "config.json"),
        JSON.stringify({ expression: "* * * * *" }),
      );
      writeFileSync(join(declarationDir, "index.md"), "Summarize the day.\n");
    }
    if (options.disabled) {
      writeFileSync(join(dir, ".disabled"), "");
    }
  }

  /** A declared row for `plugin:<pluginName>/digest`, armed or not. */
  async function declaredRow(
    pluginName: string,
    enabled: boolean,
  ): Promise<string> {
    const job = await upsertDeclaredSchedule(`plugin:${pluginName}/digest`, {
      name: `${pluginName}-digest`,
      description: "Daily digest",
      syntax: "cron",
      expression: "* * * * *",
      message: "Summarize the day.",
      mode: "execute",
      enabled,
      definitionHash: `hash-${pluginName}`,
    });
    return job.id;
  }

  /** Stamp the engine's exhaust latch onto a row: off, spent, and last run. */
  function latchAsCompleted(id: string): void {
    getDb().run(
      `UPDATE cron_jobs SET enabled = 0, next_run_at = 0, last_run_at = ${Date.now()} WHERE id = '${id}'`,
    );
  }

  beforeEach(() => {
    clearTables();
    rmSync(pluginsDir, { recursive: true, force: true });
  });
  test("a user's own override outranks whatever the plugin's files say", async () => {
    writePlugin("news", { declaration: "digest" });
    const id = await declaredRow("news", true);
    await setUserEnabled(id, false);

    expect((await listed(id)).disarmReason).toBe("user_disabled");
    expect((await fetched(id)).disarmReason).toBe("user_disabled");
  });

  test("a plugin that is gone from disk reads as removed", async () => {
    const id = await declaredRow("news", false);

    expect((await listed(id)).disarmReason).toBe("plugin_removed");
    expect((await fetched(id)).disarmReason).toBe("plugin_removed");
  });

  test("a plugin carrying the .disabled sentinel reads as disabled", async () => {
    writePlugin("news", { declaration: "digest", disabled: true });
    const id = await declaredRow("news", false);

    expect((await listed(id)).disarmReason).toBe("plugin_disabled");
    expect((await fetched(id)).disarmReason).toBe("plugin_disabled");
  });

  test("a declaration dropped from a plugin that is still installed", async () => {
    writePlugin("news");
    const id = await declaredRow("news", false);

    expect((await listed(id)).disarmReason).toBe("declaration_removed");
    expect((await fetched(id)).disarmReason).toBe("declaration_removed");
  });

  test("a declaration still on disk means the plugin's files turned it off", async () => {
    writePlugin("news", { declaration: "digest" });
    const id = await declaredRow("news", false);

    expect((await listed(id)).disarmReason).toBe("declaration_disabled");
    expect((await fetched(id)).disarmReason).toBe("declaration_disabled");
  });

  test("an armed plugin row has no reason to give", async () => {
    writePlugin("news", { declaration: "digest" });
    const id = await declaredRow("news", true);

    const row = await listed(id);
    expect(row.enabled).toBe(true);
    expect(row.disarmReason).toBeNull();
    expect((await fetched(id)).disarmReason).toBeNull();
  });

  test("a run-to-completion row reads as finished, not paused", async () => {
    writePlugin("news", { declaration: "digest" });
    const id = await declaredRow("news", true);
    latchAsCompleted(id);

    const row = await listed(id);
    expect(row.enabled).toBe(false);
    expect(row.disarmReason).toBeNull();
    expect((await fetched(id)).disarmReason).toBeNull();
  });

  test("a user-created schedule never carries one, off or on", async () => {
    const job = await createSchedule({
      name: "wt-imperative",
      description: "d",
      message: "do the thing",
      mode: "execute",
      enabled: false,
      timezone: null,
      expression: "* * * * *",
      syntax: "cron",
    });

    const row = await listed(job.id);
    expect(row.sourceKey).toBeNull();
    expect(row.enabled).toBe(false);
    expect(row.disarmReason).toBeNull();
    expect((await fetched(job.id)).disarmReason).toBeNull();
  });
});
