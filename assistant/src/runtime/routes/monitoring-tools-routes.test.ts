import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

import { resetDbForTesting } from "../../__tests__/db-test-helpers.js";
import { getSqlite } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { BadRequestError } from "./errors.js";
import {
  monitoringToolsResponseSchema,
  ROUTES,
} from "./monitoring-tools-routes.js";

const NOW = 1_800_000_000_000;

function monitoringTools() {
  const route = ROUTES.find((r) => r.operationId === "monitoring_tools");
  if (!route) {
    throw new Error("no monitoring_tools route");
  }
  return route;
}

async function list(queryParams: Record<string, string> = {}) {
  return monitoringToolsResponseSchema.parse(
    await monitoringTools().handler({ queryParams }),
  );
}

function add(id: string, createdAt: number, toolName = "bash"): void {
  getSqlite()
    .prepare(
      `INSERT INTO tool_invocations (id, conversation_id, tool_name, input, result, decision, risk_level, duration_ms, created_at)
       VALUES (?, 'conv-1', ?, '{}', 'ok', 'allow', 'Low', 5, ?)`,
    )
    .run(id, toolName, createdAt);
}

beforeAll(async () => {
  resetDbForTesting();
  await initializeDb();
  getSqlite().run(
    `INSERT OR REPLACE INTO conversations (id, title, created_at, updated_at) VALUES ('conv-1', 'Notes', ${NOW}, ${NOW})`,
  );
}, 30_000);

beforeEach(() => {
  getSqlite().run("DELETE FROM tool_invocations");
});

describe("monitoring_tools", () => {
  test("the app can read it, not only the local CLI", () => {
    expect(monitoringTools().policy?.allowedPrincipalTypes).toContain("actor");
  });

  test("redacts legacy inputs and error results before returning them", async () => {
    add("legacy", NOW);
    getSqlite().run("UPDATE tool_invocations SET input = ?, result = ?", [
      JSON.stringify({ password: "hidden-value" }),
      JSON.stringify([{ password: "another-secret" }]),
    ]);
    const row = (await list()).invocations[0];
    expect(row.input).not.toContain("hidden-value");
    expect(row.result).not.toContain("another-secret");
  });

  test("pages through the log with nextCursor, naming the tools on the first page", async () => {
    add("a", NOW);
    add("b", NOW + 1, "web_fetch");
    add("c", NOW + 2);

    const first = await list({ limit: "2" });
    expect(first.invocations.map((r) => r.id)).toEqual(["c", "b"]);
    expect(first.toolNames).toEqual(["bash", "web_fetch"]);
    expect(first.nextCursor).not.toBeNull();

    const second = await list({ limit: "2", before: first.nextCursor! });
    expect(second.invocations.map((r) => r.id)).toEqual(["a"]);
    expect(second.nextCursor).toBeNull();
    expect(second.toolNames).toBeUndefined();
  });

  test("a full last page has no next cursor", async () => {
    add("a", NOW);
    add("b", NOW + 1);
    expect((await list({ limit: "2" })).nextCursor).toBeNull();
  });

  test("without a limit it returns the 20 newest, as before", async () => {
    for (let i = 0; i < 25; i++) {
      add(`r${i}`, NOW + i);
    }
    const page = await list();
    expect(page.invocations.length).toBe(20);
    expect(page.invocations[0].id).toBe("r24");
  });

  test("a bad outcome or cursor is a 400", async () => {
    await expect(list({ outcome: "maybe" })).rejects.toThrow(BadRequestError);
    await expect(list({ before: "yesterday" })).rejects.toThrow(
      BadRequestError,
    );
  });
});
