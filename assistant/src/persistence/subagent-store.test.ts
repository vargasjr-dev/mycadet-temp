import { beforeEach, describe, expect, mock, test } from "bun:test";

import { normalizeSubagentLabel } from "../subagent/types.js";
import { getDb, getSqlite } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { migrateCreateSubagentsTable } from "./migrations/311-create-subagents-table.js";
import { migrateAddSubagentParentToolUseId } from "./migrations/356-add-subagent-parent-tool-use-id.js";
import { migrateAddSubagentBudgetStopReason } from "./migrations/377-add-subagent-budget-stop-reason.js";
import { resetTestTables } from "./raw-query.js";
import {
  countRecentSimilarSpawns,
  deleteAllSubagentRecords,
  deleteSubagentRecordsByParent,
  getSubagentRecordById,
  getSubagentRecordByLabel,
  loadAllSubagentRecords,
  normalizeSpawnObjective,
  type SubagentRecord,
  upsertSubagentRecord,
} from "./subagent-store.js";
/**
 * A conversation's durable subagent rows are purged inside the conversation
 * delete's own transaction. The rows are a child's only durable metadata, so a
 * delete that fails has to leave them addressable: the conversation they
 * describe survives too, intact for a retried delete.
 */

process.env.DISABLE_HTTP_AUTH = "true";

mock.module("../daemon/handlers/conversations.js", () => ({
  cancelGeneration: () => true,
  clearAllConversations: async () => 0,
  resolveMetaSlashCommand: () => null,
  switchConversation: async () => null,
  undoLastMessage: async () => null,
}));

await initializeDb();

// Captured before the mock replaces the export, so the happy path still runs
// the real delete.
const crud = await import("./conversation-crud.js");
const createConversation = crud.createConversation;
const getConversation = crud.getConversation;
const realDeleteConversation = crud.deleteConversation;
const realDeleteConversationGently = crud.deleteConversationGently;

let failNextDelete = false;
mock.module("./conversation-crud.js", () => ({
  ...crud,
  deleteConversation: (id: string) => {
    if (failNextDelete) {
      throw new Error("simulated delete failure");
    }
    return realDeleteConversation(id);
  },
}));

const { ROUTES } =
  await import("../runtime/routes/conversation-management-routes.js");
const deleteRoute = ROUTES.find((r) => r.operationId === "deleteConversation")!;

// Deferred until after the mocks so the manager and its transitive deps load
// against the same module registry the routes above use.
const { SubagentManager } = await import("../subagent/manager.js");

function seedRow(id: string, parentConversationId: string): void {
  const rec: SubagentRecord = {
    id,
    parentConversationId,
    conversationId: `child-conv-${id}`,
    label: id,
    objective: "Do something",
    role: "researcher",
    isFork: false,
    sendResultToUser: null,
    parentToolUseId: null,
    status: "completed",
    error: null,
    createdAt: 1000,
    startedAt: 1001,
    completedAt: 2000,
    inputTokens: 5,
    outputTokens: 7,
    estimatedCost: 0.01,
  };
  upsertSubagentRecord(rec);
}

async function deleteConversationViaRoute(id: string): Promise<unknown> {
  return deleteRoute.handler({
    pathParams: { id },
    body: {},
    headers: {},
  });
}

describe("DELETE /conversations/:id - subagent row purge order", () => {
  beforeEach(() => {
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
    failNextDelete = false;
  });

  test("purges the parent's rows once the delete commits", async () => {
    const conv = createConversation("subagent-parent");
    const other = createConversation("unrelated-parent");
    seedRow("child-a", conv.id);
    seedRow("child-b", conv.id);
    seedRow("child-other", other.id);

    await deleteConversationViaRoute(conv.id);

    expect(getConversation(conv.id)).toBeNull();
    expect(getSubagentRecordById("child-a")).toBeUndefined();
    expect(getSubagentRecordById("child-b")).toBeUndefined();
    expect(getSubagentRecordById("child-other")).toBeDefined();
  });

  test("keeps the rows when the conversation delete throws", async () => {
    const conv = createConversation("failing-parent");
    seedRow("child-kept", conv.id);
    failNextDelete = true;

    await expect(deleteConversationViaRoute(conv.id)).rejects.toThrow(
      "simulated delete failure",
    );

    // The conversation is still there for a retried delete, so its children's
    // only durable metadata has to still be there too.
    expect(getConversation(conv.id)).not.toBeNull();
    expect(getSubagentRecordById("child-kept")).toBeDefined();
  });
});

describe("deleteConversation purges subagent rows transactionally", () => {
  beforeEach(() => {
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
    failNextDelete = false;
  });

  test("the persistence primitive purges the parent's rows on its own", () => {
    const conv = createConversation("primitive-parent");
    const other = createConversation("primitive-unrelated-parent");
    seedRow("child-primitive", conv.id);
    seedRow("child-primitive-other", other.id);

    realDeleteConversation(conv.id);

    expect(getConversation(conv.id)).toBeNull();
    expect(getSubagentRecordById("child-primitive")).toBeUndefined();
    expect(getSubagentRecordById("child-primitive-other")).toBeDefined();
  });

  test("a mid-transaction failure rolls the purge back with the delete", () => {
    const conv = createConversation("rollback-parent");
    seedRow("child-rollback", conv.id);

    // Abort the transaction after it has begun and after the row purge has
    // already run, so only a shared transaction can undo the purge.
    getSqlite().exec(
      "CREATE TRIGGER t_fail BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      expect(() => realDeleteConversation(conv.id)).toThrow();
    } finally {
      getSqlite().exec("DROP TRIGGER t_fail");
    }

    // Both survive, so a retried delete still resolves the conversation and
    // still finds its children's durable metadata.
    expect(getConversation(conv.id)).not.toBeNull();
    expect(getSubagentRecordById("child-rollback")).toBeDefined();

    realDeleteConversation(conv.id);

    expect(getConversation(conv.id)).toBeNull();
    expect(getSubagentRecordById("child-rollback")).toBeUndefined();
  });

  test("a failed row purge takes the conversation delete down with it", () => {
    const conv = createConversation("purge-failure-parent");
    seedRow("child-purge-failure", conv.id);

    // The purge is the failing statement here, so a conversation row that
    // survived would be one whose children's metadata is unreachable.
    getSqlite().exec(
      "CREATE TRIGGER t_purge_fail BEFORE DELETE ON subagents BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      expect(() => realDeleteConversation(conv.id)).toThrow();
    } finally {
      getSqlite().exec("DROP TRIGGER t_purge_fail");
    }

    expect(getConversation(conv.id)).not.toBeNull();
    expect(getSubagentRecordById("child-purge-failure")).toBeDefined();
  });
});

describe("deleteConversationGently purges subagent rows too", () => {
  beforeEach(() => {
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
  });

  test("the gentle path purges the parent's rows", async () => {
    // The memory plugin deletes retrospective forks and orphans through this
    // path. Rows it left behind outlive their parent conversation forever and
    // are rehydrated on every restart.
    const conv = createConversation("gentle-parent");
    const other = createConversation("gentle-unrelated-parent");
    seedRow("child-gentle", conv.id);
    seedRow("child-gentle-other", other.id);

    await realDeleteConversationGently(conv.id);

    expect(getConversation(conv.id)).toBeNull();
    expect(getSubagentRecordById("child-gentle")).toBeUndefined();
    expect(getSubagentRecordById("child-gentle-other")).toBeDefined();
  });
});

describe("route delete leaves the rows to the conversation transaction", () => {
  beforeEach(() => {
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
    failNextDelete = false;
  });

  test("a failed delete keeps the conversation and its rows for a retry", async () => {
    const conv = createConversation("playground-parent");
    const other = createConversation("playground-unrelated-parent");
    seedRow("child-playground", conv.id);
    seedRow("child-playground-other", other.id);

    // Abort the conversation transaction, so an in-memory teardown that
    // deleted the rows eagerly would have committed that delete already.
    getSqlite().exec(
      "CREATE TRIGGER t_pg_fail BEFORE DELETE ON conversations BEGIN SELECT RAISE(ABORT, 'boom'); END",
    );
    try {
      await expect(deleteConversationViaRoute(conv.id)).rejects.toThrow();
    } finally {
      getSqlite().exec("DROP TRIGGER t_pg_fail");
    }

    expect(getConversation(conv.id)).not.toBeNull();
    expect(getSubagentRecordById("child-playground")).toBeDefined();

    await deleteConversationViaRoute(conv.id);

    expect(getConversation(conv.id)).toBeNull();
    expect(getSubagentRecordById("child-playground")).toBeUndefined();
    expect(getSubagentRecordById("child-playground-other")).toBeDefined();
  });
});

describe("clear-all defers subagent-row deletion to the DB wipe", () => {
  beforeEach(() => {
    migrateCreateSubagentsTable();
    migrateAddSubagentParentToolUseId(getDb());
    migrateAddSubagentBudgetStopReason(getDb());
    resetTestTables("subagents");
  });

  test("keepRecords teardown leaves the rows for the ordered DB wipe", () => {
    // clear-all tears the manager down in memory first, then `clearAll()` wipes
    // the DB in retry-safe order (conversations, then subagents). If the
    // in-memory teardown deleted the rows eagerly, a `clearAll()` that threw
    // would strand conversations with no subagent metadata, so the teardown
    // must leave the rows for the ordered wipe.
    seedRow("child-a", "parent-1");
    seedRow("child-b", "parent-1");
    seedRow("child-c", "parent-2");

    const manager = new SubagentManager();
    manager.disposeAllForAllParents({ keepRecords: true });

    // The in-memory teardown has run, but no DB wipe has followed, so every
    // durable row is still addressable.
    expect(loadAllSubagentRecords()).toHaveLength(3);
    expect(getSubagentRecordById("child-a")).toBeDefined();
    expect(getSubagentRecordById("child-b")).toBeDefined();
    expect(getSubagentRecordById("child-c")).toBeDefined();
  });

  test("the deferred DB wipe still removes the rows", () => {
    // Happy path: once the teardown has kept the rows, the `clearAll()` DB wipe
    // (its `DELETE FROM subagents`) is what actually clears them.
    seedRow("child-a", "parent-1");

    const manager = new SubagentManager();
    manager.disposeAllForAllParents({ keepRecords: true });
    expect(loadAllSubagentRecords()).toHaveLength(1);

    deleteAllSubagentRecords();
    expect(loadAllSubagentRecords()).toHaveLength(0);
  });
});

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

describe("subagent-store", () => {
  test("round-trips a record, mapping booleans and nullable fields", () => {
    upsertSubagentRecord(
      record({
        isFork: true,
        sendResultToUser: null,
        error: null,
        parentToolUseId: "toolu-abc",
      }),
    );

    const rows = loadAllSubagentRecords();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "s1",
      isFork: true,
      sendResultToUser: null,
      parentToolUseId: "toolu-abc",
      role: "researcher",
      status: "running",
      inputTokens: 5,
    });
  });

  test("a spawn with no anchoring tool call stores a null parentToolUseId", () => {
    upsertSubagentRecord(record({ parentToolUseId: null }));

    expect(loadAllSubagentRecords()[0].parentToolUseId).toBeNull();
  });

  test("upsert refreshes mutable lifecycle fields on conflict", () => {
    upsertSubagentRecord(record({ status: "running" }));
    upsertSubagentRecord(
      record({ status: "completed", completedAt: 2000, outputTokens: 99 }),
    );

    const rows = loadAllSubagentRecords();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("completed");
    expect(rows[0].completedAt).toBe(2000);
    expect(rows[0].outputTokens).toBe(99);
  });

  test("a label matches case-insensitively past ASCII", () => {
    // SQLite's `lower()` folds ASCII only, so a SQL predicate misses a label
    // the manager's Unicode-aware index matches, and the durable path would
    // stop answering the moment the in-memory entry is gone.
    upsertSubagentRecord(
      record({
        id: "accented",
        conversationId: "conv-accented",
        label: "ÉTAPE",
      }),
    );

    expect(
      getSubagentRecordByLabel("parent-1", normalizeSubagentLabel("étape"))?.id,
    ).toBe("accented");
    expect(
      getSubagentRecordByLabel("parent-1", normalizeSubagentLabel("  Étape "))
        ?.id,
    ).toBe("accented");
  });

  test("delete by parent removes only that parent's records", () => {
    upsertSubagentRecord(record());
    upsertSubagentRecord(
      record({ id: "s2", parentConversationId: "parent-2", label: "other" }),
    );

    deleteSubagentRecordsByParent("parent-1");

    expect(loadAllSubagentRecords().map((r) => r.id)).toEqual(["s2"]);
  });
});

describe("recent similar spawn tallies", () => {
  const OBJECTIVE = "Audit the billing pipeline for drift";

  /** A completed row for `OBJECTIVE`, spelled however the caller wants it. */
  function spawn(
    id: string,
    over: Partial<SubagentRecord> = {},
  ): SubagentRecord {
    return record({
      id,
      conversationId: `conv-${id}`,
      objective: OBJECTIVE,
      status: "completed",
      createdAt: Date.now(),
      completedAt: Date.now(),
      estimatedCost: 0.5,
      ...over,
    });
  }

  function tally(parentConversationId = "parent-1") {
    return countRecentSimilarSpawns({
      parentConversationId,
      normalizedObjective: normalizeSpawnObjective(OBJECTIVE),
      sinceMs: Date.now() - 24 * 60 * 60 * 1000,
    });
  }

  test("normalization folds case and whitespace over the whole objective", () => {
    expect(normalizeSpawnObjective("  Audit   the\nBILLING pipeline ")).toBe(
      "audit the billing pipeline",
    );
    expect(normalizeSpawnObjective("x".repeat(200))).toHaveLength(200);
  });

  test("counts both scopes and sums their cost", () => {
    upsertSubagentRecord(spawn("a"));
    upsertSubagentRecord(
      spawn("b", { objective: "  AUDIT the Billing\tpipeline for drift  " }),
    );
    upsertSubagentRecord(spawn("c", { parentConversationId: "parent-2" }));

    expect(tally()).toEqual({
      conversation: {
        count: 2,
        estimatedCost: 1,
        inFlight: 0,
        budgetStopped: 0,
        budgetStoppedCost: 0,
      },
      assistant: {
        count: 3,
        estimatedCost: 1.5,
        inFlight: 0,
        budgetStopped: 0,
        budgetStoppedCost: 0,
      },
    });
  });

  test("budget-stopped runs are counted apart from completions", () => {
    // `aborted` normally reads as a dead end whose retry is the right move. A
    // budget stop is the opposite: the run burned its whole allowance, and
    // spawning it again burns it again, so it has to be visible to the guard.
    upsertSubagentRecord(
      spawn("a", {
        status: "aborted",
        budgetStopReason: "used its full budget of 2 tool calls",
      }),
    );
    upsertSubagentRecord(
      spawn("b", {
        status: "aborted",
        budgetStopReason: "ran past its time limit",
      }),
    );

    const t = tally().conversation;
    expect(t.budgetStopped).toBe(2);
    expect(t.budgetStoppedCost).toBeCloseTo(1);
    // Not readable work: nothing completed, and nothing is still running.
    expect(t.count).toBe(0);
    expect(t.inFlight).toBe(0);
  });

  test("a plain abort stays a dead end the guard ignores", () => {
    // A run the user cancelled left no answer either, but retrying it is the
    // right move, so it must not be counted.
    upsertSubagentRecord(spawn("a", { status: "aborted" }));
    upsertSubagentRecord(spawn("b", { status: "failed" }));

    const t = tally().conversation;
    expect(t.budgetStopped).toBe(0);
    expect(t.count).toBe(0);
    expect(t.inFlight).toBe(0);
  });

  test("a genuinely different objective is not a match", () => {
    upsertSubagentRecord(spawn("a"));
    upsertSubagentRecord(
      spawn("b", { objective: "Audit the payouts pipeline for drift" }),
    );

    expect(tally().conversation.count).toBe(1);
  });

  test("a shared boilerplate prefix does not fold distinct objectives together", () => {
    const preamble =
      "Follow the audit checklist to the letter and report ".repeat(3);
    upsertSubagentRecord(
      spawn("a", { objective: `${preamble} on the billing service` }),
    );
    upsertSubagentRecord(
      spawn("b", { objective: `${preamble} on the payouts service` }),
    );

    const forBilling = countRecentSimilarSpawns({
      parentConversationId: "parent-1",
      normalizedObjective: normalizeSpawnObjective(
        `${preamble} on the billing service`,
      ),
      sinceMs: Date.now() - 24 * 60 * 60 * 1000,
    });

    expect(forBilling.conversation.count).toBe(1);
  });

  test("the same objective still matches however long its preamble", () => {
    const objective = `${"e".repeat(200)} tail`;
    upsertSubagentRecord(spawn("a", { objective }));
    upsertSubagentRecord(spawn("b", { objective: `  ${objective}  ` }));

    expect(
      countRecentSimilarSpawns({
        parentConversationId: "parent-1",
        normalizedObjective: normalizeSpawnObjective(objective),
        sinceMs: Date.now() - 24 * 60 * 60 * 1000,
      }).conversation.count,
    ).toBe(2);
  });

  test("spawns older than the cutoff are left out", () => {
    upsertSubagentRecord(spawn("fresh"));
    upsertSubagentRecord(
      spawn("stale", { createdAt: Date.now() - 90_000_000 }),
    );

    expect(tally().assistant.count).toBe(1);
  });

  test("every role counts, advisor consults included", () => {
    // A consult is a background child on a premium profile, so a standing
    // re-ask of one brief is exactly the spend the guard exists to surface.
    upsertSubagentRecord(spawn("built", { role: "builder" }));
    upsertSubagentRecord(spawn("read", { role: "researcher" }));
    upsertSubagentRecord(spawn("consult", { role: "advisor" }));
    upsertSubagentRecord(
      spawn("consult-running", { role: "advisor", status: "running" }),
    );

    expect(tally().assistant.count).toBe(3);
    expect(tally().assistant.inFlight).toBe(1);
  });

  test("runs that ended without an answer are left out of both scopes", () => {
    upsertSubagentRecord(spawn("done"));
    for (const status of ["failed", "aborted", "interrupted"]) {
      upsertSubagentRecord(
        spawn(`ended-${status}`, { status, completedAt: Date.now() }),
      );
    }

    expect(tally()).toEqual({
      conversation: {
        count: 1,
        estimatedCost: 0.5,
        inFlight: 0,
        budgetStopped: 0,
        budgetStoppedCost: 0,
      },
      assistant: {
        count: 1,
        estimatedCost: 0.5,
        inFlight: 0,
        budgetStopped: 0,
        budgetStoppedCost: 0,
      },
    });
  });

  test("runs still under way are tallied apart from completed ones", () => {
    // The burst shape the loop guard exists for: copies fired faster than any
    // of them can finish are invisible to a completed-only count.
    upsertSubagentRecord(spawn("done"));
    upsertSubagentRecord(spawn("running", { status: "running" }));
    upsertSubagentRecord(spawn("queued", { status: "pending" }));
    upsertSubagentRecord(spawn("asking", { status: "awaiting_input" }));
    upsertSubagentRecord(
      spawn("running-elsewhere", {
        status: "running",
        parentConversationId: "parent-2",
      }),
    );

    expect(tally()).toEqual({
      // An unfinished run has no cost recorded yet, so it adds nothing to the
      // completed tally's spend.
      conversation: {
        count: 1,
        estimatedCost: 0.5,
        inFlight: 3,
        budgetStopped: 0,
        budgetStoppedCost: 0,
      },
      assistant: {
        count: 1,
        estimatedCost: 0.5,
        inFlight: 4,
        budgetStopped: 0,
        budgetStoppedCost: 0,
      },
    });
  });
});
