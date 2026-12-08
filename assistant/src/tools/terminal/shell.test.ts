import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { setConfig } from "../../__tests__/helpers/set-config.js";
import type { WakeOptions } from "../../runtime/agent-wake.js";
import { setBroadcastOverrideForTesting } from "../../runtime/assistant-event-hub.js";
import type { BackgroundTool } from "../background-tool-registry.js";
import {
  MAX_OUTPUT_LENGTH,
  OUTPUT_TRUNCATED_TAG,
  SHELL_DID_NOT_START_MESSAGE,
} from "../shared/shell-output.js";
import type { ToolContext } from "../types.js";

// ---------------------------------------------------------------------------
// Singleton mocks — must precede the tool import so bun's module mock applies.
// ---------------------------------------------------------------------------

// The shell tool reads only `timeouts.shell{Default,Max}TimeoutSec`; seed the
// non-default bounds the tests exercise.
setConfig("timeouts", { shellDefaultTimeoutSec: 30, shellMaxTimeoutSec: 60 });

// Capture lifecycle events broadcast by the tool.
type CapturedEvent = { type: string } & Record<string, unknown>;
const events: CapturedEvent[] = [];

setBroadcastOverrideForTesting((msg: unknown) => {
  assert(
    msg &&
      typeof msg === "object" &&
      "type" in msg &&
      typeof msg.type === "string",
  );
  events.push({ ...msg, type: msg.type });
});

// Background completion wakes the agent; that side-effect is out of scope here.
const wakes: unknown[] = [];
const realWake = await import("../../runtime/agent-wake.js");
const mockWakeAgentForOpportunity = mock((options: WakeOptions) => {
  wakes.push(options);
  return Promise.resolve({ invoked: true, producedToolCalls: false });
});
mock.module("../../runtime/agent-wake.js", () => ({
  ...realWake,
  wakeAgentForOpportunity: mockWakeAgentForOpportunity,
}));

const { shellTool } = await import("./shell.js");
const {
  cancelBackgroundTool,
  _clearRegistryForTesting,
  CONVERSATION_ABORT_REASON,
} = await import("../background-tool-registry.js");

function makeContext(): ToolContext {
  return {
    workingDir: process.cwd(),
    conversationId: "conv-1",
    trustClass: "guardian",
  };
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function startBackground(command: string): Promise<string> {
  const result = await shellTool.execute(
    { command, activity: "test", background: true },
    makeContext(),
  );
  const parsed = z
    .looseObject({ id: z.string() })
    .parse(JSON.parse(result.content));
  return parsed.id;
}

function completedEvents(): CapturedEvent[] {
  return events.filter((e) => e.type === "background_tool_completed");
}

describe("background bash lifecycle events", () => {
  beforeEach(() => {
    events.length = 0;
    wakes.length = 0;
    _clearRegistryForTesting();
  });

  afterEach(() => {
    _clearRegistryForTesting();
  });

  test("normal exit broadcasts one started then one completed", async () => {
    const id = await startBackground("exit 0");

    const started = events.filter((e) => e.type === "background_tool_started");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      id,
      toolName: "bash",
      conversationId: "conv-1",
      command: "exit 0",
    });
    expect(typeof started[0]?.startedAt).toBe("number");

    await waitFor(() => completedEvents().length > 0);
    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      id,
      conversationId: "conv-1",
      status: "completed",
      exitCode: 0,
    });
  });

  test("non-zero exit broadcasts completed with status failed", async () => {
    const id = await startBackground("exit 3");

    await waitFor(() => completedEvents().length > 0);
    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({
      id,
      status: "failed",
      exitCode: 3,
    });
  });

  test("timed-out background command broadcasts completed with status failed", async () => {
    // A 1s timeout against a long-running command forces the timeout watcher
    // to SIGKILL the process group (timedOut=true, aborted=false), which must
    // map to "failed" — distinct from a cancel's "cancelled".
    const result = await shellTool.execute(
      {
        command: "sleep 30",
        activity: "test",
        background: true,
        timeout_seconds: 1,
      },
      makeContext(),
    );
    const { id } = z
      .looseObject({ id: z.string() })
      .parse(JSON.parse(result.content));

    await waitFor(() => completedEvents().length > 0);
    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ id, status: "failed" });
    expect(completed[0]?.exitCode).toBeNull();
    // A timeout is not a cancel: it must not carry the cancellation message.
    expect(completed[0]?.output).not.toContain("cancelled");
  });

  test("conversation abort records cancellation without waking the conversation", async () => {
    const id = await startBackground("sleep 30");
    cancelBackgroundTool(id, CONVERSATION_ABORT_REASON);
    await waitFor(() => completedEvents().length > 0);
    expect(completedEvents()[0]).toMatchObject({ id, status: "cancelled" });
    expect(wakes).toEqual([]);
  });

  test("cancelled background command broadcasts completed with status cancelled", async () => {
    const id = await startBackground("sleep 30");

    expect(completedEvents()).toHaveLength(0);
    expect(cancelBackgroundTool(id)).toBe(true);

    await waitFor(() => completedEvents().length > 0);
    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ id, status: "cancelled" });
    expect(completed[0]?.exitCode).toBeNull();
    // Cancellation must not surface the "failed exit code null" framing.
    expect(completed[0]?.output).toContain("cancelled");
    expect(completed[0]?.output).not.toContain("failed");
  });
});

describe("foreground stdin handling", () => {
  test("a piped child reading fd 0 succeeds without ENXIO", async () => {
    // Reproduces `producer | assistant <cmd>` run under the shell tool: the
    // consumer's stdin is a real pipe read-end. Reading fd 0 must work;
    // reopening "/dev/stdin" would fail ENXIO on a pipe.
    const readFd0 =
      'const {readFileSync}=require("node:fs");process.stdout.write(readFileSync(0,"utf-8"))';
    const result = await shellTool.execute(
      {
        command: `printf '%s' piped-payload | ${process.execPath} -e '${readFd0}'`,
        activity: "test",
      },
      makeContext(),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("piped-payload");
    expect(result.content).not.toContain("ENXIO");
  });

  test("top-level command sees EOF-clean stdin (ignored, not closed)", async () => {
    // The shell tool wires stdin to /dev/null via `stdio: ["ignore", ...]`,
    // so a well-behaved child reading stdin gets immediate EOF, never ENXIO.
    const result = await shellTool.execute(
      { command: "cat; echo done", activity: "test" },
      makeContext(),
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain("done");
    expect(result.content).not.toContain("ENXIO");
  });
});

describe("foreground command execution", () => {
  let tmpDir = "";

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "bash-exec-"));
  });

  afterEach(async () => {
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("a command that writes a file must actually create it", async () => {
    const result = await shellTool.execute(
      {
        command: "printf ran > proof.txt",
        activity: "test",
      },
      { ...makeContext(), workingDir: tmpDir },
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).not.toBe(SHELL_DID_NOT_START_MESSAGE);
    expect(await readFile(join(tmpDir, "proof.txt"), "utf-8")).toBe("ran");
  });
});

describe("streaming stdout cap", () => {
  let tmpDir = "";

  beforeEach(async () => {
    events.length = 0;
    _clearRegistryForTesting();
    tmpDir = await mkdtemp(join(tmpdir(), "bash-cap-"));
  });

  afterEach(async () => {
    _clearRegistryForTesting();
    if (tmpDir) {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("foreground drops stdout past the cap and lets the process finish", async () => {
    const result = await shellTool.execute(
      {
        command: `${process.execPath} -e "process.stdout.write('x'.repeat(100000)); require('node:fs').writeFileSync('sentinel.txt','done')"`,
        activity: "test",
      },
      { ...makeContext(), workingDir: tmpDir },
    );

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain(OUTPUT_TRUNCATED_TAG);
    expect(result.content).not.toContain("file=");
    expect(result.content.length).toBeLessThan(MAX_OUTPUT_LENGTH + 80);
    expect(await readFile(join(tmpDir, "sentinel.txt"), "utf-8")).toBe("done");
  });

  test("background drops stdout past the cap and lets the process finish", async () => {
    const result = await shellTool.execute(
      {
        command: `${process.execPath} -e "process.stdout.write('x'.repeat(100000)); require('node:fs').writeFileSync('sentinel.txt','done')"`,
        activity: "test",
        background: true,
      },
      { ...makeContext(), workingDir: tmpDir },
    );
    expect(result.isError).toBeFalsy();

    await waitFor(() => completedEvents().length > 0);
    const completed = completedEvents();
    expect(completed).toHaveLength(1);
    expect(completed[0]).toMatchObject({ status: "completed", exitCode: 0 });
    expect(String(completed[0]?.output)).toContain(OUTPUT_TRUNCATED_TAG);
    expect(String(completed[0]?.output)).not.toContain("file=");
    expect(String(completed[0]?.output).length).toBeLessThan(
      MAX_OUTPUT_LENGTH + 80,
    );
    expect(await readFile(join(tmpDir, "sentinel.txt"), "utf-8")).toBe("done");
  });
});

// ---------------------------------------------------------------------------
// bash background mode — folded from the root orphan suite. Shares the
// wake mock above; the registry and script-proxy mocks are patched here
// for these describes.
// ---------------------------------------------------------------------------

const registeredTools: BackgroundTool[] = [];
const mockGenerateBackgroundToolId = mock(() => "bg-test1234");
const mockIsBackgroundToolLimitReached = mock(() => false);

mock.module("../network/script-proxy/index.js", () => ({
  getOrStartSession: mock(() =>
    Promise.resolve({ session: { id: "mock-session" } }),
  ),
  getSessionEnv: mock(() => ({
    HTTP_PROXY: "http://localhost:9999",
    HTTPS_PROXY: "http://localhost:9999",
  })),
  createSession: () => {},
  startSession: () => {},
  stopSession: () => {},
  getActiveSession: () => null,
  getSessionsForConversation: () => [],
  stopAllSessions: () => {},
  ensureLocalCA: () => {},
  ensureCombinedCABundle: () => {},
  issueLeafCert: () => {},
  getCAPath: () => "",
  getCombinedCAPath: () => "",
}));

// Snapshot the real registry functions BEFORE mock.module patches the
// namespace in place — the union delegates to the captured values so the
// real broadcast/cancel machinery keeps working.
const realRegistryNs = await import("../background-tool-registry.js");
const realRegisterBackgroundTool = realRegistryNs.registerBackgroundTool;
const realRemoveBackgroundTool = realRegistryNs.removeBackgroundTool;
const mockRegisterBackgroundTool = mock((tool: BackgroundTool) => {
  registeredTools.push(tool);
  return realRegisterBackgroundTool(tool);
});
const mockRemoveBackgroundTool = mock((id: string) => {
  const idx = registeredTools.findIndex((t) => t.id === id);
  if (idx !== -1) {
    registeredTools.splice(idx, 1);
  }
  return realRemoveBackgroundTool(id);
});
mock.module("../background-tool-registry.js", () => ({
  ...realRegistryNs,
  registerBackgroundTool: mockRegisterBackgroundTool,
  removeBackgroundTool: mockRemoveBackgroundTool,
  generateBackgroundToolId: mockGenerateBackgroundToolId,
  isBackgroundToolLimitReached: mockIsBackgroundToolLimitReached,
}));

const baseContext = {
  workingDir: process.env.CADET_WORKSPACE_DIR ?? "/tmp",
  conversationId: "conv-bg-test",
  trustClass: "guardian" as const,
  onOutput: () => {},
};

function waitForWake(
  mockFn: ReturnType<typeof mock>,
  timeoutMs = 10_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("timed out waiting for wakeAgentForOpportunity")),
      timeoutMs,
    );
    const check = () => {
      if (mockFn.mock.calls.length > 0) {
        clearTimeout(timer);
        return resolve();
      }
      setTimeout(check, 50);
    };
    check();
  });
}

describe("bash tool background mode", () => {
  beforeEach(() => {
    mockWakeAgentForOpportunity.mockClear();
    mockRegisterBackgroundTool.mockClear();
    mockRemoveBackgroundTool.mockClear();
    mockGenerateBackgroundToolId.mockClear();
    mockGenerateBackgroundToolId.mockReturnValue("bg-test1234");
    mockIsBackgroundToolLimitReached.mockClear();
    mockIsBackgroundToolLimitReached.mockReturnValue(false);
    registeredTools.length = 0;
  });

  afterEach(() => {
    registeredTools.length = 0;
  });

  test("background: true returns immediately with backgrounded payload", async () => {
    const result = await shellTool.execute(
      { command: "echo hello", activity: "test", background: true },
      baseContext,
    );

    expect(result.isError).toBe(false);
    const parsed = JSON.parse(result.content);
    expect(parsed.backgrounded).toBe(true);
    expect(parsed.id).toBe("bg-test1234");

    // Wait for background process to settle so it doesn't leak into later tests.
    await waitForWake(mockWakeAgentForOpportunity);
  });

  test("background process registers in the background tool registry", async () => {
    await shellTool.execute(
      { command: "echo hello", activity: "test", background: true },
      baseContext,
    );

    expect(mockRegisterBackgroundTool).toHaveBeenCalledTimes(1);
    const registered = mockRegisterBackgroundTool.mock.calls[0]![0];
    expect(registered.id).toBe("bg-test1234");
    expect(registered.toolName).toBe("bash");
    expect(registered.conversationId).toBe("conv-bg-test");
    expect(registered.command).toBe("echo hello");
    expect(typeof registered.cancel).toBe("function");

    // Wait for background process to settle so it doesn't leak into later tests.
    await waitForWake(mockWakeAgentForOpportunity);
  });

  test("background process completion triggers wakeAgentForOpportunity with stdout", async () => {
    await shellTool.execute(
      { command: "echo bg_output_12345", activity: "test", background: true },
      baseContext,
    );

    // Wait for the background process to complete and fire the wake.
    await waitForWake(mockWakeAgentForOpportunity);

    expect(mockRemoveBackgroundTool).toHaveBeenCalledWith("bg-test1234");
    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);

    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.conversationId).toBe("conv-bg-test");
    expect(wakeCall.source).toBe("background-tool");
    expect(wakeCall.hint).toContain("bg-test1234");
    expect(wakeCall.persistTriggerAsEvent).toBe(true);
    // Command stdout is fenced as untrusted output, not inlined in the hint.
    expect(wakeCall.untrustedOutput?.content).toContain("bg_output_12345");
    expect(wakeCall.untrustedOutput?.source).toBe("tool_result");
    // Durable completion record stamped onto the persisted wake.
    expect(wakeCall.backgroundToolCompletion?.id).toBe("bg-test1234");
    expect(wakeCall.backgroundToolCompletion?.status).toBe("completed");
    expect(wakeCall.backgroundToolCompletion?.exitCode).toBe(0);
  });

  test("failing background process delivers an error hint via wake", async () => {
    await shellTool.execute(
      { command: "exit 1", activity: "test", background: true },
      baseContext,
    );

    // Wait for the background process to complete.
    await waitForWake(mockWakeAgentForOpportunity);

    expect(mockRemoveBackgroundTool).toHaveBeenCalledWith("bg-test1234");
    expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);

    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    expect(wakeCall.conversationId).toBe("conv-bg-test");
    expect(wakeCall.source).toBe("background-tool");
    expect(wakeCall.hint).toContain("bg-test1234");
    // The command fails with exit code 1, so the hint should reflect failure
    expect(wakeCall.hint).toContain("exit=1");
    expect(wakeCall.backgroundToolCompletion?.id).toBe("bg-test1234");
    expect(wakeCall.backgroundToolCompletion?.status).toBe("failed");
    expect(wakeCall.backgroundToolCompletion?.exitCode).toBe(1);
  });

  test("cancelled background process wakes with the cancellation, not a completed result", async () => {
    await shellTool.execute(
      { command: "sleep 30", activity: "test", background: true },
      baseContext,
    );

    // User presses Stop: cancel aborts the run and kills the process.
    const registered = mockRegisterBackgroundTool.mock.calls[0]![0];
    registered.cancel();

    await waitForWake(mockWakeAgentForOpportunity);

    const wakeCall = mockWakeAgentForOpportunity.mock.calls[0]![0];
    // The wake must reflect the cancellation, not the generic "completed"
    // framing + SIGKILL-failed output the assistant used to receive — so it
    // matches the recorded/broadcast status and the inline card.
    expect(wakeCall.hint).toContain("bg-test1234");
    expect(wakeCall.hint).toContain("cancelled");
    expect(wakeCall.hint).not.toContain("completed");
    expect(wakeCall.untrustedOutput?.content).toContain("cancelled");
    expect(wakeCall.backgroundToolCompletion?.id).toBe("bg-test1234");
    expect(wakeCall.backgroundToolCompletion?.status).toBe("cancelled");
  });

  test("foreground mode still works when background is not set", async () => {
    const result = await shellTool.execute(
      { command: "echo foreground_test_789", activity: "test" },
      baseContext,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("foreground_test_789");
    // Background registry should not be touched for foreground commands
    expect(mockRegisterBackgroundTool).not.toHaveBeenCalled();
    expect(mockWakeAgentForOpportunity).not.toHaveBeenCalled();
  });

  for (const cronRunId of [undefined, null, "cron-run-123"]) {
    for (const outcome of ["completed", "failed", "cancelled"] as const) {
      test(`preserves originating schedule ${String(cronRunId)} on ${outcome}`, async () => {
        const context: ToolContext = {
          ...baseContext,
          cronRunId,
        };
        await shellTool.execute(
          {
            command:
              outcome === "cancelled"
                ? "sleep 30"
                : `sleep 0.1; exit ${outcome === "failed" ? "1" : "0"}`,
            activity: "test",
            background: true,
          },
          context,
        );
        context.cronRunId = "cron-run-later";
        expect(registeredTools[0]!.cronRunId).toBe(cronRunId ?? undefined);
        if (outcome === "cancelled") {
          registeredTools[0]!.cancel();
        }
        await waitForWake(mockWakeAgentForOpportunity);

        expect(mockWakeAgentForOpportunity).toHaveBeenCalledTimes(1);
        const wake = mockWakeAgentForOpportunity.mock.calls[0]![0];
        expect(wake.cronRunId).toBe(cronRunId ?? undefined);
        expect(wake.backgroundToolCompletion?.status).toBe(outcome);
      });
    }
  }
});
