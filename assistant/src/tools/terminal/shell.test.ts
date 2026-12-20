import assert from "node:assert/strict";
import * as realChildProcess from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";
import { z } from "zod";

import { captureLogs } from "../../__tests__/helpers/capture-logs.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import type { WakeOptions } from "../../runtime/agent-wake.js";
import { setBroadcastOverrideForTesting } from "../../runtime/assistant-event-hub.js";
import { cesRecordBackend } from "../../security/ces-rpc-record-backend.js";
import { getWorkspacePluginsDir } from "../../util/layout.js";
import { isObjectRecord } from "../../util/object.js";
import type { BackgroundTool } from "../background-tool-registry.js";
import {
  _resetCredentialMetadataCacheForTests,
  upsertCredentialMetadata,
} from "../credentials/metadata-store.js";
import {
  MAX_OUTPUT_LENGTH,
  OUTPUT_TRUNCATED_TAG,
  SHELL_DID_NOT_START_MESSAGE,
} from "../shared/shell-output.js";
import type { ToolContext } from "../types.js";
import { buildBashEnv, buildSanitizedEnv } from "./safe-env.js";

// Narrow Node's overloaded spawn to the invocation used by shellTool.
const shellProcess: {
  spawn: (
    command: string,
    args: readonly string[],
    options: realChildProcess.SpawnOptions,
  ) => realChildProcess.ChildProcess;
} = realChildProcess;

interface LogCall {
  level: "info" | "warn" | "debug" | "error";
  fields: Record<string, unknown>;
  msg: string;
}
const logCalls: LogCall[] = [];

function recordLog(level: LogCall["level"]) {
  return (fields: Record<string, unknown> | string, msg?: string) => {
    if (typeof fields === "string") {
      logCalls.push({ level, fields: {}, msg: fields });
    } else {
      logCalls.push({ level, fields, msg: msg ?? "" });
    }
  };
}

captureLogs((level, args) => {
  if (
    (level === "info" ||
      level === "warn" ||
      level === "debug" ||
      level === "error") &&
    (typeof args[0] === "string" || isObjectRecord(args[0]))
  ) {
    recordLog(level)(
      args[0],
      typeof args[1] === "string" ? args[1] : undefined,
    );
  }
});

// --- Proxy session mocks ---
let mockActiveSession: { id: string; conversationId: string } | undefined;
let getOrStartSessionCalls: {
  conversationId: string;
  credentialIds: string[];
}[] = [];
let getSessionEnvCalls: string[] = [];

const MOCK_SESSION_ID = "mock-proxy-session-id";
const MOCK_PROXY_PORT = 9876;

mock.module("../network/script-proxy/index.js", () => ({
  getOrStartSession: async (
    conversationId: string,
    credentialIds: string[],
  ) => {
    getOrStartSessionCalls.push({ conversationId, credentialIds });
    if (
      mockActiveSession &&
      mockActiveSession.conversationId === conversationId
    ) {
      return {
        session: {
          id: mockActiveSession.id,
          conversationId,
          credentialIds,
          status: "active",
          createdAt: new Date(),
          port: MOCK_PROXY_PORT,
        },
        created: false,
      };
    }
    return {
      session: {
        id: MOCK_SESSION_ID,
        conversationId,
        credentialIds,
        status: "active",
        createdAt: new Date(),
        port: MOCK_PROXY_PORT,
      },
      created: true,
    };
  },
  getActiveSession: (conversationId: string) => {
    if (
      mockActiveSession &&
      mockActiveSession.conversationId === conversationId
    ) {
      return mockActiveSession;
    }
    return undefined;
  },
  getSessionEnv: (sessionId: string) => {
    getSessionEnvCalls.push(sessionId);
    return {
      HTTP_PROXY: `http://127.0.0.1:${MOCK_PROXY_PORT}`,
      HTTPS_PROXY: `http://127.0.0.1:${MOCK_PROXY_PORT}`,
      NO_PROXY: "localhost,127.0.0.1,::1",
      NODE_EXTRA_CA_CERTS: "/tmp/test-data/proxy-ca/ca.pem",
    };
  },
  ensureLocalCA: async () => {},
  issueLeafCert: async () => ({ cert: "", key: "" }),
  getCAPath: () => "/tmp/test-data/proxy-ca/ca.pem",
  getSessionsForConversation: () => [],
  stopAllSessions: async () => {},
}));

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
const wakes: WakeOptions[] = [];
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

function makeContext(workingDir = process.cwd()): ToolContext {
  return {
    workingDir,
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

const observabilityContext = {
  workingDir: process.env.CADET_WORKSPACE_DIR ?? "/tmp",
  conversationId: "conv-obs-test",
  trustClass: "guardian" as const,
  onOutput: () => {},
};

type LogPredicate = (call: LogCall) => boolean;

function findLog(predicate: LogPredicate): LogCall | undefined {
  return logCalls.find(predicate);
}

function waitForLog(
  predicate: LogPredicate,
  label: string,
  timeoutMs = 5_000,
): Promise<LogCall> {
  return new Promise<LogCall>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timed out waiting for ${label}`)),
      timeoutMs,
    );
    const check = () => {
      const hit = findLog(predicate);
      if (hit) {
        clearTimeout(timer);
        return resolve(hit);
      }
      setTimeout(check, 25);
    };
    check();
  });
}

const isExit = (mode: "foreground" | "background") => (c: LogCall) =>
  c.level === "info" &&
  c.msg === "Shell command exited" &&
  c.fields.mode === mode;

const isKill = (reason: string) => (c: LogCall) =>
  c.level === "warn" &&
  c.msg.startsWith("Shell process group SIGKILL") &&
  c.fields.reason === reason;

describe("shell observability logs", () => {
  beforeEach(() => {
    logCalls.length = 0;
    registeredTools.length = 0;
    mockGenerateBackgroundToolId.mockReturnValue("bg-obs-test");
  });

  afterEach(() => {
    logCalls.length = 0;
    registeredTools.length = 0;
  });

  test("foreground exit emits structured 'Shell command exited' info log", async () => {
    const result = await shellTool.execute(
      { command: "echo obs-foreground", activity: "test" },
      observabilityContext,
    );
    expect(result.isError).toBe(false);

    const exit = findLog(isExit("foreground"));
    expect(exit).toBeDefined();
    expect(exit!.fields.exitCode).toBe(0);
    expect(exit!.fields.signal).toBeNull();
    expect(exit!.fields.timedOut).toBe(false);
    expect(exit!.fields.conversationId).toBe("conv-obs-test");
    expect(exit!.fields.command).toBe("echo obs-foreground");
    expect(typeof exit!.fields.durationMs).toBe("number");
  });

  test("foreground timeout emits killTree warn + exit log with timedOut=true", async () => {
    const result = await shellTool.execute(
      { command: "sleep 30", activity: "test", timeout_seconds: 1 },
      observabilityContext,
    );
    expect(result.isError).toBe(true);

    const kill = findLog(isKill("timeout"));
    expect(kill).toBeDefined();
    expect(kill!.fields.command).toBe("sleep 30");
    expect(kill!.fields.conversationId).toBe("conv-obs-test");
    expect(typeof kill!.fields.groupPid).toBe("number");

    const exit = findLog(
      (c) => isExit("foreground")(c) && c.fields.timedOut === true,
    );
    expect(exit).toBeDefined();
  }, 10_000);

  test("background mode emits an exit log with mode='background' and the bg invocationId", async () => {
    await shellTool.execute(
      { command: "echo bg-obs", activity: "test", background: true },
      observabilityContext,
    );

    const exit = await waitForLog(
      (c) => isExit("background")(c) && c.fields.invocationId === "bg-obs-test",
      "background exit log",
    );
    expect(exit.fields.exitCode).toBe(0);
    expect(exit.fields.timedOut).toBe(false);
  });

  test("aborted foreground command emits killTree warn with reason='abort'", async () => {
    const controller = new AbortController();
    const execPromise = shellTool.execute(
      { command: "sleep 30", activity: "test" },
      { ...observabilityContext, signal: controller.signal },
    );

    // Abort once the child has been spawned. A microtask is enough; we
    // poll the log buffer up to 2 s for the warn so the test isn't
    // sensitive to scheduler jitter.
    setTimeout(() => controller.abort(), 50);

    await execPromise;

    const kill = await waitForLog(isKill("abort"), "abort kill log", 2_000);
    expect(kill.fields.command).toBe("sleep 30");
  });
});

describe("shell credentials and proxy sessions", () => {
  // Set up metadata store for credential resolution

  const ctx: ToolContext = {
    workingDir: "/tmp",
    conversationId: "test-conv",
    trustClass: "guardian",
  };

  // The awaited catalog write needs a live CES record backend: serve one over a
  // real socket so seeded credentials persist through the production path.
  const cesSession = startTestCesRecordServer();

  afterEach(async () => {
    cesSession.records.clear();
    cesSession.failSet = false;
    if (!cesSession.listening) {
      await cesSession.start();
    }
    await cesRecordBackend.close();
  });

  beforeEach(() => {
    _resetCredentialMetadataCacheForTests();
    getOrStartSessionCalls = [];
    getSessionEnvCalls = [];
    mockActiveSession = undefined;
  });

  describe("shell tool credential ref resolution", () => {
    test("service/field ref resolves to UUID and reaches session creation", async () => {
      const meta = await upsertCredentialMetadata("fal", "api_key", {
        allowedTools: ["bash"],
        injectionTemplates: [
          {
            hostPattern: "*.fal.ai",
            injectionType: "header",
            headerName: "Authorization",
            valuePrefix: "Key ",
          },
        ],
      });

      await shellTool.execute(
        {
          command: "echo hello",
          reason: "test",
          network_mode: "proxied",
          credential_ids: ["fal/api_key"],
        },
        ctx,
      );

      // Should have called getOrStartSession with the resolved UUID
      expect(getOrStartSessionCalls).toHaveLength(1);
      const callArgs = getOrStartSessionCalls[0];
      expect(callArgs.credentialIds).toEqual([meta.credentialId]);
    });

    test("UUID ref remains supported", async () => {
      const meta = await upsertCredentialMetadata("github", "token", {
        allowedTools: ["bash"],
      });

      await shellTool.execute(
        {
          command: "echo hello",
          reason: "test",
          network_mode: "proxied",
          credential_ids: [meta.credentialId],
        },
        ctx,
      );

      expect(getOrStartSessionCalls).toHaveLength(1);
      const callArgs = getOrStartSessionCalls[0];
      expect(callArgs.credentialIds).toEqual([meta.credentialId]);
    });

    test("unknown ref fails fast before spawning", async () => {
      const result = await shellTool.execute(
        {
          command: "echo hello",
          reason: "test",
          network_mode: "proxied",
          credential_ids: ["nonexistent/key"],
        },
        ctx,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("unknown credential reference");
      expect(result.content).toContain("nonexistent/key");
      // Conversation should NOT have been created
      expect(getOrStartSessionCalls).toHaveLength(0);
    });

    test("mixed known+unknown refs fails fast (no partial execution)", async () => {
      await upsertCredentialMetadata("fal", "api_key", {
        allowedTools: ["bash"],
      });

      const result = await shellTool.execute(
        {
          command: "echo hello",
          reason: "test",
          network_mode: "proxied",
          credential_ids: ["fal/api_key", "unknown/ref"],
        },
        ctx,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("unknown credential reference");
      expect(result.content).toContain("unknown/ref");
      expect(getOrStartSessionCalls).toHaveLength(0);
    });

    test("duplicate refs are deduped", async () => {
      const meta = await upsertCredentialMetadata("fal", "api_key", {
        allowedTools: ["bash"],
      });

      await shellTool.execute(
        {
          command: "echo hello",
          reason: "test",
          network_mode: "proxied",
          credential_ids: ["fal/api_key", meta.credentialId],
        },
        ctx,
      );

      expect(getOrStartSessionCalls).toHaveLength(1);
      const callArgs = getOrStartSessionCalls[0];
      // Should be deduped to a single UUID
      expect(callArgs.credentialIds).toEqual([meta.credentialId]);
    });

    test("non-proxied mode passes refs through without resolution", async () => {
      // In non-proxied mode, credential_ids are ignored for proxy but still collected
      const result = await shellTool.execute(
        {
          command: "echo hello",
          reason: "test",
          network_mode: "off",
          credential_ids: ["unknown/ref"],
        },
        ctx,
      );

      // Should not fail — credential resolution only happens in proxied mode
      expect(result.isError).toBeFalsy();
      expect(getOrStartSessionCalls).toHaveLength(0);
    });

    test("credential with allowedTools excluding bash is denied for proxied shell", async () => {
      await upsertCredentialMetadata("vercel", "api_token", {
        allowedTools: ["publish_page"],
        injectionTemplates: [
          {
            hostPattern: "api.vercel.com",
            injectionType: "header",
            headerName: "Authorization",
            valuePrefix: "Bearer ",
          },
        ],
      });

      const result = await shellTool.execute(
        {
          command: "curl https://api.vercel.com/v1/projects",
          activity: "test",
          network_mode: "proxied",
          credential_ids: ["vercel/api_token"],
        },
        ctx,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("credential tool policy denied");
      expect(result.content).toContain("not bash");
      // Must not call getOrStartSession — policy denial happens before session creation
      expect(getOrStartSessionCalls).toHaveLength(0);
    });

    test("credential with allowedTools including bash starts proxied session", async () => {
      const meta = await upsertCredentialMetadata("deploy_svc", "api_key", {
        allowedTools: ["bash"],
        injectionTemplates: [
          {
            hostPattern: "*.deploy-svc.io",
            injectionType: "header",
            headerName: "Authorization",
            valuePrefix: "Bearer ",
          },
        ],
      });

      await shellTool.execute(
        {
          command: "echo deploy",
          activity: "test",
          network_mode: "proxied",
          credential_ids: ["deploy_svc/api_key"],
        },
        ctx,
      );

      // Session should be created with the resolved credential ID
      expect(getOrStartSessionCalls).toHaveLength(1);
      const callArgs = getOrStartSessionCalls[0];
      expect(callArgs.credentialIds).toEqual([meta.credentialId]);
    });

    test("mixed allowed and denied credentials fail the whole command before session creation", async () => {
      await upsertCredentialMetadata("allowed_svc", "token", {
        allowedTools: ["bash"],
      });
      await upsertCredentialMetadata("denied_svc", "token", {
        allowedTools: ["publish_page"],
      });

      const result = await shellTool.execute(
        {
          command: "echo mixed",
          activity: "test",
          network_mode: "proxied",
          credential_ids: ["allowed_svc/token", "denied_svc/token"],
        },
        ctx,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("credential tool policy denied");
      expect(result.content).toContain("denied_svc/token");
      expect(result.content).toContain("not bash");
      // Must not call getOrStartSession — even one denied credential blocks the whole command
      expect(getOrStartSessionCalls).toHaveLength(0);
    });
  });

  describe("shell tool proxy mode", () => {
    const originalSpawn = realChildProcess.spawn;

    // Track spawn calls to inspect env vars passed to child processes
    const spawnCalls: {
      command: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv | undefined;
    }[] = [];
    const spawnSpy = (
      command: string,
      args: readonly string[],
      options?: realChildProcess.SpawnOptions,
    ) => {
      spawnCalls.push({
        command,
        args,
        env: options?.env ? { ...options.env } : undefined,
      });
      return options
        ? originalSpawn(command, args, options)
        : originalSpawn(command, args);
    };

    beforeEach(() => {
      spyOn(shellProcess, "spawn").mockImplementation(spawnSpy);
    });
    afterEach(() => {
      spyOn(shellProcess, "spawn").mockRestore();
      spawnCalls.length = 0;
    });

    test("default mode does not inject proxy env vars", async () => {
      const result = await shellTool.execute({ command: "echo hello" }, ctx);

      expect(result.isError).toBe(false);
      expect(getOrStartSessionCalls).toHaveLength(0);

      const lastCall = spawnCalls[spawnCalls.length - 1];
      expect(lastCall.env?.HTTP_PROXY).toBeUndefined();
      expect(lastCall.env?.HTTPS_PROXY).toBeUndefined();
    });

    test("network_mode=off does not inject proxy env vars", async () => {
      const result = await shellTool.execute(
        { command: "echo hello", network_mode: "off" },
        ctx,
      );

      expect(result.isError).toBe(false);
      expect(getOrStartSessionCalls).toHaveLength(0);

      const lastCall = spawnCalls[spawnCalls.length - 1];
      expect(lastCall.env?.HTTP_PROXY).toBeUndefined();
    });

    test("network_mode=proxied creates session and injects proxy env", async () => {
      const meta = await upsertCredentialMetadata("test", "api_key", {
        allowedTools: ["bash"],
      });
      const result = await shellTool.execute(
        {
          command: "echo proxied",
          network_mode: "proxied",
          credential_ids: [meta.credentialId],
        },
        ctx,
      );

      expect(result.isError).toBe(false);

      // Conversation acquired via getOrStartSession
      expect(getOrStartSessionCalls).toHaveLength(1);
      expect(getOrStartSessionCalls[0].conversationId).toBe("test-conv");
      expect(getOrStartSessionCalls[0].credentialIds).toEqual([
        meta.credentialId,
      ]);

      // Env injection
      const lastCall = spawnCalls[spawnCalls.length - 1];
      expect(lastCall.env?.HTTP_PROXY).toBe(
        `http://127.0.0.1:${MOCK_PROXY_PORT}`,
      );
      expect(lastCall.env?.HTTPS_PROXY).toBe(
        `http://127.0.0.1:${MOCK_PROXY_PORT}`,
      );
      expect(lastCall.env?.NO_PROXY).toBe("localhost,127.0.0.1,::1");
      expect(lastCall.env?.NODE_EXTRA_CA_CERTS).toBe(
        "/tmp/test-data/proxy-ca/ca.pem",
      );

      // Conversation is NOT stopped after command — idle timer handles cleanup
      expect(getSessionEnvCalls).toHaveLength(1);
      expect(getSessionEnvCalls[0]).toBe(MOCK_SESSION_ID);
    });

    test("proxied mode reuses existing active session", async () => {
      mockActiveSession = {
        id: "existing-session-id",
        conversationId: "test-conv",
      };

      const result = await shellTool.execute(
        { command: "echo reuse", network_mode: "proxied" },
        ctx,
      );

      expect(result.isError).toBe(false);

      // getOrStartSession is still called — it internally returns the existing session
      expect(getOrStartSessionCalls).toHaveLength(1);

      // Should get env from existing session
      expect(getSessionEnvCalls).toHaveLength(1);
      expect(getSessionEnvCalls[0]).toBe("existing-session-id");

      // Should still inject proxy env
      const lastCall = spawnCalls[spawnCalls.length - 1];
      expect(lastCall.env?.HTTP_PROXY).toBeDefined();
    });

    test("safe env vars are preserved alongside proxy vars", async () => {
      const meta = await upsertCredentialMetadata("test", "api_key", {
        allowedTools: ["bash"],
      });
      const result = await shellTool.execute(
        {
          command: "echo env-merge",
          network_mode: "proxied",
          credential_ids: [meta.credentialId],
        },
        ctx,
      );

      expect(result.isError).toBe(false);

      const lastCall = spawnCalls[spawnCalls.length - 1];
      // Safe env vars should still be present
      expect(lastCall.env?.PATH).toBeDefined();
      expect(lastCall.env?.HOME).toBeDefined();
      // Proxy vars should also be present
      expect(lastCall.env?.HTTP_PROXY).toBeDefined();
      expect(lastCall.env?.HTTPS_PROXY).toBeDefined();
    });

    test("schema includes network_mode and credential_ids", () => {
      const def = shellTool;
      expect(def.input_schema.properties).toHaveProperty("network_mode");
      expect(def.input_schema.properties).toHaveProperty("credential_ids");
    });
  });
});

describe("Shell tool input validation", () => {
  const baseContext = {
    workingDir: process.env.CADET_WORKSPACE_DIR!,
    conversationId: "test-conv-1",
    trustClass: "guardian" as const,
    onOutput: () => {},
  };

  test("rejects empty command", async () => {
    const result = await shellTool.execute(
      { command: "", reason: "test" },
      baseContext,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "bash"');
    expect(result.content).toContain(
      "command: Too small: expected string to have >=1 characters",
    );
  });

  test("rejects non-string command", async () => {
    const result = await shellTool.execute(
      { command: 123, reason: "test" },
      baseContext,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "bash"');
    expect(result.content).toContain(
      "command: Invalid input: expected string, received number",
    );
  });

  test("rejects command with null bytes", async () => {
    const result = await shellTool.execute(
      { command: "echo hello\0world", reason: "test" },
      baseContext,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("null bytes");
  });

  test("rejects missing command", async () => {
    const result = await shellTool.execute({ reason: "test" }, baseContext);
    expect(result.isError).toBe(true);
    expect(result.content).toContain('Invalid input for tool "bash"');
    expect(result.content).toContain(
      "command: Invalid input: expected string, received undefined",
    );
  });

  test("executes simple command successfully", async () => {
    const result = await shellTool.execute(
      { command: "echo test_output_12345", reason: "testing" },
      baseContext,
    );
    expect(result.isError).toBe(false);
    expect(result.content).toContain("test_output_12345");
  });

  test("returns error for failed command", async () => {
    const result = await shellTool.execute(
      { command: "false", reason: "testing failure" },
      baseContext,
    );
    expect(result.isError).toBe(true);
  });

  test("default network mode is off", async () => {
    // When network_mode is not specified, it should default to 'off'.
    // Verify by checking that the proxy session is never started — the
    // observable effect of network_mode defaulting to 'off'.
    getOrStartSessionCalls = [];
    const result = await shellTool.execute(
      { command: "echo network_default", reason: "testing" },
      baseContext,
    );
    expect(result.isError).toBe(false);
    expect(getOrStartSessionCalls).toHaveLength(0);
  });

  test("tool definition includes required schema fields", () => {
    const def = shellTool;
    const schema = z
      .looseObject({
        required: z.array(z.string()),
        properties: jsonObjectSchema,
      })
      .parse(def.input_schema);
    expect(def.name).toBe("bash");
    expect(schema.required).toContain("command");
    expect(schema.required).toContain("activity");
    expect(schema.properties.command).toBeDefined();
    expect(schema.properties.timeout_seconds).toBeDefined();
    expect(schema.properties.network_mode).toBeDefined();
    expect(schema.properties.credential_ids).toBeDefined();
  });
});

describe("AbortSignal handling", () => {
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
  describe("bash (sandboxed) shell tool — process cleanup on AbortSignal", () => {
    test("kills child process when signal fires mid-execution", async () => {
      const { shellTool: bashTool } = await import("./shell.js");

      const dir = makeTempDir();
      const ac = new AbortController();

      const promise = bashTool.execute(
        { command: "sleep 30", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      await new Promise((r) => setTimeout(r, 100));
      ac.abort();

      const result = await promise;
      expect(result.isError).toBe(true);
    });

    test("kills child process immediately when signal is pre-aborted", async () => {
      const { shellTool: bashTool } = await import("./shell.js");

      const dir = makeTempDir();
      const ac = new AbortController();
      ac.abort();

      const result = await bashTool.execute(
        { command: "sleep 30", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      expect(result.isError).toBe(true);
    });

    test("short command completes normally with a non-aborted signal attached", async () => {
      const { shellTool: bashTool } = await import("./shell.js");

      const dir = makeTempDir();
      const ac = new AbortController();

      const result = await bashTool.execute(
        { command: "echo hello-world", reason: "test" },
        makeToolContext(dir, ac.signal),
      );

      expect(result.isError).toBe(false);
      expect(result.content).toContain("hello-world");
      ac.abort(); // cleanup after success
    });
  });
});

describe("bash launch failures are not success", () => {
  function fakeChild(): realChildProcess.ChildProcess {
    const child = new realChildProcess.ChildProcess();
    Object.defineProperties(child, {
      stdout: { value: new PassThrough() },
      stderr: { value: new PassThrough() },
    });
    child.kill = () => true;
    return child;
  }

  function closeWithoutStart(): ReturnType<typeof realChildProcess.spawn> {
    const child = fakeChild();
    queueMicrotask(() => {
      child.emit("close", 0, null);
    });
    return child;
  }

  function spawnError(
    err: NodeJS.ErrnoException,
  ): ReturnType<typeof realChildProcess.spawn> {
    const child = fakeChild();
    queueMicrotask(() => {
      child.emit("error", err);
    });
    return child;
  }

  let workingDir = "";

  beforeEach(() => {
    wakes.length = 0;

    workingDir = mkdtempSync(join(tmpdir(), "bash-launch-"));
  });

  afterEach(() => {
    spyOn(shellProcess, "spawn").mockRestore();
    rmSync(workingDir, { recursive: true, force: true });
  });

  test("a close with exit 0 and no process start is an error, not command_completed", async () => {
    spyOn(shellProcess, "spawn").mockImplementation(closeWithoutStart);
    const proof = join(workingDir, "proof.txt");

    const result = await shellTool.execute(
      {
        command: "printf ran > proof.txt",
        activity: "test",
      },
      makeContext(workingDir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe(SHELL_DID_NOT_START_MESSAGE);
    expect(result.content).not.toContain("<command_completed />");
    expect(existsSync(proof)).toBe(false);
    expect(realChildProcess.spawn).toHaveBeenCalledTimes(1);
  });

  test("a failed spawn of the shell is an error", async () => {
    spyOn(shellProcess, "spawn").mockImplementation(() => {
      const err: NodeJS.ErrnoException = new Error(
        "spawn powershell.exe ENOENT",
      );
      err.code = "ENOENT";
      return spawnError(err);
    });

    const result = await shellTool.execute(
      {
        command: "assistant browser --help",
        activity: "test",
      },
      makeContext(workingDir),
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain("Error spawning command");
    expect(result.content).toContain("The command was not found");
    expect(result.content).not.toContain("<command_completed />");
    expect(existsSync(join(workingDir, "help.txt"))).toBe(false);
  });

  for (const cronRunId of [undefined, null, "cron-run-123"]) {
    test(`preserves originating schedule ${String(cronRunId)} on background spawn error`, async () => {
      const child = fakeChild();
      spyOn(shellProcess, "spawn").mockImplementation(() => child);
      const context = { ...makeContext(workingDir), cronRunId };
      await shellTool.execute(
        { command: "echo hello", activity: "test", background: true },
        context,
      );
      context.cronRunId = "cron-run-later";
      child.emit("error", new Error("spawn ENOENT"));
      child.emit("close", null, null);

      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.cronRunId).toBe(cronRunId ?? undefined);
      expect(wakes[0]!.backgroundToolCompletion?.status).toBe("failed");
    });
  }
});

describe("plugin executables in Bash", () => {
  const roots: string[] = [];

  function install(prefix: string): string {
    mkdirSync(getWorkspacePluginsDir(), { recursive: true });
    const dir = mkdtempSync(join(getWorkspacePluginsDir(), prefix));
    roots.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: prefix }));
    mkdirSync(join(dir, "bin"));
    return dir;
  }

  afterEach(() => {
    for (const dir of roots.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "tracks install, disable, re-enable and uninstall",
    async () => {
      const dir = install("gym");
      const executable = join(dir, "bin", "gym");
      writeFileSync(executable, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
      const run = () =>
        shellTool.execute({ command: "gym lessons propose" }, makeContext());
      expect((await run()).content).toContain("lessons propose");
      const disabled = join(dir, ".disabled");
      writeFileSync(disabled, "");
      expect((await run()).isError).toBe(true);
      rmSync(disabled);
      expect((await run()).content).toContain("lessons propose");
      rmSync(dir, { recursive: true });
      expect((await run()).isError).toBe(true);
    },
  );

  test("keeps existing commands first and orders plugins by install path", () => {
    const last = join(install("zulu"), "bin");
    const first = join(install("alpha"), "bin");
    const original = buildSanitizedEnv().PATH;
    expect(buildBashEnv().PATH).toBe([original, first, last].join(delimiter));
    expect(buildSanitizedEnv().PATH).toBe(original);
  });

  test("does not make plugin bins the only search path when PATH is unset", () => {
    const bin = join(install("minimal"), "bin");
    const original = process.env.PATH;
    try {
      delete process.env.PATH;
      expect(buildBashEnv().PATH).not.toBe(bin);
    } finally {
      if (original !== undefined) {
        process.env.PATH = original;
      }
    }
  });

  test("skips invalid manifests and bin links into another plugin", () => {
    const invalid = install("broken");
    writeFileSync(join(invalid, "package.json"), "{");
    const link = join(install("linked"), "bin");
    rmSync(link, { recursive: true });
    symlinkSync(join(invalid, "bin"), link, "junction");
    const paths = buildBashEnv().PATH.split(delimiter);
    expect(paths).not.toContain(link);
    expect(paths).not.toContain(join(invalid, "bin"));
  });
});
