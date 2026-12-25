/**
 * Scheduler gate for tool-backed schedules while the MCP surface is not ready.
 *
 * A due execute schedule must not record success while worker MCP
 * initialization is still incomplete. Once ready, the expected MCP tool
 * has to be present in the registry the turn would use.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { useAnthropicRequests } from "../__tests__/helpers/anthropic-requests.js";
import { useCompletedMigrations } from "../__tests__/helpers/completed-migrations.js";
import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import {
  clearSignals,
  recordedSignals,
} from "../__tests__/helpers/notifications.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { RiskLevel } from "../tools/tool-types.js";
import { createSchedule } from "./schedule-store.js";
import {
  markScheduleToolSurfaceStarting,
  resetScheduleToolSurfaceReadinessForTests,
} from "./tool-surface-readiness.js";

const processedPrompts: string[] = [];

const { runDueSchedulesOnce } = await import("./scheduler.js");
const {
  __resetRegistryForTesting,
  getTool,
  getMcpToolDefinitions,
  registerMcpTools,
} = await import("../tools/registry.js");

useCompletedMigrations();
beforeEach(() =>
  seedHistory("initial", [
    { id: crypto.randomUUID(), role: "user", content: "hello" },
  ]),
);
const serve = useAnthropicRequests("mainAgent");
beforeEach(() =>
  serve(({ body }) => {
    processedPrompts.push(JSON.stringify(body));
    capturedMcpTools = getMcpToolDefinitions().map((tool) => tool.name);
    return [{ type: "text", text: "Done." }];
  }),
);
await initializeDb();

let capturedMcpTools: string[] = [];

afterEach(() => {
  resetScheduleToolSurfaceReadinessForTests();
  processedPrompts.length = 0;
  capturedMcpTools = [];
  clearSignals();
  __resetRegistryForTesting();
  const db = getDb();
  db.run("DELETE FROM cron_runs");
  db.run("DELETE FROM cron_jobs");
});

describe("automatic schedule MCP readiness", () => {
  test("defers a due execute schedule while MCP is still starting", async () => {
    markScheduleToolSurfaceStarting(8);
    const job = await createSchedule({
      name: "Friday tagging",
      cronExpression: "* * * * *",
      message: "Tag new Reader documents",
      mode: "execute",
    });
    getSqlite().run("UPDATE cron_jobs SET next_run_at = ?", [
      Date.now() - 1000,
    ]);

    const result = await runDueSchedulesOnce();

    expect(result.claimed).toBe(1);
    expect(result.skipped).toBe(1);
    expect(result.completed).toBe(0);
    expect(processedPrompts).toEqual([]);
    const runs = getSqlite()
      .query<
        { status: string },
        [string]
      >("SELECT status FROM cron_runs WHERE job_id = ?")
      .all(job.id);
    expect(runs).toEqual([]);
    const row = getSqlite()
      .query<
        { status: string; enabled: number },
        [string]
      >("SELECT status, enabled FROM cron_jobs WHERE id = ?")
      .get(job.id)!;
    expect(row.status).toBe("active");
    expect(row.enabled).toBe(1);
  });

  test("still fires notify and script schedules while MCP is starting", async () => {
    markScheduleToolSurfaceStarting(8);
    await createSchedule({
      name: "Ping",
      cronExpression: "* * * * *",
      message: "ping",
      mode: "notify",
    });
    await createSchedule({
      name: "Script",
      cronExpression: "* * * * *",
      message: "run script",
      mode: "script",
      script: "true",
    });
    getSqlite().run("UPDATE cron_jobs SET next_run_at = ?", [
      Date.now() - 1000,
    ]);

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(2);
    expect(recordedSignals("schedule.notify")).toHaveLength(1);
  });

  test("an automatic execute run sees the registered MCP tool once ready", async () => {
    registerMcpTools("reader", [
      {
        name: "mcp__reader__list_documents",
        description: "List documents",
        defaultRiskLevel: RiskLevel.Low,
        executionTarget: "sandbox",
        input_schema: { type: "object", properties: {}, required: [] },
        category: "",
        async execute() {
          return { content: "ok", isError: false };
        },
      },
    ]);
    resetScheduleToolSurfaceReadinessForTests();

    await createSchedule({
      name: "Saturday digest",
      cronExpression: "* * * * *",
      message: "Build the Reader digest",
      mode: "execute",
    });
    getSqlite().run("UPDATE cron_jobs SET next_run_at = ?", [
      Date.now() - 1000,
    ]);

    const result = await runDueSchedulesOnce();

    expect(result.completed).toBe(1);
    expect(processedPrompts).toHaveLength(1);
    expect(processedPrompts[0]).toContain("Build the Reader digest");
    expect(capturedMcpTools).toContain("mcp__reader__list_documents");
    expect(getTool("mcp__reader__list_documents")).toBeDefined();
  });
});
