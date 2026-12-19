/**
 * Tests for the `assistant memory items` CLI subgroup (item CRUD).
 *
 * Validates:
 *   - Verb registration (list/get/create/update/delete) under `memory items`.
 *   - Each verb maps to the right `cliIpcCall` method with the right
 *     pathParams/queryParams/body shape.
 *   - Local validation (missing update flags, invalid --importance, blank ID)
 *     fails before any IPC call.
 *   - `delete` refuses to run non-interactively without --force.
 *   - IPC error paths return a non-zero exit code without throwing.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { Command } from "commander";

import { applyCommandHelp } from "../../lib/cli-command-help.js";
import { runCliCommand } from "../__tests__/cli-test-harness.js";
import { memoryHelp } from "./index.help.js";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

/** The last `cliIpcCall` invocation captured for assertions. */
let lastIpcCall: {
  method: string;

  params?: any;
} | null = null;

/** The result that cliIpcCall will return. */
let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
  statusCode?: number;
} = { ok: true, result: {} };

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

mock.module("../../../ipc/cli-client.js", () => ({
  cliIpcCall: async (method: string, params?: unknown) => {
    lastIpcCall = { method, params };
    return mockIpcResult;
  },
  exitFromIpcResult: (r: { error?: string; statusCode?: number }) => {
    process.exitCode =
      r.statusCode === undefined
        ? 10
        : r.statusCode >= 500
          ? 3
          : r.statusCode >= 400
            ? 2
            : 1;
    throw new Error(r.error ?? "Unknown error");
  },
}));

// ---------------------------------------------------------------------------
// Import module under test (after mocks)
// ---------------------------------------------------------------------------

const { registerMemoryItemsCommand } = await import("./items.js");

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function register(program: Command) {
  const memory = program.command("memory");
  applyCommandHelp(memory, memoryHelp);
  registerMemoryItemsCommand(memory);
}
function buildProgram() {
  const program = new Command();
  register(program);
  return program;
}
function runCommand(args: string[]) {
  return runCliCommand(register, args);
}

const ITEM = {
  id: "9f2c4f3a-3f1a-41e4-88e7-abc123def456",
  kind: "semantic",
  subject: "Coffee preference",
  statement: "Prefers oat-milk lattes",
  status: "active",
  confidence: 0.95,
  importance: 0.8,
  firstSeenAt: 1_700_000_000_000,
  lastSeenAt: 1_700_000_000_000,
};

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

beforeEach(() => {
  lastIpcCall = null;
  mockIpcResult = { ok: true, result: { item: ITEM } };
  process.exitCode = 0;
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("verb registration", () => {
  test("registers items under memory with the CRUD verbs", () => {
    const program = buildProgram();
    const memory = program.commands.find((c) => c.name() === "memory");
    expect(memory).toBeDefined();
    const items = memory!.commands.find((c) => c.name() === "items");
    expect(items).toBeDefined();
    const names = items!.commands.map((c) => c.name());
    for (const verb of ["list", "get", "create", "update", "delete"]) {
      expect(names).toContain(verb);
    }
  });
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

describe("memory items list", () => {
  test("calls listMemoryItems with only the provided filters", async () => {
    mockIpcResult = {
      ok: true,
      result: { items: [ITEM], total: 1, kindCounts: { semantic: 1 } },
    };
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "list",
      "--kind",
      "semantic",
      "--limit",
      "20",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("listMemoryItems");
    expect(lastIpcCall?.params).toEqual({
      queryParams: { kind: "semantic", limit: "20" },
    });
  });

  test("--json emits the raw response", async () => {
    mockIpcResult = {
      ok: true,
      result: { items: [ITEM], total: 1, kindCounts: { semantic: 1 } },
    };
    const { exitCode, stdout } = await runCommand([
      "memory",
      "items",
      "list",
      "--json",
    ]);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout);
    expect(parsed.total).toBe(1);
    expect(parsed.items[0].id).toBe(ITEM.id);
  });

  test("IPC failure exits non-zero", async () => {
    mockIpcResult = { ok: false, error: "boom", statusCode: 500 };
    const { exitCode } = await runCommand(["memory", "items", "list"]);
    expect(exitCode).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// get
// ---------------------------------------------------------------------------

describe("memory items get", () => {
  test("calls getMemoryItem with pathParams.id", async () => {
    const { exitCode } = await runCommand(["memory", "items", "get", ITEM.id]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("getMemoryItem");
    expect(lastIpcCall?.params).toEqual({ pathParams: { id: ITEM.id } });
  });

  test("blank ID fails without an IPC call", async () => {
    const { exitCode } = await runCommand(["memory", "items", "get", "  "]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall).toBeNull();
  });

  test("not-found error exits with 4xx code", async () => {
    mockIpcResult = {
      ok: false,
      error: "Memory item not found",
      statusCode: 404,
    };
    const { exitCode } = await runCommand(["memory", "items", "get", ITEM.id]);
    expect(exitCode).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

describe("memory items create", () => {
  test("calls createMemoryItem with the assembled body", async () => {
    const { exitCode, stdout } = await runCommand([
      "memory",
      "items",
      "create",
      "--kind",
      "semantic",
      "--statement",
      "Prefers oat-milk lattes",
      "--subject",
      "Coffee preference",
      "--importance",
      "0.9",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("createMemoryItem");
    expect(lastIpcCall?.params).toEqual({
      body: {
        kind: "semantic",
        statement: "Prefers oat-milk lattes",
        subject: "Coffee preference",
        importance: 0.9,
      },
    });
    expect(stdout).toContain(ITEM.id);
  });

  test("rejects out-of-range --importance before IPC", async () => {
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "create",
      "--kind",
      "semantic",
      "--statement",
      "x",
      "--importance",
      "3",
    ]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall).toBeNull();
  });

  test("missing required --statement fails parse", async () => {
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "create",
      "--kind",
      "semantic",
    ]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// update
// ---------------------------------------------------------------------------

describe("memory items update", () => {
  test("calls updateMemoryItem with pathParams and partial body", async () => {
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "update",
      ITEM.id,
      "--statement",
      "Prefers tea",
      "--importance",
      "0.5",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("updateMemoryItem");
    expect(lastIpcCall?.params).toEqual({
      pathParams: { id: ITEM.id },
      body: { statement: "Prefers tea", importance: 0.5 },
    });
  });

  test("requires at least one update flag", async () => {
    const { exitCode, stderr } = await runCommand([
      "memory",
      "items",
      "update",
      ITEM.id,
    ]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall).toBeNull();
    expect(stderr).toContain("At least one update flag");
  });

  test("--status active is forwarded (restore path)", async () => {
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "update",
      ITEM.id,
      "--status",
      "active",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.params).toEqual({
      pathParams: { id: ITEM.id },
      body: { status: "active" },
    });
  });

  test("conflict error exits with 4xx code", async () => {
    mockIpcResult = {
      ok: false,
      error: "Another memory item with this content already exists",
      statusCode: 409,
    };
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "update",
      ITEM.id,
      "--statement",
      "dupe",
    ]);
    expect(exitCode).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------

describe("memory items delete", () => {
  test("--force calls deleteMemoryItem without prompting", async () => {
    mockIpcResult = { ok: true, result: null };
    const { exitCode, stdout } = await runCommand([
      "memory",
      "items",
      "delete",
      ITEM.id,
      "--force",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("deleteMemoryItem");
    expect(lastIpcCall?.params).toEqual({ pathParams: { id: ITEM.id } });
    expect(stdout).toContain(`Deleted memory item: ${ITEM.id}`);
  });

  test("refuses non-interactive delete without --force", async () => {
    // Tests run with stdin not a TTY, so the confirm prompt refuses.
    mockIpcResult = { ok: true, result: null };
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "delete",
      ITEM.id,
    ]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall).toBeNull();
  });

  test("--force --json emits a deletion envelope", async () => {
    mockIpcResult = { ok: true, result: null };
    const { exitCode, stdout } = await runCommand([
      "memory",
      "items",
      "delete",
      ITEM.id,
      "--force",
      "--json",
    ]);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ deleted: true, id: ITEM.id });
  });

  test("IPC failure exits non-zero", async () => {
    mockIpcResult = {
      ok: false,
      error: "Memory item not found",
      statusCode: 404,
    };
    const { exitCode } = await runCommand([
      "memory",
      "items",
      "delete",
      ITEM.id,
      "--force",
    ]);
    expect(exitCode).toBe(2);
  });
});
