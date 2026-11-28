/**
 * Tests for the `assistant conversations wake` CLI command.
 *
 * Mocks wakeAgentForOpportunity at the module boundary and dispatches the
 * command's IPC calls in-process through the same ROUTES registry and
 * error-envelope builder the daemon socket path uses — no socket is bound.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";

delete process.env.ASSISTANT_IPC_SOCKET_DIR;

import { runAssistantCommandFull } from "../../cli/__tests__/run-assistant-command.js";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

let mockWakeResult = { invoked: true, producedToolCalls: false };
let mockWakeCalls: Array<{
  conversationId: string;
  hint: string;
  source: string;
}> = [];

mock.module("../../runtime/agent-wake.js", () => ({
  wakeAgentForOpportunity: async (opts: {
    conversationId: string;
    hint: string;
    source: string;
  }) => {
    mockWakeCalls.push(opts);
    return mockWakeResult;
  },
}));

// Capture the real module so the mock preserves its other exports (other
// modules in the graph import them dynamically).
const realCrud = await import("../../persistence/conversation-crud.js");

mock.module("../../persistence/conversation-crud.js", () => ({
  ...realCrud,
  getConversation: (id: string) => ({ id, createdAt: Date.now() }),
  reserveMessage: mock(async () => ({ id: "msg-reserve" })),
}));

// ---------------------------------------------------------------------------
// IPC boundary mock — dispatch in-process to the real route handlers
// ---------------------------------------------------------------------------

/**
 * When false, the shim behaves like a daemon that is down: the call fails
 * with a connect-shaped error and no status code.
 */
let ipcServerUp = true;

// Capture the dispatch seams before the mock replaces the boundary —
// importing from inside the factory deadlocks.
const { ROUTES: wakeRoutes } =
  await import("../../runtime/routes/wake-conversation-routes.js");
const { buildIpcErrorResponse } = await import("../assistant-server.js");
type DispatchArgs = Parameters<(typeof wakeRoutes)[number]["handler"]>[number];

mock.module("../cli-client.js", () => {
  // The exit-code mapping is spelled out rather than imported: this factory
  // replaces the cli-client module, so importing it here would resolve to the
  // mock itself (same approach as run-assistant-command.ts).
  function exitCodeFromIpcResult(r: { statusCode?: number }): number {
    if (r.statusCode === undefined) {
      return 10;
    }
    if (r.statusCode >= 500) {
      return 3;
    }
    if (r.statusCode >= 400) {
      return 2;
    }
    return 1;
  }

  function exitFromIpcResult(r: {
    ok: boolean;
    error?: string;
    statusCode?: number;
  }): never {
    process.stderr.write((r.error ?? "Unknown error") + "\n");
    process.exit(exitCodeFromIpcResult(r));
  }

  async function dispatch(
    method: string,
    params?: DispatchArgs,
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: string }> {
    if (!ipcServerUp) {
      return {
        ok: false,
        error: "Gateway is not reachable over IPC: connect ENOENT",
      };
    }
    const route = wakeRoutes.find((r) => r.operationId === method);
    if (!route) {
      return { ok: false, error: `Unknown method: ${method}` };
    }
    try {
      const result = await route.handler({
        body: params?.body,
        queryParams: params?.queryParams,
      });
      return { ok: true, result };
    } catch (err) {
      const env = buildIpcErrorResponse("cli-ipc-test-req", err);
      return { ok: false, error: env.error ?? "Unknown error" };
    }
  }

  return {
    cliIpcCall: async (method: string, params?: Record<string, unknown>) =>
      dispatch(method, params),
    cliIpcCallBinary: async () => {
      throw new Error("cliIpcCallBinary not exercised by these tests");
    },
    cliIpcCallStream: async () => {
      throw new Error("cliIpcCallStream not exercised by these tests");
    },
    exitFromIpcResult,
    exitCodeFromIpcResult,
  };
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

afterEach(() => {
  ipcServerUp = true;
  mockWakeResult = { invoked: true, producedToolCalls: false };
  mockWakeCalls = [];
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("assistant conversations wake (CLI)", () => {
  test("successful wake prints confirmation", async () => {
    mockWakeResult = { invoked: true, producedToolCalls: true };
    process.exitCode = 0;

    const { stdout } = await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-123",
      "--hint",
      "test hint",
    );

    expect(stdout).toContain("Wake produced output on conversation conv-123");
    expect(process.exitCode).toBe(0);
  });

  test("wake invoked but no output", async () => {
    mockWakeResult = { invoked: true, producedToolCalls: false };
    process.exitCode = 0;

    const { stdout } = await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-456",
      "--hint",
      "quiet check",
    );

    expect(stdout).toContain("no output produced");
    expect(process.exitCode).toBe(0);
  });

  test("--json outputs structured success", async () => {
    mockWakeResult = { invoked: true, producedToolCalls: true };
    process.exitCode = 0;

    const { stdout } = await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-789",
      "--hint",
      "json test",
      "--json",
    );

    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(true);
    expect(parsed.invoked).toBe(true);
    expect(parsed.producedToolCalls).toBe(true);
  });

  test("--json outputs structured error when IPC fails", async () => {
    // Daemon down
    ipcServerUp = false;
    process.exitCode = 0;

    const { stdout } = await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-nope",
      "--hint",
      "will fail",
      "--json",
    );

    const parsed = JSON.parse(stdout.trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBeDefined();
    expect(process.exitCode).toBe(1);
  });

  test("conversation not found sets exit code 1", async () => {
    mockWakeResult = { invoked: false, producedToolCalls: false };
    process.exitCode = 0;

    await runAssistantCommandFull(
      "conversations",
      "wake",
      "nonexistent",
      "--hint",
      "test",
    );

    expect(process.exitCode).toBe(1);
  });

  test("IPC connection error sets exit code 1", async () => {
    // Daemon down
    ipcServerUp = false;
    process.exitCode = 0;

    await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-nope",
      "--hint",
      "will fail",
    );

    expect(process.exitCode).toBe(1);
  });

  test("--source passes through to IPC handler", async () => {
    mockWakeResult = { invoked: true, producedToolCalls: false };
    process.exitCode = 0;

    await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-src",
      "--hint",
      "source test",
      "--source",
      "github-ci",
    );

    expect(mockWakeCalls).toHaveLength(1);
    expect(mockWakeCalls[0].source).toBe("github-ci");
  });

  test("defaults source to cli when --source omitted", async () => {
    mockWakeResult = { invoked: true, producedToolCalls: false };
    process.exitCode = 0;

    await runAssistantCommandFull(
      "conversations",
      "wake",
      "conv-default",
      "--hint",
      "default source",
    );

    expect(mockWakeCalls).toHaveLength(1);
    expect(mockWakeCalls[0].source).toBe("cli");
  });
});
