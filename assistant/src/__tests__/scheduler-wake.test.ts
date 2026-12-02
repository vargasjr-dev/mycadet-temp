import type { SQLQueryBindings } from "bun:sqlite";
import { beforeEach, describe, expect, mock, test } from "bun:test";

const mockWakeAgentForOpportunity = mock(
  (_opts?: {
    cronRunId?: string;
  }): Promise<{
    invoked: boolean;
    producedToolCalls: boolean;
    reason?: string;
  }> => Promise.resolve({ invoked: true, producedToolCalls: false }),
);
mock.module("../runtime/agent-wake.js", () => ({
  hasPendingAgentWake: () => false,
  wakeAgentForOpportunity: mockWakeAgentForOpportunity,
}));

const mockProcessMessage = mock((..._args: unknown[]) => Promise.resolve());
mock.module("../daemon/process-message.js", () => ({
  processMessage: mockProcessMessage,
}));

import { INTERNAL_GUARDIAN_TRUST_CONTEXT } from "../daemon/trust-context.js";
import {
  createConversation,
  setConversationOriginChannelIfUnset,
} from "../persistence/conversation-crud.js";
import { getDb, getSqlite } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { resolveDefaultScheduleInferenceProfile } from "../schedule/inference-profile.js";
import {
  createOwnerDeferredWake,
  createSchedule,
  getSchedule,
  getScheduleRuns,
  updateSchedule,
} from "../schedule/schedule-store.js";
import { runDueSchedulesOnce } from "../schedule/scheduler.js";

await initializeDb();

/** Force a schedule to be due by setting next_run_at in the past. */
function forceScheduleDue(scheduleId: string): void {
  getSqlite().run("UPDATE cron_jobs SET next_run_at = ? WHERE id = ?", [
    Date.now() - 1000,
    scheduleId,
  ]);
}

describe("scheduler wake mode", () => {
  beforeEach(() => {
    const db = getDb();
    db.run("DELETE FROM cron_runs");
    db.run("DELETE FROM cron_jobs");
    db.run("DELETE FROM task_runs");
    db.run("DELETE FROM tasks");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
    mockWakeAgentForOpportunity.mockClear();
    mockProcessMessage.mockClear();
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
    mockWakeAgentForOpportunity.mockRejectedValueOnce(new Error("Wake failed"));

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
    db.run("DELETE FROM cron_runs");
    db.run("DELETE FROM cron_jobs");
    db.run("DELETE FROM messages");
    db.run("DELETE FROM conversations");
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
