import { describe, expect, test } from "bun:test";

import { z } from "zod";

import {
  beyondCapOtherParent,
  beyondCapParent,
  findTool,
  injectSubagent,
  makeContext,
  reusedLabel,
  seedBeyondCap,
  terminalRecord,
} from "../../__tests__/helpers/subagent-tools.js";
import { upsertSubagentRecord } from "../../persistence/subagent-store.js";
import { getSubagentManager } from "../../subagent/manager.js";
import { executeSubagentStatus } from "./status.js";

test("status tool has correct definition", () => {
  const def = findTool("subagent_status");
  expect(def).toBeDefined();
  expect(def.input_schema.required).toEqual([]);
  expect(def.input_schema.properties.label).toBeDefined();
});

test("status returns empty when no subagents", async () => {
  const result = await executeSubagentStatus(
    {},
    makeContext("nonexistent-session"),
  );
  expect(result.isError).toBe(false);
  expect(result.content).toContain("No subagents found");
});

test("status returns error for unknown subagent_id", async () => {
  const result = await executeSubagentStatus(
    { subagent_id: "nonexistent-id" },
    makeContext("sess-1"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain("No subagent found");
});

describe("Subagent tool ownership validation", () => {
  const ownerConversation = "owner-sess";
  const otherConversation = "other-sess";
  const subagentId = "owned-sub-1";

  const manager = getSubagentManager();
  injectSubagent(manager, subagentId, ownerConversation);

  test("status rejects non-owner conversation", async () => {
    const result = await executeSubagentStatus(
      { subagent_id: subagentId },
      makeContext(otherConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No subagent found");
  });

  test("status succeeds for owner conversation", async () => {
    const result = await executeSubagentStatus(
      { subagent_id: subagentId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
  });
});

describe("Label-based subagent lookup", () => {
  const parentConversation = "label-test-sess";
  const subagentId = "label-sub-1";

  // Inject a subagent with a specific label for the test suite.
  const manager = getSubagentManager();
  injectSubagent(manager, subagentId, parentConversation, "running", {
    config: {
      id: subagentId,
      parentConversationId: parentConversation,
      label: "Research task",
      objective: "research something",
    },
  });

  test("subagent_status with label returns status", async () => {
    const result = await executeSubagentStatus(
      { label: "Research task" },
      makeContext(parentConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe(subagentId);
    expect(parsed.label).toBe("Research task");
    expect(parsed.status).toBe("running");
  });

  test("subagent_status with lowercase label (case-insensitive)", async () => {
    const result = await executeSubagentStatus(
      { label: "research task" },
      makeContext(parentConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe(subagentId);
  });

  test("subagent_status with nonexistent label returns error", async () => {
    const result = await executeSubagentStatus(
      { label: "nonexistent" },
      makeContext(parentConversation),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No subagent found");
  });
});

test("status rejects a non-string subagent_id", async () => {
  const result = await executeSubagentStatus(
    { subagent_id: 42 },
    makeContext("sess-schema"),
  );
  expect(result.isError).toBe(true);
  expect(result.content).toContain('Invalid input for tool "subagent_status"');
});

describe("Subagent tools past the startup rehydration bound", () => {
  const manager = seedBeyondCap();
  test("the rehydration really left the older runs out of memory", () => {
    expect(manager.getState("reused-cap-new")).toBeUndefined();
    expect(manager.getState("reused-cap-old")).toBeUndefined();
    expect(manager.getByLabel(reusedLabel, beyondCapParent)).toBeUndefined();
  });

  test("status answers for a subagent the bound left in the table", async () => {
    const result = await executeSubagentStatus(
      { subagent_id: "reused-cap-new" },
      makeContext(beyondCapParent),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe("reused-cap-new");
    expect(parsed.label).toBe(reusedLabel);
    expect(parsed.status).toBe("completed");
    expect(parsed.usage).toEqual({
      inputTokens: 11,
      outputTokens: 22,
      estimatedCost: 0.33,
    });
  });

  test("status still rejects another conversation asking for it", async () => {
    const result = await executeSubagentStatus(
      { subagent_id: "reused-cap-new" },
      makeContext(beyondCapOtherParent),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No subagent found");
  });

  test("a label past the bound resolves durably to the newest run", async () => {
    const result = await executeSubagentStatus(
      { label: reusedLabel },
      makeContext(beyondCapParent),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content).subagentId).toBe("reused-cap-new");
  });

  test("a label past the bound matches case- and space-insensitively", async () => {
    const result = await executeSubagentStatus(
      { label: `  ${reusedLabel.toUpperCase()}  ` },
      makeContext(beyondCapParent),
    );
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content).subagentId).toBe("reused-cap-new");
  });

  test("a label past the bound stays scoped to the parent that spawned it", async () => {
    const result = await executeSubagentStatus(
      { label: reusedLabel },
      makeContext(beyondCapOtherParent),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("No subagent found");
  });
});

// ── Status detail responses ─────────────────────────────────────────

describe("Subagent status detail responses", () => {
  const ownerConversation = "status-owner-sess";

  test("individual status returns full detail fields", async () => {
    const manager = getSubagentManager();
    const subagentId = "status-detail-1";
    const now = Date.now();
    injectSubagent(manager, subagentId, ownerConversation, "running", {
      config: {
        id: subagentId,
        parentConversationId: ownerConversation,
        label: "Detail test",
        objective: "test obj",
      },
      createdAt: now,
      startedAt: now + 10,
      usage: { inputTokens: 500, outputTokens: 200, estimatedCost: 0.01 },
    });

    const result = await executeSubagentStatus(
      { subagent_id: subagentId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.subagentId).toBe(subagentId);
    expect(parsed.label).toBe("Detail test");
    expect(parsed.status).toBe("running");
    expect(parsed.createdAt).toBe(now);
    expect(parsed.startedAt).toBe(now + 10);
    expect(parsed.usage.inputTokens).toBe(500);
    expect(parsed.usage.outputTokens).toBe(200);
  });

  test("list status returns summary of all children", async () => {
    const manager = getSubagentManager();
    const listConversation = "status-list-sess";
    injectSubagent(manager, "list-sub-1", listConversation, "running");
    injectSubagent(manager, "list-sub-2", listConversation, "completed");

    const result = await executeSubagentStatus(
      {},
      makeContext(listConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(2);
    const ids = parsed.map((s: { subagentId: string }) => s.subagentId);
    expect(ids).toContain("list-sub-1");
    expect(ids).toContain("list-sub-2");
  });

  test("individual status includes error field for failed subagent", async () => {
    const manager = getSubagentManager();
    const failedId = "status-failed-1";
    injectSubagent(manager, failedId, ownerConversation, "failed", {
      error: "Rate limit exceeded",
    });

    const result = await executeSubagentStatus(
      { subagent_id: failedId },
      makeContext(ownerConversation),
    );
    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.status).toBe("failed");
    expect(parsed.error).toBe("Rate limit exceeded");
  });
});

// ── List-all merges live children with durable rows ─────────────────

describe("subagent_status list-all past the in-memory window", () => {
  const mergeParent = "list-merge-parent";

  // A run the retention sweep evicted from memory while keeping its row, plus
  // a stale row for a subagent the manager still holds live.
  upsertSubagentRecord(
    terminalRecord({
      id: "list-merge-swept",
      parentConversationId: mergeParent,
      conversationId: "conv-list-merge-swept",
      label: "Swept worker",
      createdAt: 1_000,
      completedAt: 2_000,
    }),
  );
  upsertSubagentRecord(
    terminalRecord({
      id: "list-merge-live",
      parentConversationId: mergeParent,
      conversationId: "conv-list-merge-live",
      label: "Live worker",
      createdAt: 3_000,
      completedAt: 4_000,
    }),
  );

  const listMergeManager = getSubagentManager();
  injectSubagent(listMergeManager, "list-merge-live", mergeParent, "running");

  function listedSubagents(content: string) {
    return z
      .array(z.looseObject({ subagentId: z.string(), status: z.string() }))
      .parse(JSON.parse(content));
  }

  test("lists a swept subagent alongside the live one", async () => {
    const result = await executeSubagentStatus({}, makeContext(mergeParent));
    expect(result.isError).toBe(false);
    expect(
      listedSubagents(result.content)
        .map((s) => s.subagentId)
        .sort(),
    ).toEqual(["list-merge-live", "list-merge-swept"]);
  });

  test("prefers live state over the row, and settles a row-only entry", async () => {
    const result = await executeSubagentStatus({}, makeContext(mergeParent));
    const listed = listedSubagents(result.content);

    // The row says `completed`; the manager is still running it.
    expect(listed.find((s) => s.subagentId === "list-merge-live")?.status).toBe(
      "running",
    );
    expect(
      listed.find((s) => s.subagentId === "list-merge-swept")?.status,
    ).toBe("completed");
  });
});

// ── List-all bounds the merged set ──────────────────────────────────

/** Mirrors `MAX_LISTED_TERMINAL_RECORDS` in `tools/subagent/status.ts`. */
const LISTED_TERMINAL_CAP = 20;

describe("subagent_status list-all bounds the terminal entries", () => {
  const boundParent = "list-bound-parent";

  // A restart rehydrates far more terminal children than this path reports, so
  // the bound has to hold over the merged set, not just the durable query.
  for (let i = 0; i < 25; i++) {
    injectSubagent(
      getSubagentManager(),
      `list-bound-done-${String(i).padStart(2, "0")}`,
      boundParent,
      "completed",
      { createdAt: 1_000 + i, completedAt: 10_000 + i },
    );
  }
  // The oldest child of the parent, which the recency cap must not reach.
  injectSubagent(
    getSubagentManager(),
    "list-bound-active",
    boundParent,
    "running",
    {
      createdAt: 1,
    },
  );

  function listedIds(content: string): string[] {
    return z
      .array(z.looseObject({ subagentId: z.string() }))
      .parse(JSON.parse(content))
      .map((s) => s.subagentId);
  }

  test("reports only the most recently settled terminal children", async () => {
    const result = await executeSubagentStatus({}, makeContext(boundParent));
    expect(result.isError).toBe(false);

    expect(
      listedIds(result.content)
        .filter((id) => id !== "list-bound-active")
        .sort(),
    ).toEqual(
      Array.from(
        { length: LISTED_TERMINAL_CAP },
        (_, i) => `list-bound-done-${String(i + 5).padStart(2, "0")}`,
      ).sort(),
    );
  });

  test("never caps out an active child, however old", async () => {
    const result = await executeSubagentStatus({}, makeContext(boundParent));
    const ids = listedIds(result.content);

    expect(ids).toContain("list-bound-active");
    expect(ids).toHaveLength(LISTED_TERMINAL_CAP + 1);
  });
});

// ── Label collision & dispose guard ─────────────────────────────────

describe("Label collision and dispose guard", () => {
  test("disposing second subagent with same label keeps first reachable by label", () => {
    const manager = getSubagentManager();
    const parentConversation = "label-collision-sess";
    const firstId = "collision-sub-1";
    const secondId = "collision-sub-2";
    const sharedLabel = "Shared Worker";

    // Inject two subagents with the same label — second overwrites label index.
    injectSubagent(manager, firstId, parentConversation, "running", {
      config: {
        id: firstId,
        parentConversationId: parentConversation,
        label: sharedLabel,
        objective: "first task",
      },
    });
    injectSubagent(manager, secondId, parentConversation, "completed", {
      config: {
        id: secondId,
        parentConversationId: parentConversation,
        label: sharedLabel,
        objective: "second task",
      },
    });

    // Label should currently resolve to the second subagent.
    expect(manager.getByLabel(sharedLabel, parentConversation)?.config.id).toBe(
      secondId,
    );

    // Dispose the FIRST subagent — its label was already overwritten,
    // so the label index entry (pointing to second) must survive.
    manager.dispose(firstId);

    const afterDispose = manager.getByLabel(sharedLabel, parentConversation);
    expect(afterDispose).toBeDefined();
    expect(afterDispose!.config.id).toBe(secondId);

    // The second subagent should still be directly accessible too.
    expect(manager.getState(secondId)).toBeDefined();
    // And the first should be gone.
    expect(manager.getState(firstId)).toBeUndefined();
  });
});
