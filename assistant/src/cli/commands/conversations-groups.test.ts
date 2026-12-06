/**
 * Tests for the `assistant conversations groups` CLI commands.
 *
 * Validates:
 *   - Subcommand registration (list, create, move under conversations groups)
 *   - Each subcommand calls cliIpcCall with the correct method and params
 *   - `create` reuses an existing group case-insensitively and refuses to
 *     shadow a system group
 *   - `move` resolves the target conversation (explicit flag vs env default)
 *   - Exit codes on IPC failures
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { Command } from "commander";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

let lastIpcCall: {
  method: string;
  params?: Record<string, unknown>;
} | null = null;

let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
} = { ok: true, result: { groups: [] } };

let envConversationId: string | undefined;

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

mock.module("../../ipc/cli-client.js", () => ({
  cliIpcCall: async (method: string, params?: Record<string, unknown>) => {
    lastIpcCall = { method, params };
    return mockIpcResult;
  },
  exitFromIpcResult: (r: { ok: false; error?: string }) => {
    process.stderr.write((r.error ?? "Unknown error") + "\n");
    process.exitCode = 1;
  },
  exitCodeFromIpcResult: () => 1,
  cliIpcCallBinary: async () => ({}),
  cliIpcCallStream: async () => ({}),
}));

mock.module("../logger.js", () => ({
  log: {
    info: () => {},
    warn: () => {},
    error: (msg: string) => process.stderr.write(msg + "\n"),
    debug: () => {},
  },
  getCliLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

const { registerConversationsCommand } = await import("./conversations.js");

// ---------------------------------------------------------------------------
// Test helper
// ---------------------------------------------------------------------------

async function runCommand(args: string[]): Promise<{ exitCode: number }> {
  process.stderr.write = () => true;
  process.exitCode = 0;
  try {
    const program = new Command();
    program.exitOverride();
    program.configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerConversationsCommand(program);
    await program.parseAsync(["node", "assistant", "conversations", ...args]);
  } catch {
    if (process.exitCode === 0) {
      process.exitCode = 1;
    }
  } finally {
    process.exitCode = process.exitCode;
  }

  const exitCode = process.exitCode ?? 0;
  process.exitCode = 0;
  return { exitCode };
}

const groupRow = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: "group-1",
  name: "Work",
  icon: null,
  sortPosition: 4,
  isSystemGroup: false,
  ...overrides,
});

beforeEach(() => {
  lastIpcCall = null;
  mockIpcResult = { ok: true, result: { groups: [] } };
  envConversationId = undefined;
  delete process.env.__CONVERSATION_ID;
});

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("subcommand registration", () => {
  test("registers list, create, move under conversations groups", () => {
    const program = new Command();
    registerConversationsCommand(program);
    const conversations = program.commands.find(
      (c) => c.name() === "conversations",
    );
    const groups = conversations!.commands.find((c) => c.name() === "groups");
    expect(groups).toBeDefined();
    const names = groups!.commands.map((c) => c.name()).sort();
    expect(names).toEqual(["create", "list", "move"]);
  });
});

// ---------------------------------------------------------------------------
// list
// ---------------------------------------------------------------------------

describe("groups list", () => {
  test("calls groups_list and exits 0", async () => {
    mockIpcResult = { ok: true, result: { groups: [groupRow()] } };
    const { exitCode } = await runCommand(["groups", "list"]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("groups_list");
  });

  test("propagates IPC failure as exit 1", async () => {
    mockIpcResult = { ok: false, error: "daemon down" };
    const { exitCode } = await runCommand(["groups", "list"]);
    expect(exitCode).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// create
// ---------------------------------------------------------------------------

describe("groups create", () => {
  test("rejects a system group name", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        groups: [
          groupRow({
            id: "system:pinned",
            name: "Pinned",
            isSystemGroup: true,
          }),
        ],
      },
    };
    const { exitCode } = await runCommand(["groups", "create", "pinned"]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall?.method).toBe("groups_list");
  });

  test("reuses an existing group case-insensitively", async () => {
    mockIpcResult = { ok: true, result: { groups: [groupRow()] } };
    const { exitCode } = await runCommand(["groups", "create", "  work "]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("groups_list");
  });

  test("creates a new group through groups_create", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        groups: [groupRow({ id: "other", name: "Other" })],
      },
    };
    const { exitCode } = await runCommand([
      "groups",
      "create",
      "Travel",
      "--icon",
      "plane",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("groups_create");
    expect(lastIpcCall?.params).toMatchObject({
      body: { name: "Travel", icon: "plane" },
    });
  });
});

// ---------------------------------------------------------------------------
// move
// ---------------------------------------------------------------------------

describe("groups move", () => {
  test("falls back to __CONVERSATION_ID for the target", async () => {
    envConversationId = "conv-env-1";
    process.env.__CONVERSATION_ID = envConversationId;
    mockIpcResult = {
      ok: true,
      result: {
        ok: true,
        conversationId: envConversationId,
        groupId: "group-1",
        groupName: "Work",
        alreadyInGroup: false,
        pinned: false,
        demoted: false,
        surfacedConversation: false,
      },
    };
    const { exitCode } = await runCommand(["groups", "move", "Work"]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.method).toBe("setConversationGroup");
    expect(lastIpcCall?.params).toMatchObject({
      pathParams: { id: "conv-env-1" },
      body: { group: "Work" },
    });
  });

  test("honors --conversation over the env default", async () => {
    process.env.__CONVERSATION_ID = "conv-env-1";
    mockIpcResult = {
      ok: true,
      result: {
        ok: true,
        conversationId: "conv-explicit",
        groupId: "system:pinned",
        groupName: "Pinned",
        alreadyInGroup: false,
        pinned: true,
        demoted: false,
        surfacedConversation: false,
      },
    };
    const { exitCode } = await runCommand([
      "groups",
      "move",
      "pinned",
      "--conversation",
      "conv-explicit",
    ]);
    expect(exitCode).toBe(0);
    expect(lastIpcCall?.params).toMatchObject({
      pathParams: { id: "conv-explicit" },
    });
  });

  test("fails without any conversation source", async () => {
    const { exitCode } = await runCommand(["groups", "move", "Work"]);
    expect(exitCode).toBe(1);
    expect(lastIpcCall).toBeNull();
  });

  test("propagates route errors as exit 1", async () => {
    process.env.__CONVERSATION_ID = "conv-env-1";
    mockIpcResult = { ok: false, error: 'No group named "Nope"' };
    const { exitCode } = await runCommand(["groups", "move", "Nope"]);
    expect(exitCode).toBe(1);
  });
});
