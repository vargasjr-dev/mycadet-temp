import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { WakeOptions } from "../../runtime/agent-wake.js";

// ---------------------------------------------------------------------------
// Module mocks — must be declared before importing the tool under test.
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

// Stub child_process.spawn so we don't actually run commands. The test
// creates a fake ChildProcess (EventEmitter) and drives it manually.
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

mock.module("node:child_process", () => ({
  spawn: mock(() => makeFakeChild()),
}));

// Mock HostBashProxy singleton — proxy delegation tests configure this.
let mockProxyAvailable = false;
let mockProxyRequestImpl: (
  input: {
    command: string;
    working_dir?: string;
    timeout_seconds?: number;
    env?: Record<string, string>;
  },
  conversationId: string,
  signal?: AbortSignal,
) => Promise<ToolExecutionResult> = () =>
  Promise.resolve({ content: "", isError: false });

mock.module("../../daemon/host-bash-proxy.js", () => ({
  HostBashProxy: {
    get instance() {
      return {
        isAvailable: () => mockProxyAvailable,
        request: (...args: Parameters<typeof mockProxyRequestImpl>) =>
          mockProxyRequestImpl(...args),
      };
    },
  },
}));

// ---------------------------------------------------------------------------
// Import under test — MUST come after mock.module calls.
// ---------------------------------------------------------------------------

import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../../runtime/assistant-event-hub.js";
import {
  MAX_OUTPUT_LENGTH,
  OUTPUT_TRUNCATED_TAG,
} from "../shared/shell-output.js";
import type { ToolContext, ToolExecutionResult } from "../types.js";
import { hostShellTool } from "./host-shell.js";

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

import { z } from "zod";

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
