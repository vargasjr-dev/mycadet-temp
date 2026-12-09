import { beforeEach, describe, expect, mock, test } from "bun:test";

import { Command } from "commander";

import type { CliCommandRunResult } from "./__tests__/cli-test-harness.js";
import { runCliCommand } from "./__tests__/cli-test-harness.js";

let ipcCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
let mockIpcResult: {
  ok: boolean;
  result?: unknown;
  error?: string;
} = { ok: true, result: { sessions: [] } };
let logLines: string[] = [];

// Spread the real namespaces and override in place: bun's mock.module is
// process-wide, and a narrow factory starves sibling suites of the exports
// it doesn't stub (see the batch-38 fold mechanics).
const realCliClient = {
  ...(await import("../../ipc/cli-client.js")),
};
const realLogger = { ...(await import("../../util/logger.js")) };

mock.module("../../ipc/cli-client.js", () => ({
  ...realCliClient,
  cliIpcCall: async (method: string, params?: Record<string, unknown>) => {
    ipcCalls.push({ method, params });
    return mockIpcResult;
  },
  exitFromIpcResult: () => {
    process.exitCode = 10;
    throw new Error("exitFromIpcResult called");
  },
}));

mock.module("../../util/logger.js", () => ({
  ...realLogger,
  getLogger: () => ({
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
  getCliLogger: () => ({
    info: (message: string) => logLines.push(message),
    warn: () => {},
    error: () => {},
    debug: () => {},
  }),
}));

const { registerAcpCommand } = await import("./acp.js");

function runCommand(args: string[]): Promise<CliCommandRunResult> {
  return runCliCommand(registerAcpCommand, args);
}

beforeEach(() => {
  ipcCalls = [];
  logLines = [];
  mockIpcResult = { ok: true, result: { sessions: [] } };
  process.exitCode = 0;
});

describe("acp command", () => {
  test("registers the current acp subcommands", () => {
    const program = new Command();
    registerAcpCommand(program);

    const acp = program.commands.find((command) => command.name() === "acp");
    expect(acp).toBeDefined();
    expect(acp!.commands.map((command) => command.name())).toEqual([
      "spawn",
      "sessions",
      "agents",
      "steer",
      "cancel",
      "close",
      "delete",
      "clear",
    ]);
  });
});

describe("acp spawn", () => {
  test("calls acp_spawn with the agent, task, and options", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        acpSessionId: "sess-1",
        protocolSessionId: "proto-1",
        agent: "claude-code",
        requestedModel: null,
        effectiveModel: "claude-x",
      },
    };

    const { exitCode } = await runCommand([
      "acp",
      "spawn",
      "claude-code",
      "Fix the test",
      "--conversation",
      "conv-1",
      "--model",
      "balanced",
    ]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      {
        method: "acp_spawn",
        params: {
          body: {
            agent: "claude-code",
            task: "Fix the test",
            conversationId: "conv-1",
            model: "balanced",
          },
        },
      },
    ]);
  });

  test("fails without an agent and task", async () => {
    const { exitCode } = await runCommand(["acp", "spawn", "claude-code"]);

    expect(exitCode).toBe(1);
    expect(ipcCalls).toEqual([]);
  });
});

describe("acp sessions", () => {
  test("calls acp_list_sessions with query params", async () => {
    const { exitCode } = await runCommand([
      "acp",
      "sessions",
      "--limit",
      "5",
      "--conversation",
      "conv-1",
    ]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      {
        method: "acp_list_sessions",
        params: { queryParams: { limit: "5", conversationId: "conv-1" } },
      },
    ]);
  });

  test("prints a notice when there are no sessions", async () => {
    const { exitCode } = await runCommand(["acp", "sessions"]);

    expect(exitCode).toBe(0);
    expect(logLines).toEqual(["No ACP sessions found."]);
  });
});

describe("acp agents", () => {
  test("calls acp_list_agents", async () => {
    mockIpcResult = {
      ok: true,
      result: {
        agents: [
          {
            id: "claude-code",
            command: "claude",
            source: "default",
            available: true,
          },
        ],
      },
    };

    const { exitCode } = await runCommand(["acp", "agents"]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      { method: "acp_list_agents", params: undefined },
    ]);
    expect(logLines[0]).toContain("claude-code");
    expect(logLines[0]).toContain("available");
  });
});

describe("acp steer", () => {
  test("calls acp_steer with the path param and body", async () => {
    mockIpcResult = {
      ok: true,
      result: { acpSessionId: "sess-1", steered: true },
    };

    const { exitCode } = await runCommand([
      "acp",
      "steer",
      "sess-1",
      "Also update the README",
    ]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      {
        method: "acp_steer",
        params: {
          pathParams: { id: "sess-1" },
          body: { instruction: "Also update the README" },
        },
      },
    ]);
  });
});

describe("acp cancel and close", () => {
  test("calls acp_cancel by path param", async () => {
    mockIpcResult = {
      ok: true,
      result: { acpSessionId: "sess-1", cancelled: true },
    };

    const { exitCode } = await runCommand(["acp", "cancel", "sess-1"]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      { method: "acp_cancel", params: { pathParams: { id: "sess-1" } } },
    ]);
  });

  test("calls acp_close by path param", async () => {
    mockIpcResult = {
      ok: true,
      result: { acpSessionId: "sess-1", closed: true },
    };

    const { exitCode } = await runCommand(["acp", "close", "sess-1"]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      { method: "acp_close", params: { pathParams: { id: "sess-1" } } },
    ]);
  });
});

describe("acp delete and clear", () => {
  test("delete refuses non-interactively without --force", async () => {
    const { exitCode } = await runCommand(["acp", "delete", "sess-1"]);

    expect(exitCode).toBe(1);
    expect(ipcCalls).toEqual([]);
  });

  test("delete with --force calls acp_delete_session", async () => {
    mockIpcResult = { ok: true, result: { deleted: true } };

    const { exitCode } = await runCommand([
      "acp",
      "delete",
      "sess-1",
      "--force",
    ]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      {
        method: "acp_delete_session",
        params: { pathParams: { id: "sess-1" } },
      },
    ]);
  });

  test("clear requires --completed", async () => {
    const { exitCode } = await runCommand(["acp", "clear", "--force"]);

    expect(exitCode).toBe(1);
    expect(ipcCalls).toEqual([]);
  });

  test("clear --completed --force calls acp_bulk_delete_sessions", async () => {
    mockIpcResult = { ok: true, result: { deleted: 7 } };

    const { exitCode } = await runCommand([
      "acp",
      "clear",
      "--completed",
      "--force",
    ]);

    expect(exitCode).toBe(0);
    expect(ipcCalls).toEqual([
      {
        method: "acp_bulk_delete_sessions",
        params: { queryParams: { status: "completed" } },
      },
    ]);
    expect(logLines).toEqual(["Deleted 7 session(s)"]);
  });
});
