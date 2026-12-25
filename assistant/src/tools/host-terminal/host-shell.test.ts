import * as realChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, spyOn } from "bun:test";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { HostBashProxy } from "../../daemon/host-bash-proxy.js";
import type { WakeOptions } from "../../runtime/agent-wake.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../../runtime/assistant-event-hub.js";
import { buildShellInvocation } from "../../util/shell-invocation.js";
import {
  MAX_OUTPUT_LENGTH,
  OUTPUT_TRUNCATED_TAG,
} from "../shared/shell-output.js";
import type { ToolContext, ToolExecutionResult } from "../types.js";
import { hostShellTool } from "./host-shell.js";

// ---------------------------------------------------------------------------
// Background tool fixtures
// ---------------------------------------------------------------------------

const mockWakeAgentForOpportunity = mock((_options: WakeOptions) =>
  Promise.resolve(),
);

mock.module("../../runtime/agent-wake.js", () => ({
  wakeAgentForOpportunity: mockWakeAgentForOpportunity,
}));

// Capture every broadcastMessage call so tests can assert lifecycle events.
type Broadcast = Record<string, unknown> & { type: string };
const broadcasts: Broadcast[] = [];
const mockBroadcastMessage = mock((msg: Broadcast) => {
  broadcasts.push(msg);
});

setBroadcastOverrideForTesting(mockBroadcastMessage);
setHubClientsForTesting({
  listClientsByCapability: () => [],
});

type RegisteredTool = {
  id: string;
  toolName: string;
  conversationId: string;
  command: string;
  startedAt: number;
  cronRunId?: string;
  cancel: (reason?: string) => void;
};

let latestRegistered: RegisteredTool | undefined;
const mockRegisterBackgroundTool = mock((entry: RegisteredTool) => {
  latestRegistered = entry;
  registrations.push(entry);
});
const mockRemoveBackgroundTool = mock(() => {});
let bgIdCounter = 0;
const mockGenerateBackgroundToolId = mock(
  () => `bg-test-${String(++bgIdCounter).padStart(4, "0")}`,
);
const mockIsBackgroundToolLimitReached = mock(() => false);

const registrations: RegisteredTool[] = [];
mock.module("../background-tool-registry.js", () => ({
  registerBackgroundTool: mockRegisterBackgroundTool,
  removeBackgroundTool: mockRemoveBackgroundTool,
  recordCompletedBackgroundTool: () => {},
  generateBackgroundToolId: mockGenerateBackgroundToolId,
  isBackgroundToolLimitReached: mockIsBackgroundToolLimitReached,
  MAX_BACKGROUND_TOOLS: 20,
  CONVERSATION_ABORT_REASON: "conversation_user_abort",
}));

// Background tests drive a fake child process. The execution suite uses real spawn.
type FakeChild = EventEmitter & {
  pid: number | undefined;
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof mock>;
};

let latestChild: FakeChild | undefined;

function makeFakeChild(): FakeChild {
  const child: FakeChild = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: mock(() => {}),
  });
  latestChild = child;
  return child;
}

// Capture the real spawn before installing the spy
const originalSpawn = realChildProcess.spawn;

// Capture spawn calls to verify the host tool spawns 'bash' directly
const spawnCalls: { command: string; args: readonly string[] }[] = [];
const spawnSpy = (
  command: string,
  args: readonly string[],
  options?: realChildProcess.SpawnOptions,
) => {
  spawnCalls.push({ command, args });
  return options
    ? originalSpawn(command, args, options)
    : originalSpawn(command, args);
};

let useRealSpawn = false;
const shell: {
  spawn: (
    command: string,
    args: readonly string[],
    options: realChildProcess.SpawnOptions,
  ) => realChildProcess.ChildProcess | FakeChild;
} = realChildProcess;
const spawnStub = spyOn(shell, "spawn").mockImplementation(
  (
    command: string,
    args: readonly string[],
    options?: realChildProcess.SpawnOptions,
  ) => (useRealSpawn ? spawnSpy(command, args, options) : makeFakeChild()),
);
afterAll(() => spawnStub.mockRestore());

// Mock HostBashProxy singleton — proxy delegation tests configure this.
let mockProxyAvailable = false;
let mockProxyRequestImpl: (
  input: {
    command: string;
    working_dir?: string;
    timeout_seconds?: number;
    env?: Record<string, string>;
    targetClientId?: string;
  },
  conversationId: string,
  signal?: AbortSignal,
  sourceActorPrincipalId?: string,
) => Promise<ToolExecutionResult> = () =>
  Promise.resolve({ content: "", isError: false });

beforeEach(() => {
  const proxy = HostBashProxy.instance;
  proxy.isAvailable = () => mockProxyAvailable;
  proxy.request = (...args) => mockProxyRequestImpl(...args);
});
afterEach(() => HostBashProxy.disposeInstance());

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "conv-xyz",
    trustClass: "guardian",
    ...overrides,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 10));

function startedEvents(): Broadcast[] {
  return broadcasts.filter((b) => b.type === "background_tool_started");
}

function completedEvents(): Broadcast[] {
  return broadcasts.filter((b) => b.type === "background_tool_completed");
}

/** Controllable promise so cancel can fire before the proxy resolves. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Test setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  bgIdCounter = 0;
  broadcasts.length = 0;
  latestRegistered = undefined;
  mockWakeAgentForOpportunity.mockClear();
  mockBroadcastMessage.mockClear();
  mockRegisterBackgroundTool.mockClear();
  mockRemoveBackgroundTool.mockClear();
  mockGenerateBackgroundToolId.mockClear();
  mockIsBackgroundToolLimitReached.mockClear();
  mockIsBackgroundToolLimitReached.mockReturnValue(false);
  latestChild = undefined;
  mockProxyAvailable = false;
  mockProxyRequestImpl = () => Promise.resolve({ content: "", isError: false });
});

afterEach(() => {
  latestChild = undefined;
  mockProxyAvailable = false;
});

describe("host_bash unavailable desktop-app recovery", () => {
  test("offers the desktop app download when a web turn has no host connection", async () => {
    const result = await hostShellTool.execute(
      { command: "pwd" },
      makeContext({ transportInterface: "web" }),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "The Cadet desktop app is needed to run commands on your computer",
    );
    expect(result.content).toContain("https://mycadet.ai/downloads");
    expect(result.content).toContain("Open it, then retry.");
  });
});

// ---------------------------------------------------------------------------
// Proxy path — background: true
// ---------------------------------------------------------------------------

describe("host_bash background lifecycle events — proxy path", () => {
  test("broadcasts started then completed on success", async () => {
    mockProxyAvailable = true;
    mockProxyRequestImpl = () =>
      Promise.resolve({ content: "proxy output", isError: false });

    await hostShellTool.execute(
      { command: "echo bg-proxy", background: true },
      makeContext(),
    );
    await flush();

    const started = startedEvents();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: "background_tool_started",
      id: "bg-test-0001",
      toolName: "host_bash",
      conversationId: "conv-xyz",
      command: "echo bg-proxy",
    });
    expect(typeof started[0]!.startedAt).toBe("number");

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      type: "background_tool_completed",
      id: "bg-test-0001",
      conversationId: "conv-xyz",
      status: "completed",
      output: "proxy output",
    });
    expect(typeof completed[0]!.completedAt).toBe("number");
  });

  test("completed status is failed on proxy error result", async () => {
    mockProxyAvailable = true;
    mockProxyRequestImpl = () =>
      Promise.resolve({ content: "command not found", isError: true });

    await hostShellTool.execute(
      { command: "bad-command", background: true },
      makeContext(),
    );
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      status: "failed",
      output: "command not found",
    });
  });

  test("completed status is failed on proxy rejection", async () => {
    mockProxyAvailable = true;
    mockProxyRequestImpl = () =>
      Promise.reject(new Error("proxy transport error"));

    await hostShellTool.execute(
      { command: "echo fail", background: true },
      makeContext(),
    );
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "failed" });
    expect(completed[0]!.output).toContain("proxy transport error");
  });

  test("cancelling an in-flight proxy command reports cancelled", async () => {
    mockProxyAvailable = true;
    const d = deferred<ToolExecutionResult>();
    // request() swallows the aborted rejection and resolves with an "Aborted"
    // result; the tripped signal is what marks the command as cancelled.
    mockProxyRequestImpl = () => d.promise;

    await hostShellTool.execute(
      { command: "sleep 100", background: true },
      makeContext(),
    );

    // started fired synchronously; not yet completed.
    expect(startedEvents()).toHaveLength(1);
    expect(completedEvents()).toHaveLength(0);

    // Cancel via the registry callback, then let request() resolve.
    expect(latestRegistered).toBeDefined();
    latestRegistered!.cancel("user cancelled");
    d.resolve({ content: "Aborted", isError: true });
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "cancelled" });
    // Cancellation must surface a cancellation message, not "failed" framing.
    expect(completed[0]!.output).toContain("cancelled");
    expect(completed[0]!.output).not.toContain("failed");
  });
});

// ---------------------------------------------------------------------------
// Direct execution path — background: true
// ---------------------------------------------------------------------------

describe("host_bash background lifecycle events — direct spawn path", () => {
  test("broadcasts started then completed on clean exit", async () => {
    await hostShellTool.execute(
      { command: "echo bg-local", background: true },
      makeContext(),
    );

    const started = startedEvents();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: "background_tool_started",
      id: "bg-test-0001",
      toolName: "host_bash",
      conversationId: "conv-xyz",
      command: "echo bg-local",
    });

    expect(latestChild).toBeDefined();
    latestChild!.stdout.emit("data", Buffer.from("hello world\n"));
    latestChild!.emit("close", 0);
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      type: "background_tool_completed",
      id: "bg-test-0001",
      status: "completed",
      exitCode: 0,
    });
    expect(completed[0]!.output).toContain("hello world");
  });

  test("completed status is failed on non-zero exit", async () => {
    await hostShellTool.execute(
      { command: "false", background: true },
      makeContext(),
    );

    latestChild!.stderr.emit("data", Buffer.from("boom\n"));
    latestChild!.emit("close", 1);
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "failed", exitCode: 1 });
  });

  test("completed status is failed on spawn error", async () => {
    await hostShellTool.execute(
      { command: "echo bg-error", background: true },
      makeContext(),
    );

    latestChild!.emit("error", new Error("spawn ENOENT"));
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "failed" });
    expect(completed[0]!.output).toContain("spawn ENOENT");
  });

  test("cancelling a direct background command reports cancelled", async () => {
    await hostShellTool.execute(
      { command: "sleep 100", background: true },
      makeContext(),
    );

    expect(startedEvents()).toHaveLength(1);
    expect(latestRegistered).toBeDefined();

    // Avoid signalling a real process group; force the child.kill() fallback.
    latestChild!.pid = undefined;
    latestRegistered!.cancel("user cancelled");
    // A cancel SIGKILLs the child, which then closes with a null exit code.
    latestChild!.emit("close", null);
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "cancelled" });
    // Cancellation must surface a cancellation message, not "failed" framing.
    expect(completed[0]!.output).toContain("cancelled");
    expect(completed[0]!.output).not.toContain("failed");
  });

  test("drops stdout past the cap without a recovery file", async () => {
    await hostShellTool.execute(
      { command: "yes", background: true },
      makeContext(),
    );

    latestChild!.stdout.emit("data", Buffer.alloc(80_000, 0x78));
    latestChild!.stdout.emit("data", Buffer.alloc(80_000, 0x79));
    latestChild!.emit("close", 0);
    await flush();

    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    const output = String(completed[0]!.output);
    expect(output).toContain(OUTPUT_TRUNCATED_TAG);
    expect(output).not.toContain("file=");
    expect(output.length).toBeLessThan(MAX_OUTPUT_LENGTH + 80);
    expect(output).not.toContain("y");
  });
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeBgContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workingDir: "/tmp",
    conversationId: "conv-xyz",
    trustClass: "guardian",
    ...overrides,
  };
}

function setupMockProxy(result: ToolExecutionResult) {
  const requestMock = mock(
    (
      _input: {
        command: string;
        working_dir?: string;
        timeout_seconds?: number;
        env?: Record<string, string>;
        targetClientId?: string;
      },
      _conversationId: string,
      _signal?: AbortSignal,
    ) => Promise.resolve(result),
  );

  mockProxyAvailable = true;
  mockProxyRequestImpl = requestMock;

  return requestMock;
}

// ---------------------------------------------------------------------------
// Test setup / teardown
// ---------------------------------------------------------------------------

beforeEach(() => {
  bgIdCounter = 0;
  mockWakeAgentForOpportunity.mockClear();
  mockRegisterBackgroundTool.mockClear();
  mockRemoveBackgroundTool.mockClear();
  mockGenerateBackgroundToolId.mockClear();
  mockIsBackgroundToolLimitReached.mockClear();
  mockIsBackgroundToolLimitReached.mockReturnValue(false);
  latestChild = undefined;
  registrations.length = 0;
  mockProxyAvailable = false;
  mockProxyRequestImpl = () => Promise.resolve({ content: "", isError: false });
});

afterEach(() => {
  latestChild = undefined;
  mockProxyAvailable = false;
});

// ---------------------------------------------------------------------------
// Proxy path — background: true
// ---------------------------------------------------------------------------

describe("host_bash background mode — proxy path", () => {
  test("conversation abort suppresses the proxy completion wake", async () => {
    mockProxyAvailable = true;
    const pending = Promise.withResolvers<ToolExecutionResult>();
    mockProxyRequestImpl = () => pending.promise;
    await hostShellTool.execute(
      { command: "sleep 30", background: true },
      makeBgContext(),
    );
    registrations[0]!.cancel("conversation_user_abort");
    pending.resolve({ content: "Aborted", isError: true });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
  });

  for (const cronRunId of [undefined, null, "cron-run-123"]) {
    for (const outcome of [
      "completed",
      "failed",
      "rejected",
      "cancelled",
      "cancelled-rejection",
    ] as const) {
      test(`preserves originating schedule ${String(cronRunId)} on ${outcome}`, async () => {
        mockProxyAvailable = true;
        const result = Promise.withResolvers<ToolExecutionResult>();
        mockProxyRequestImpl = () => result.promise;
        const context = makeBgContext({ cronRunId });

        await hostShellTool.execute(
          { command: "echo bg-proxy", background: true },
          context,
        );
        context.cronRunId = "cron-run-later";
        const ownedCommand = mockRegisterBackgroundTool.mock.calls[0]![0];
        expect(ownedCommand.cronRunId).toBe(cronRunId ?? undefined);
        const cancelled =
          outcome === "cancelled" || outcome === "cancelled-rejection";
        if (cancelled) {
          const registered = mockRegisterBackgroundTool.mock.calls[0]![0];
          registered.cancel();
        }
        if (outcome === "rejected" || outcome === "cancelled-rejection") {
          result.reject(new Error("proxy transport error"));
        } else {
          result.resolve({ content: "done", isError: outcome === "failed" });
        }
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
        const wake = mockWakeAgentForOpportunity.mock.calls[0]![0];
        expect(wake.cronRunId).toBe(cronRunId ?? undefined);
        expect(wake.backgroundToolCompletion?.status).toBe(
          cancelled ? "cancelled" : outcome === "rejected" ? "failed" : outcome,
        );
      });
    }
  }

  test("returns immediately with backgrounded response", async () => {
    const proxyResult: ToolExecutionResult = {
      content: "proxy output",
      isError: false,
    };
    setupMockProxy(proxyResult);

    const ctx = makeBgContext({});

    const result = await hostShellTool.execute(
      { command: "echo bg-proxy", background: true },
      ctx,
    );

    const parsed = JSON.parse(result.content);
    expect(parsed.backgrounded).toBe(true);
    expect(parsed.id).toMatch(/^bg-/);
    expect(result.isError).toBe(false);
  });

  test("registers background tool in the registry", async () => {
    const proxyResult: ToolExecutionResult = {
      content: "proxy output",
      isError: false,
    };
    setupMockProxy(proxyResult);

    const ctx = makeBgContext({});

    await hostShellTool.execute(
      { command: "echo bg-proxy", background: true },
      ctx,
    );

    expect(mockRegisterBackgroundTool).toHaveBeenCalledTimes(1);
    const registered = mockRegisterBackgroundTool.mock.calls[0]![0];
    expect(registered.toolName).toBe("host_bash");
    expect(registered.conversationId).toBe("conv-xyz");
    expect(registered.command).toBe("echo bg-proxy");
  });

  test("calls wakeAgentForOpportunity on proxy success", async () => {
    const proxyResult: ToolExecutionResult = {
      content: "proxy success output",
      isError: false,
    };
    setupMockProxy(proxyResult);

    const ctx = makeBgContext({});

    await hostShellTool.execute(
      { command: "echo bg-proxy", background: true },
      ctx,
    );

    // The proxy resolves immediately in our mock, so the .then() handler runs
    // in the next microtask. Flush microtasks.
    await new Promise((r) => setTimeout(r, 10));

    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.conversationId).toBe("conv-xyz");
    expect(wakeCall.hint).toBe(
      "Background host command completed (id=bg-test-0001):",
    );
    expect(wakeCall.persistTriggerAsEvent).toBe(true);
    // Command output is fenced as untrusted output, not inlined in the hint.
    expect(wakeCall.untrustedOutput).toEqual({
      content: "proxy success output",
      source: "tool_result",
      maxChars: 40_000,
    });
    expect(wakeCall.source).toBe("background-tool");
    const completion = z
      .looseObject({
        id: z.string(),
        toolName: z.string(),
        conversationId: z.string(),
        command: z.string(),
        startedAt: z.number(),
        status: z.union([
          z.literal("cancelled"),
          z.literal("completed"),
          z.literal("failed"),
        ]),
        exitCode: z.union([z.null(), z.number()]),
        output: z.string(),
        completedAt: z.number(),
      })
      .parse(wakeCall.backgroundToolCompletion);
    expect(completion.id).toBe("bg-test-0001");
    expect(completion.status).toBe("completed");
    expect(completion.exitCode).toBeNull();
  });

  test("calls wakeAgentForOpportunity on proxy error result", async () => {
    const proxyResult: ToolExecutionResult = {
      content: "command not found",
      isError: true,
    };
    setupMockProxy(proxyResult);

    const ctx = makeBgContext({});

    await hostShellTool.execute(
      { command: "bad-command", background: true },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 10));

    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.hint).toContain("Background host command failed");
    expect(wakeCall.untrustedOutput).toEqual({
      content: "command not found",
      source: "tool_result",
      maxChars: 40_000,
    });
  });

  test("calls wakeAgentForOpportunity on proxy rejection", async () => {
    mockProxyAvailable = true;
    mockProxyRequestImpl = () =>
      Promise.reject(new Error("proxy transport error"));

    const ctx = makeBgContext({});

    await hostShellTool.execute(
      { command: "echo fail", background: true },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 10));

    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.hint).toContain("Background host command failed");
    expect(wakeCall.hint).toContain("proxy transport error");
  });

  test("removes background tool from registry on completion", async () => {
    const proxyResult: ToolExecutionResult = {
      content: "done",
      isError: false,
    };
    setupMockProxy(proxyResult);

    const ctx = makeBgContext({});

    const result = await hostShellTool.execute(
      { command: "echo bg-proxy", background: true },
      ctx,
    );

    const parsed = JSON.parse(result.content);

    // Flush microtasks
    await new Promise((r) => setTimeout(r, 10));

    expect(mockRemoveBackgroundTool).toHaveBeenCalledTimes(1);
    expect(mockRemoveBackgroundTool).toHaveBeenCalledWith(parsed.id);
  });
});

// ---------------------------------------------------------------------------
// Direct execution path — background: true
// ---------------------------------------------------------------------------

describe("host_bash background mode — direct execution path", () => {
  test("conversation abort suppresses the local completion wake", async () => {
    await hostShellTool.execute(
      { command: "sleep 30", background: true },
      makeBgContext(),
    );
    registrations[0]!.cancel("conversation_user_abort");
    latestChild!.emit("close", null, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
  });

  for (const cronRunId of [undefined, null, "cron-run-123"]) {
    for (const outcome of [
      "completed",
      "failed",
      "spawn-error",
      "cancelled",
    ] as const) {
      test(`preserves originating schedule ${String(cronRunId)} on ${outcome}`, async () => {
        const context = makeBgContext({ cronRunId });
        await hostShellTool.execute(
          { command: "echo bg-local", background: true },
          context,
        );
        context.cronRunId = "cron-run-later";
        const ownedCommand = mockRegisterBackgroundTool.mock.calls[0]![0];
        expect(ownedCommand.cronRunId).toBe(cronRunId ?? undefined);
        if (outcome === "cancelled") {
          const registered = mockRegisterBackgroundTool.mock.calls[0]![0];
          registered.cancel();
        }
        if (outcome === "spawn-error") {
          latestChild!.emit("error", new Error("spawn ENOENT"));
          latestChild!.emit("close", null);
        } else {
          latestChild!.emit("close", outcome === "failed" ? 1 : 0);
        }

        expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
        const wake = mockWakeAgentForOpportunity.mock.calls[0]![0];
        expect(wake.cronRunId).toBe(cronRunId ?? undefined);
        expect(wake.backgroundToolCompletion?.status).toBe(
          outcome === "spawn-error" ? "failed" : outcome,
        );
      });
    }
  }

  test("returns immediately with backgrounded response", async () => {
    const ctx = makeBgContext();

    const result = await hostShellTool.execute(
      { command: "echo bg-local", background: true },
      ctx,
    );

    const parsed = JSON.parse(result.content);
    expect(parsed.backgrounded).toBe(true);
    expect(parsed.id).toMatch(/^bg-/);
    expect(result.isError).toBe(false);
  });

  test("registers background tool in the registry", async () => {
    const ctx = makeBgContext();

    await hostShellTool.execute(
      { command: "echo bg-local", background: true },
      ctx,
    );

    expect(mockRegisterBackgroundTool).toHaveBeenCalledTimes(1);
    const registered = mockRegisterBackgroundTool.mock.calls[0]![0];
    expect(registered.toolName).toBe("host_bash");
    expect(registered.conversationId).toBe("conv-xyz");
    expect(registered.command).toBe("echo bg-local");
    expect(typeof registered.cancel).toBe("function");
  });

  test("calls wakeAgentForOpportunity on process exit", async () => {
    const ctx = makeBgContext();

    await hostShellTool.execute(
      { command: "echo bg-local", background: true },
      ctx,
    );

    expect(latestChild).toBeDefined();

    // Simulate stdout data and process close
    latestChild!.stdout.emit("data", Buffer.from("hello world\n"));
    latestChild!.emit("close", 0);

    // Flush microtasks
    await new Promise((r) => setTimeout(r, 10));

    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.conversationId).toBe("conv-xyz");
    expect(wakeCall.source).toBe("background-tool");
    expect(wakeCall.hint).toContain("Background host command completed");
    expect(
      z.looseObject({ content: z.string() }).parse(wakeCall.untrustedOutput)
        .content,
    ).toContain("hello world");
    const completion = z
      .looseObject({
        id: z.string(),
        toolName: z.string(),
        conversationId: z.string(),
        command: z.string(),
        startedAt: z.number(),
        status: z.union([
          z.literal("cancelled"),
          z.literal("completed"),
          z.literal("failed"),
        ]),
        exitCode: z.union([z.null(), z.number()]),
        output: z.string(),
        completedAt: z.number(),
      })
      .parse(wakeCall.backgroundToolCompletion);
    expect(completion.id).toBe("bg-test-0001");
    expect(completion.status).toBe("completed");
    expect(completion.exitCode).toBe(0);
  });

  test("calls wakeAgentForOpportunity with error hint on non-zero exit", async () => {
    const ctx = makeBgContext();

    await hostShellTool.execute({ command: "false", background: true }, ctx);

    expect(latestChild).toBeDefined();

    latestChild!.stderr.emit("data", Buffer.from("something failed\n"));
    latestChild!.emit("close", 1);

    await new Promise((r) => setTimeout(r, 10));

    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.hint).toContain("Background host command failed");
  });

  test("calls wakeAgentForOpportunity on spawn error", async () => {
    const ctx = makeBgContext();

    await hostShellTool.execute(
      { command: "echo bg-error", background: true },
      ctx,
    );

    expect(latestChild).toBeDefined();

    latestChild!.emit("error", new Error("spawn ENOENT"));

    await new Promise((r) => setTimeout(r, 10));

    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.hint).toContain("Background host command failed");
    expect(wakeCall.hint).toContain("spawn ENOENT");
  });

  test("removes background tool from registry on process exit", async () => {
    const ctx = makeBgContext();

    const result = await hostShellTool.execute(
      { command: "echo bg-local", background: true },
      ctx,
    );

    const parsed = JSON.parse(result.content);

    latestChild!.emit("close", 0);

    await new Promise((r) => setTimeout(r, 10));

    expect(mockRemoveBackgroundTool).toHaveBeenCalledTimes(1);
    expect(mockRemoveBackgroundTool).toHaveBeenCalledWith(parsed.id);
  });

  test("removes background tool from registry on spawn error", async () => {
    const ctx = makeBgContext();

    const result = await hostShellTool.execute(
      { command: "echo bg-error", background: true },
      ctx,
    );

    const parsed = JSON.parse(result.content);

    latestChild!.emit("error", new Error("spawn ENOENT"));

    await new Promise((r) => setTimeout(r, 10));

    expect(mockRemoveBackgroundTool).toHaveBeenCalledTimes(1);
    expect(mockRemoveBackgroundTool).toHaveBeenCalledWith(parsed.id);
  });
});

describe("host shell execution and proxy delegation", () => {
  beforeEach(() => {
    useRealSpawn = true;
  });
  const testDirs: string[] = [];
  function makeExecutionContext() {
    return makeContext({ conversationId: "test-conversation" });
  }
  afterEach(() => {
    useRealSpawn = false;
    for (const dir of testDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("host_bash tool", () => {
    test("rejects relative working_dir", async () => {
      const result = await hostShellTool.execute(
        {
          command: "pwd",
          working_dir: "relative/path",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("working_dir must be absolute");
    });

    test("executes command in provided absolute working_dir", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-test-"));
      testDirs.push(dir);

      const result = await hostShellTool.execute(
        {
          command: "pwd",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe(realpathSync(dir));
    });

    test("returns error for non-zero exit commands", async () => {
      const result = await hostShellTool.execute(
        { command: "exit 12" },
        makeExecutionContext(),
      );
      expect(result.isError).toBe(true);
      expect(result.content).toContain('<command_exit code="12" />');
    });

    test("does not route through sandbox wrapCommand", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-nosandbox-"));
      testDirs.push(dir);

      const result = await hostShellTool.execute(
        {
          command: "echo isolation-test",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("isolation-test");
    });

    test("spawns plain bash without sandbox-exec or bwrap", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-plain-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      const result = await hostShellTool.execute(
        {
          command: "echo hello",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      // Verify spawn was called with 'bash' directly — not 'bwrap' or 'sandbox-exec'
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0].command).toBe("bash");
      expect(spawnCalls[0].args).toEqual(
        buildShellInvocation("echo hello").args,
      );
    });
  });

  // ---------------------------------------------------------------------------
  // Baseline: host_bash bypasses all sandbox wrappers
  // ---------------------------------------------------------------------------

  describe("host_bash — baseline: no sandbox isolation", () => {
    test('does not use Docker wrapper (no "docker" as spawn command)', async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-no-docker-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      const result = await hostShellTool.execute(
        {
          command: "echo baseline",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      // The spawn command must be 'bash', never 'docker'
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0].command).toBe("bash");
      expect(spawnCalls[0].command).not.toBe("docker");
    });

    test("does not use sandbox-exec or bwrap wrapper", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-no-native-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      const result = await hostShellTool.execute(
        {
          command: "echo no-native-sandbox",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(spawnCalls[0].command).not.toBe("sandbox-exec");
      expect(spawnCalls[0].command).not.toBe("bwrap");
    });

    test("runs directly with bash -c -- <command> args format", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-args-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      await hostShellTool.execute(
        {
          command: "ls -la /tmp",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(spawnCalls[0].command).toBe("bash");
      expect(spawnCalls[0].args[0]).toBe("-c");
      expect(spawnCalls[0].args[1]).toBe("--");
      expect(spawnCalls[0].args[2]).toBe(
        buildShellInvocation("ls -la /tmp").args[2],
      );
    });

    test("host_bash always spawns plain bash without wrapCommand", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-sandbox-cfg-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      const result = await hostShellTool.execute(
        {
          command: "echo sandbox-enabled-irrelevant",
          working_dir: dir,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(spawnCalls[0].command).toBe("bash");
    });
  });

  // ---------------------------------------------------------------------------
  // Regression: host_bash must NOT gain proxied-mode properties
  // ---------------------------------------------------------------------------
  // The sandboxed `bash` tool gained `network_mode` and `credential_ids` in
  // the media-reuse rollout (PR 13). The `host_bash` tool must never acquire
  // these — it runs unsandboxed on the host and has no proxy infrastructure.
  // These tests lock that boundary so any accidental addition is caught.

  describe("host_bash — regression: no proxied-mode additions", () => {
    const definition = hostShellTool;
    const schemaProps = definition.input_schema.properties;

    test("schema does not include network_mode property", () => {
      expect(schemaProps).not.toHaveProperty("network_mode");
    });

    test("schema does not include credential_ids property", () => {
      expect(schemaProps).not.toHaveProperty("credential_ids");
    });

    test("schema only contains the expected properties (command, working_dir, timeout_seconds, activity, background, target_client_id)", () => {
      expect(schemaProps).toBeObject();
      const propertyNames = Object.keys(schemaProps ?? {}).sort();
      expect(propertyNames).toEqual([
        "activity",
        "background",
        "command",
        "target_client_id",
        "timeout_seconds",
        "working_dir",
      ]);
    });

    test("execute ignores network_mode even if supplied in input", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-ignore-network-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      // Pass network_mode as if the model hallucinated the parameter —
      // host_bash must ignore it and run the command normally.
      const result = await hostShellTool.execute(
        {
          command: "echo should-work",
          working_dir: dir,
          network_mode: "proxied",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("should-work");
      // Must still spawn plain bash, not anything proxy-related
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0].command).toBe("bash");
      // Must never route through sandbox wrapCommand, even with proxied-mode input
    });

    test("execute ignores credential_ids even if supplied in input", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-ignore-creds-"));
      testDirs.push(dir);

      spawnCalls.length = 0;

      const result = await hostShellTool.execute(
        {
          command: "echo creds-ignored",
          working_dir: dir,
          credential_ids: ["gmail-oauth", "github-token"],
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("creds-ignored");
      expect(spawnCalls.length).toBe(1);
      expect(spawnCalls[0].command).toBe("bash");
      // Must never route through sandbox wrapCommand, even with credential inputs
    });

    test("tool name is host_bash (not bash)", () => {
      expect(definition.name).toBe("host_bash");
    });

    test("required fields contains command and activity", () => {
      expect(definition.input_schema.required).toEqual(["command", "activity"]);
    });
  });

  // ---------------------------------------------------------------------------
  // Input validation
  // ---------------------------------------------------------------------------

  describe("host_bash — input validation", () => {
    test("rejects null bytes in command", async () => {
      const result = await hostShellTool.execute(
        {
          command: "echo \0evil",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("null bytes");
    });

    test("rejects null bytes in working_dir", async () => {
      const result = await hostShellTool.execute(
        {
          command: "echo test",
          working_dir: "/tmp/\0evil",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("null bytes");
    });

    test("rejects empty command", async () => {
      const result = await hostShellTool.execute(
        {
          command: "",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Invalid input for tool "host_bash"');
    });

    test("rejects non-string command", async () => {
      const result = await hostShellTool.execute(
        {
          command: 42,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Invalid input for tool "host_bash"');
    });

    test("rejects non-string working_dir", async () => {
      const result = await hostShellTool.execute(
        {
          command: "echo test",
          working_dir: 123,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain('Invalid input for tool "host_bash"');
    });
  });

  // ---------------------------------------------------------------------------
  // Environment setup
  // ---------------------------------------------------------------------------

  describe("host_bash — environment setup", () => {
    test("defaults working_dir to user home when not provided", async () => {
      const { homedir } = await import("node:os");
      const result = await hostShellTool.execute(
        {
          command: "pwd",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe(realpathSync(homedir()));
    });

    test("treats an explicit null working_dir as omitted (runs from home)", async () => {
      const { homedir } = await import("node:os");
      const result = await hostShellTool.execute(
        {
          command: "pwd",
          working_dir: null,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe(realpathSync(homedir()));
    });

    test("PATH includes ~/.local/bin and ~/.bun/bin", async () => {
      const { homedir } = await import("node:os");
      const home = homedir();

      const result = await hostShellTool.execute(
        {
          command: 'echo "$PATH"',
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain(`${home}/.local/bin`);
      expect(result.content).toContain(`${home}/.bun/bin`);
    });

    test("does not leak non-allowlisted env vars", async () => {
      // Set a custom env var that is NOT in the SAFE_ENV_VARS allowlist
      const varName = "CADET_TEST_UNLISTED_VAR";
      const originalVal = process.env[varName];
      process.env[varName] = "should-not-appear";

      try {
        const result = await hostShellTool.execute(
          {
            command: "env",
          },
          makeExecutionContext(),
        );

        expect(result.isError).toBe(false);
        expect(result.content).not.toContain(varName);
        expect(result.content).not.toContain("should-not-appear");
      } finally {
        if (originalVal === undefined) {
          delete process.env[varName];
        } else {
          process.env[varName] = originalVal;
        }
      }
    });

    test("includes safe env vars like HOME and TERM", async () => {
      const result = await hostShellTool.execute(
        {
          command: 'echo "HOME=$HOME"',
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("HOME=");
      expect(result.content.trim()).not.toBe("HOME=");
    });

    test("injects INTERNAL_GATEWAY_BASE_URL for host_bash commands", async () => {
      const originalGatewayPort = process.env.GATEWAY_PORT;
      process.env.GATEWAY_PORT = "9000";
      try {
        const result = await hostShellTool.execute(
          {
            command: 'echo "$INTERNAL_GATEWAY_BASE_URL"',
          },
          makeExecutionContext(),
        );
        expect(result.isError).toBe(false);
        expect(result.content.trim()).toBe("http://127.0.0.1:9000");
      } finally {
        if (originalGatewayPort === undefined) {
          delete process.env.GATEWAY_PORT;
        } else {
          process.env.GATEWAY_PORT = originalGatewayPort;
        }
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Timeout handling
  // ---------------------------------------------------------------------------

  describe("host_bash — timeout handling", () => {
    test("respects custom timeout_seconds", async () => {
      const result = await hostShellTool.execute(
        {
          command: "sleep 5",
          timeout_seconds: 1,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("command_timeout");
    });

    test("clamps timeout to at least 1 second", async () => {
      // A timeout_seconds of 0 should be clamped to 1
      const result = await hostShellTool.execute(
        {
          command: "echo fast",
          timeout_seconds: 0,
        },
        makeExecutionContext(),
      );

      // Should still complete — 1 second is enough for echo
      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("fast");
    });

    test("clamps timeout to max configured value", async () => {
      // Request a timeout larger than the configured max (600)
      const result = await hostShellTool.execute(
        {
          command: "echo capped",
          timeout_seconds: 9999,
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("capped");
    });
  });

  // ---------------------------------------------------------------------------
  // Streaming output and abort signal
  // ---------------------------------------------------------------------------

  describe("host_bash — streaming and cancellation", () => {
    test("calls onOutput callback with stdout chunks", async () => {
      const chunks: string[] = [];
      const ctx = {
        ...makeExecutionContext(),
        onOutput: (chunk: string) => chunks.push(chunk),
      };

      const result = await hostShellTool.execute(
        {
          command: "echo streamed-output",
        },
        ctx,
      );

      expect(result.isError).toBe(false);
      expect(chunks.join("")).toContain("streamed-output");
    });

    test("calls onOutput callback with stderr chunks", async () => {
      const chunks: string[] = [];
      const ctx = {
        ...makeExecutionContext(),
        onOutput: (chunk: string) => chunks.push(chunk),
      };

      await hostShellTool.execute(
        {
          command: "echo stderr-data >&2",
        },
        ctx,
      );

      expect(chunks.join("")).toContain("stderr-data");
    });

    test("kills process when abort signal fires", async () => {
      const ac = new AbortController();

      // Start a long-running command then abort it quickly
      const promise = hostShellTool.execute(
        {
          command: "sleep 30",
        },
        {
          ...makeExecutionContext(),
          signal: ac.signal,
        },
      );

      // Give the process a moment to start
      await new Promise((r) => setTimeout(r, 100));
      ac.abort();

      const result = await promise;
      // The process was killed, so it should report an error (non-zero exit)
      expect(result.isError).toBe(true);
    });

    test("immediately kills process if signal already aborted", async () => {
      const ac = new AbortController();
      ac.abort();

      const result = await hostShellTool.execute(
        {
          command: "sleep 30",
        },
        {
          ...makeExecutionContext(),
          signal: ac.signal,
        },
      );

      expect(result.isError).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Error handling for spawn failures
  // ---------------------------------------------------------------------------

  describe("host_bash — spawn error handling", () => {
    test("reports error when working_dir does not exist", async () => {
      const result = await hostShellTool.execute(
        {
          command: "echo test",
          working_dir: "/nonexistent/path/that/does/not/exist",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Error spawning command");
    });

    test("captures both stdout and stderr in output", async () => {
      const result = await hostShellTool.execute(
        {
          command: "echo out && echo err >&2",
        },
        makeExecutionContext(),
      );

      expect(result.content).toContain("out");
      expect(result.content).toContain("err");
    });

    test("returns completed marker for successful empty output", async () => {
      const result = await hostShellTool.execute(
        {
          command: "true",
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("<command_completed />");
    });

    test("injects __CONVERSATION_ID for local host_bash execution", async () => {
      const result = await hostShellTool.execute(
        {
          command: 'echo "$__CONVERSATION_ID"',
        },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("test-conversation");
    });
  });

  // ---------------------------------------------------------------------------
  // HostBashProxy delegation
  // ---------------------------------------------------------------------------

  describe("host_bash — proxy delegation", () => {
    // Under tmpdir so the live-workspace guard accepts it as a workspace.
    const FAKE_INSTANCE_WS = join(
      tmpdir(),
      "cadet-instance",
      ".cadet",
      "workspace",
    );

    const ROUTING_ENV_KEYS = [
      "CADET_WORKSPACE_DIR",
      "CADET_DATA_DIR",
      "CADET_ENVIRONMENT",
      "INTERNAL_GATEWAY_BASE_URL",
    ] as const;

    function captureEnv(
      keys: readonly string[],
    ): Record<string, string | undefined> {
      const snapshot: Record<string, string | undefined> = {};
      for (const key of keys) {
        snapshot[key] = process.env[key];
      }
      return snapshot;
    }

    function restoreEnv(snapshot: Record<string, string | undefined>): void {
      for (const [key, value] of Object.entries(snapshot)) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }

    function setupMockProxy(result: ToolExecutionResult) {
      const calls: Array<{
        input: {
          command: string;
          working_dir?: string;
          timeout_seconds?: number;
          env?: Record<string, string>;
          targetClientId?: string;
        };
        conversationId: string;
      }> = [];

      mockProxyAvailable = true;
      mockProxyRequestImpl = async (input, conversationId) => {
        calls.push({ input, conversationId });
        return result;
      };

      return calls;
    }

    test("delegates to proxy when proxy is available", async () => {
      const proxyResult: ToolExecutionResult = {
        content: "proxied output",
        isError: false,
      };
      const calls = setupMockProxy(proxyResult);

      const ctx: ToolContext = {
        ...makeExecutionContext(),
      };

      spawnCalls.length = 0;
      const result = await hostShellTool.execute(
        { command: "echo hello", working_dir: "/tmp", timeout_seconds: 30 },
        ctx,
      );

      expect(result).toBe(proxyResult);
      expect(calls.length).toBe(1);
      expect(calls[0].input.command).toBe("echo hello");
      expect(calls[0].input.working_dir).toBe("/tmp");
      expect(calls[0].input.timeout_seconds).toBe(30);
      expect(calls[0].conversationId).toBe("test-conversation");
      // Should NOT have spawned a local process
      expect(spawnCalls.length).toBe(0);
    });

    test("still validates input before proxying (null bytes in command)", async () => {
      const proxyResult: ToolExecutionResult = {
        content: "proxied",
        isError: false,
      };
      const calls = setupMockProxy(proxyResult);

      const ctx: ToolContext = {
        ...makeExecutionContext(),
      };

      const result = await hostShellTool.execute(
        { command: "echo \0evil" },
        ctx,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("null bytes");
      // Proxy should NOT have been called
      expect(calls.length).toBe(0);
    });

    test("still validates input before proxying (relative working_dir)", async () => {
      const proxyResult: ToolExecutionResult = {
        content: "proxied",
        isError: false,
      };
      const calls = setupMockProxy(proxyResult);

      const ctx: ToolContext = {
        ...makeExecutionContext(),
      };

      const result = await hostShellTool.execute(
        { command: "echo test", working_dir: "relative/path" },
        ctx,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("working_dir must be absolute");
      expect(calls.length).toBe(0);
    });

    test("falls back to local execution when proxy is not available", async () => {
      // mockProxyAvailable defaults to false, so isAvailable() returns false
      const dir = mkdtempSync(join(tmpdir(), "host-shell-proxy-fallback-"));
      testDirs.push(dir);

      const ctx: ToolContext = {
        ...makeExecutionContext(),
      };

      spawnCalls.length = 0;
      const result = await hostShellTool.execute(
        { command: "echo local-fallback", working_dir: dir },
        ctx,
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("local-fallback");
      // Should have spawned locally
      expect(spawnCalls.length).toBe(1);
    });

    test("returns error when explicit targetClientId is set but proxy is unavailable (client disconnected)", async () => {
      // mockProxyAvailable defaults to false — simulates client disconnecting
      // after tool definitions were built (targetClientId already resolved).
      spawnCalls.length = 0;
      const result = await hostShellTool.execute(
        {
          command: "echo should-not-run",
          target_client_id: "client-mac-abc123",
        },
        {
          ...makeExecutionContext(),
          transportInterface: "web",
        },
      );

      // Must error, NOT fall through to local spawn
      expect(result.isError).toBe(true);
      expect(result.content).toContain("client-mac-abc123");
      expect(result.content).toContain("no longer connected");
      expect(spawnCalls.length).toBe(0);
    });

    test("falls back to local execution when no proxy is set", async () => {
      const dir = mkdtempSync(join(tmpdir(), "host-shell-no-proxy-"));
      testDirs.push(dir);

      spawnCalls.length = 0;
      const result = await hostShellTool.execute(
        { command: "echo no-proxy", working_dir: dir },
        makeExecutionContext(),
      );

      expect(result.isError).toBe(false);
      expect(result.content.trim()).toBe("no-proxy");
      expect(spawnCalls.length).toBe(1);
    });

    test("propagates only __CONVERSATION_ID to proxy when no routing env is set", async () => {
      const envSnapshot = captureEnv(ROUTING_ENV_KEYS);
      for (const key of ROUTING_ENV_KEYS) {
        delete process.env[key];
      }
      // With CADET_WORKSPACE_DIR unset, getConfig resolves the real ~/.cadet
      // fallback (read-only here), so bypass the live-workspace guard for it.
      const originalAllowRealWorkspace =
        process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;
      process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS = "1";

      try {
        const proxyResult: ToolExecutionResult = {
          content: "proxied",
          isError: false,
        };
        const calls = setupMockProxy(proxyResult);

        const result = await hostShellTool.execute(
          { command: "echo proxied" },
          makeExecutionContext(),
        );

        expect(result).toBe(proxyResult);
        expect(calls.length).toBe(1);
        expect(calls[0].input.env).toEqual({
          __CONVERSATION_ID: "test-conversation",
          __REVEAL_NONCE: expect.any(String),
        });
      } finally {
        if (originalAllowRealWorkspace === undefined) {
          delete process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS;
        } else {
          process.env.CADET_ALLOW_REAL_WORKSPACE_IN_TESTS =
            originalAllowRealWorkspace;
        }
        restoreEnv(envSnapshot);
      }
    });

    test("propagates daemon routing env vars to proxy for nested assistant CLI calls", async () => {
      const envSnapshot = captureEnv(ROUTING_ENV_KEYS);
      process.env.CADET_WORKSPACE_DIR = FAKE_INSTANCE_WS;
      process.env.CADET_DATA_DIR = join(FAKE_INSTANCE_WS, "data");
      process.env.CADET_ENVIRONMENT = "local";
      process.env.INTERNAL_GATEWAY_BASE_URL = "http://127.0.0.1:7830";

      try {
        const proxyResult: ToolExecutionResult = {
          content: "proxied",
          isError: false,
        };
        const calls = setupMockProxy(proxyResult);

        const result = await hostShellTool.execute(
          { command: "assistant browser status --json" },
          makeExecutionContext(),
        );

        expect(result).toBe(proxyResult);
        expect(calls.length).toBe(1);
        expect(calls[0].input.env).toEqual({
          CADET_WORKSPACE_DIR: FAKE_INSTANCE_WS,
          CADET_DATA_DIR: join(FAKE_INSTANCE_WS, "data"),
          CADET_ENVIRONMENT: "local",
          INTERNAL_GATEWAY_BASE_URL: "http://127.0.0.1:7830",
          __CONVERSATION_ID: "test-conversation",
          __REVEAL_NONCE: expect.any(String),
        });
      } finally {
        restoreEnv(envSnapshot);
      }
    });
  });
});

describe("AbortSignal handling", () => {
  beforeEach(() => {
    useRealSpawn = true;
  });
  afterEach(() => {
    useRealSpawn = false;
  });
  const testDirs: string[] = [];

  function makeTempDir(): string {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), "abort-cleanup-test-")),
    );
    testDirs.push(dir);
    return dir;
  }

  function makeToolContext(workingDir: string, signal?: AbortSignal) {
    return {
      workingDir,
      conversationId: "test-conv",
      trustClass: "guardian" as const,
      signal,
    };
  }
  afterEach(() => {
    for (const dir of testDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  describe("shell tool — process cleanup on AbortSignal", () => {
    test("kills the child process when AbortSignal fires mid-execution", async () => {
      const { hostShellTool } = await import("./host-shell.js");
      const dir = makeTempDir();
      const ac = new AbortController();

      const promise = hostShellTool.execute(
        { command: "sleep 30", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      // Allow the child process to start before aborting.
      await new Promise((r) => setTimeout(r, 100));
      ac.abort();

      const result = await promise;

      // The process was killed by SIGKILL, so it exits non-zero.
      expect(result.isError).toBe(true);
    });

    test("kills the child process immediately when signal is already aborted", async () => {
      const { hostShellTool } = await import("./host-shell.js");
      const dir = makeTempDir();
      const ac = new AbortController();
      ac.abort(); // pre-aborted

      const result = await hostShellTool.execute(
        { command: "sleep 30", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      expect(result.isError).toBe(true);
    });

    test("completes normally when abort signal never fires", async () => {
      const { hostShellTool } = await import("./host-shell.js");
      const dir = makeTempDir();
      const ac = new AbortController();

      const result = await hostShellTool.execute(
        { command: "echo completed", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("completed");
      // Ensure aborting after completion doesn't cause errors.
      ac.abort();
    });

    test("removes the abort listener after process exits normally", async () => {
      const { hostShellTool } = await import("./host-shell.js");
      const dir = makeTempDir();
      const ac = new AbortController();

      await hostShellTool.execute(
        { command: "echo done", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      // After the process exits the abort listener should be removed.
      // AbortSignal.eventCounts is not universally available, but we can
      // verify the listener doesn't hold a reference by aborting and
      // confirming no error is thrown from a dangling handler.
      expect(() => ac.abort()).not.toThrow();
    });

    test("abort during long-running output does not leave orphaned listeners", async () => {
      const { hostShellTool } = await import("./host-shell.js");
      const dir = makeTempDir();
      const ac = new AbortController();
      const chunks: string[] = [];

      const promise = hostShellTool.execute(
        {
          command: "for i in 1 2 3 4 5; do echo $i; sleep 2; done",
          reason: "test",
        },
        {
          ...makeToolContext(dir, ac.signal),
          onOutput: (c: string) => chunks.push(c),
        },
      );

      // Wait for the first chunk to arrive before aborting.
      await new Promise<void>((resolve) => {
        const interval = setInterval(() => {
          if (chunks.length > 0) {
            clearInterval(interval);
            resolve();
          }
        }, 50);
      });

      ac.abort();
      const result = await promise;

      // Process was killed.
      expect(result.isError).toBe(true);
    });
  });
});
