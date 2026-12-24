/**
 * Tests for `resolveConversationLineage`: a conversation plus every subagent
 * ancestor above it, nearest first, bounded by a depth cap and a visited set.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { useTestDatabases } from "../__tests__/helpers/test-database.js";
import { getSqlite } from "../persistence/db-connection.js";

const registry = useConversationRegistry();

const open = useTestDatabases();
function seedParent(id: string, parent: string) {
  getSqlite().run(
    "INSERT INTO conversations (id,parent_conversation_id) VALUES (?,?)",
    [id, parent],
  );
}

const { MAX_LINEAGE_DEPTH, resolveConversationLineage } =
  await import("./conversation-lineage.js");

describe("resolveConversationLineage", () => {
  beforeEach(() => {
    open("main").exec(
      "CREATE TABLE conversations (id TEXT PRIMARY KEY,parent_conversation_id TEXT)",
    );
  });

  test("a plain conversation is its own lineage", () => {
    registry.register("conv-a");

    expect(resolveConversationLineage("conv-a")).toEqual(["conv-a"]);
  });

  test("one fork level reaches the spawner", () => {
    registry.register("conv-child", { parentConversationId: "conv-parent" });
    registry.register("conv-parent");

    expect(resolveConversationLineage("conv-child")).toEqual([
      "conv-child",
      "conv-parent",
    ]);
  });

  test("two fork levels are ordered nearest first", () => {
    registry.register("conv-child", { parentConversationId: "conv-mid" });
    registry.register("conv-mid", { parentConversationId: "conv-root" });
    registry.register("conv-root");

    expect(resolveConversationLineage("conv-child")).toEqual([
      "conv-child",
      "conv-mid",
      "conv-root",
    ]);
  });

  test("a background subagent id reaches its user-visible parent", () => {
    // The live-voice duplex continuation: the seed id is registered only in
    // the subagent index, never in the eviction-managed top-level store.
    registry.registerSubagent("conv-subagent", {
      parentConversationId: "conv-visible",
    });
    registry.register("conv-visible");

    expect(resolveConversationLineage("conv-subagent")).toEqual([
      "conv-subagent",
      "conv-visible",
    ]);
  });

  test("nested subagents walk out of the subagent index into the store", () => {
    registry.registerSubagent("conv-inner", {
      parentConversationId: "conv-outer",
    });
    registry.registerSubagent("conv-outer", {
      parentConversationId: "conv-visible",
    });
    registry.register("conv-visible");

    expect(resolveConversationLineage("conv-inner")).toEqual([
      "conv-inner",
      "conv-outer",
      "conv-visible",
    ]);
  });

  test("a conversation resident nowhere and unparented in the database is its own lineage", () => {
    expect(resolveConversationLineage("conv-gone")).toEqual(["conv-gone"]);
  });

  test("a non-resident ancestor with no durable parentage ends the walk", () => {
    registry.register("conv-child", { parentConversationId: "conv-evicted" });

    expect(resolveConversationLineage("conv-child")).toEqual([
      "conv-child",
      "conv-evicted",
    ]);
  });

  // ── Durable parentage ─────────────────────────────────────────────────────
  // The subagent index entry is dropped as soon as a run goes terminal and
  // idle top-level conversations are evicted, so an artifact linked after
  // either point must still reach the user-visible thread.

  test("a seed dropped from the subagent index still reaches its parent", () => {
    seedParent("conv-terminal-subagent", "conv-visible");
    registry.register("conv-visible");

    expect(resolveConversationLineage("conv-terminal-subagent")).toEqual([
      "conv-terminal-subagent",
      "conv-visible",
    ]);
  });

  test("an ancestor resident only in the database is reached", () => {
    registry.registerSubagent("conv-inner", {
      parentConversationId: "conv-outer",
    });
    seedParent("conv-outer", "conv-visible");

    expect(resolveConversationLineage("conv-inner")).toEqual([
      "conv-inner",
      "conv-outer",
      "conv-visible",
    ]);
  });

  test("the resident record wins over the durable column", () => {
    registry.registerSubagent("conv-fork", {
      parentConversationId: "conv-resident-parent",
    });
    seedParent("conv-fork", "conv-stale-parent");
    registry.register("conv-resident-parent");

    expect(resolveConversationLineage("conv-fork")).toEqual([
      "conv-fork",
      "conv-resident-parent",
    ]);
  });

  test("a failing durable read degrades to the chain resolved so far", () => {
    registry.registerSubagent("conv-inner", {
      parentConversationId: "conv-outer",
    });
    getSqlite().exec("DROP TABLE conversations");

    expect(() => resolveConversationLineage("conv-inner")).not.toThrow();
    expect(resolveConversationLineage("conv-inner")).toEqual([
      "conv-inner",
      "conv-outer",
    ]);
  });

  test("a cycle spanning the durable column terminates", () => {
    seedParent("conv-a", "conv-b");
    seedParent("conv-b", "conv-a");

    expect(resolveConversationLineage("conv-a")).toEqual(["conv-a", "conv-b"]);
  });

  test("a durable chain longer than the depth cap is truncated at the cap", () => {
    const chain = Array.from(
      { length: MAX_LINEAGE_DEPTH + 5 },
      (_, i) => `conv-durable-${i}`,
    );
    for (const [i, id] of chain.entries()) {
      const parent = chain[i + 1];
      if (parent) {
        seedParent(id, parent);
      }
    }

    expect(resolveConversationLineage(chain[0]!)).toEqual(
      chain.slice(0, MAX_LINEAGE_DEPTH),
    );
  });

  test("a self-referential parent does not loop forever", () => {
    registry.register("conv-self", { parentConversationId: "conv-self" });

    expect(resolveConversationLineage("conv-self")).toEqual(["conv-self"]);
  });

  test("a cycle between two conversations terminates", () => {
    registry.register("conv-a", { parentConversationId: "conv-b" });
    registry.register("conv-b", { parentConversationId: "conv-a" });

    expect(resolveConversationLineage("conv-a")).toEqual(["conv-a", "conv-b"]);
  });

  test("a chain longer than the depth cap is truncated at the cap", () => {
    const chain = Array.from(
      { length: MAX_LINEAGE_DEPTH + 5 },
      (_, i) => `conv-${i}`,
    );
    for (const [i, id] of chain.entries()) {
      registry.register(id, { parentConversationId: chain[i + 1] });
    }

    expect(resolveConversationLineage(chain[0]!)).toEqual(
      chain.slice(0, MAX_LINEAGE_DEPTH),
    );
  });
});
