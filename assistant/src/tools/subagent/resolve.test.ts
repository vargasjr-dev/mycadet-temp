import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { getDb } from "../../persistence/db-connection.js";
import { migrateCreateSubagentsTable } from "../../persistence/migrations/311-create-subagents-table.js";
import { migrateAddSubagentParentToolUseId } from "../../persistence/migrations/356-add-subagent-parent-tool-use-id.js";
import { migrateAddSubagentBudgetStopReason } from "../../persistence/migrations/377-add-subagent-budget-stop-reason.js";
import { resetTestTables } from "../../persistence/raw-query.js";
import {
  type SubagentRecord,
  upsertSubagentRecord,
} from "../../persistence/subagent-store.js";
import {
  getSubagentManager,
  subagentStateFromRecord,
} from "../../subagent/manager.js";
import { normalizeSubagentLabel } from "../../subagent/types.js";
import type { ToolContext } from "../types.js";
import { resolveSubagentId } from "./resolve.js";

function record(over: Partial<SubagentRecord> = {}): SubagentRecord {
  return {
    id: "s1",
    parentConversationId: "parent-1",
    conversationId: "conv-1",
    label: "research-pricing",
    objective: "Research competitor pricing",
    role: "researcher",
    isFork: false,
    sendResultToUser: true,
    parentToolUseId: null,
    status: "running",
    error: null,
    createdAt: 1000,
    startedAt: 1001,
    completedAt: null,
    inputTokens: 5,
    outputTokens: 7,
    estimatedCost: 0.01,
    ...over,
  };
}

/** Mirrors `MAX_REHYDRATED_TERMINAL_RECORDS` in `subagent/manager.ts`. */

beforeEach(() => {
  // Idempotent; the table may already exist from a prior run.
  migrateCreateSubagentsTable();
  migrateAddSubagentParentToolUseId(getDb());
  migrateAddSubagentBudgetStopReason(getDb());
  resetTestTables("subagents");
});

/** Ids injected into the shared manager, torn down after each test. */
const heldIds: string[] = [];

/**
 * Put a record's state into the shared manager under its label, the shape a
 * subagent has once its conversation is released: metadata only, no live run.
 */
function holdInMemory(rec: SubagentRecord): void {
  const internals = getSubagentManager();
  const recorded = subagentStateFromRecord(rec);
  const status = recorded.status;
  if (
    status !== "pending" &&
    status !== "running" &&
    status !== "awaiting_input" &&
    status !== "completed" &&
    status !== "failed" &&
    status !== "aborted" &&
    status !== "interrupted"
  ) {
    throw new Error("Expected an in-memory subagent status");
  }
  internals["subagents"].set(rec.id, {
    conversation: null,
    state: { ...recorded, status },
    parentSendToClient: () => {},
  });
  internals["labelIndex"].set(
    `${rec.parentConversationId}:${normalizeSubagentLabel(rec.label)}`,
    rec.id,
  );
  if (!internals["parentToChildren"].has(rec.parentConversationId)) {
    internals["parentToChildren"].set(rec.parentConversationId, new Set());
  }
  internals["parentToChildren"].get(rec.parentConversationId)!.add(rec.id);
  heldIds.push(rec.id);
}

function toolContext(conversationId: string): ToolContext {
  return { conversationId, workingDir: "/tmp", trustClass: "guardian" };
}

afterEach(() => {
  const mgr = getSubagentManager();
  for (const id of heldIds.splice(0)) {
    mgr.dispose(id);
  }
});

describe("resolveSubagentId by label", () => {
  test("prefers the newer spawn that only the durable rows still hold", () => {
    // Which runs the manager holds is decided by completion time and by the
    // startup rehydration bound, so an older spawn can be the one left in
    // memory under the label while the newer spawn survives only as a row.
    const spawnedFirst = record({
      id: "spawned-first",
      conversationId: "conv-spawned-first",
      label: "Shared worker",
      status: "completed",
      createdAt: 1000,
      completedAt: 5000,
    });
    const spawnedSecond = record({
      id: "spawned-second",
      conversationId: "conv-spawned-second",
      label: "Shared worker",
      status: "completed",
      createdAt: 2000,
      completedAt: 3000,
    });
    upsertSubagentRecord(spawnedFirst);
    upsertSubagentRecord(spawnedSecond);
    holdInMemory(spawnedFirst);

    expect(
      resolveSubagentId({ label: "Shared worker" }, toolContext("parent-1")),
    ).toBe("spawned-second");
  });

  test("resolves a run held by both sources to that one run", () => {
    const both = record({
      id: "same-run",
      conversationId: "conv-same-run",
      label: "Solo worker",
      status: "completed",
      createdAt: 1000,
      completedAt: 2000,
    });
    upsertSubagentRecord(both);
    holdInMemory(both);

    expect(
      resolveSubagentId({ label: "Solo worker" }, toolContext("parent-1")),
    ).toBe("same-run");
  });

  test("resolves a live label with no durable row yet", () => {
    const fresh = record({
      id: "just-spawned",
      conversationId: "conv-just-spawned",
      label: "Fresh worker",
      status: "running",
      createdAt: 9000,
    });
    holdInMemory(fresh);

    expect(
      resolveSubagentId({ label: "Fresh worker" }, toolContext("parent-1")),
    ).toBe("just-spawned");
  });

  test("breaks a same-millisecond tie by durable insertion order", () => {
    // Both runs persisted, so the live entry was itself a candidate in the
    // durable lookup and its insertion order already decided the tie. Holding
    // the earlier one in memory must not override that.
    const held = record({
      id: "tie-held",
      conversationId: "conv-tie-held",
      label: "Tied worker",
      status: "completed",
      createdAt: 1000,
      completedAt: 5000,
    });
    const laterSpawn = record({
      id: "tie-later-spawn",
      conversationId: "conv-tie-later-spawn",
      label: "Tied worker",
      status: "completed",
      createdAt: 1000,
      completedAt: 3000,
    });
    upsertSubagentRecord(held);
    upsertSubagentRecord(laterSpawn);
    holdInMemory(held);

    expect(
      resolveSubagentId({ label: "Tied worker" }, toolContext("parent-1")),
    ).toBe("tie-later-spawn");
  });

  test("keeps an unpersisted live spawn on a same-millisecond tie", () => {
    // A live entry with no row has not persisted yet, which only a spawn still
    // in flight can be, so it is the later spawn even on a tie.
    const persisted = record({
      id: "tie-persisted",
      conversationId: "conv-tie-persisted",
      label: "Tied worker",
      status: "completed",
      createdAt: 1000,
      completedAt: 3000,
    });
    const inFlight = record({
      id: "tie-in-flight",
      conversationId: "conv-tie-in-flight",
      label: "Tied worker",
      status: "running",
      createdAt: 1000,
    });
    upsertSubagentRecord(persisted);
    holdInMemory(inFlight);

    expect(
      resolveSubagentId({ label: "Tied worker" }, toolContext("parent-1")),
    ).toBe("tie-in-flight");
  });
});
