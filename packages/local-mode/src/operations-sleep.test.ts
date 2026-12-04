import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Snapshot the real modules before mocking so the module-scoped `afterAll`
// below can restore them — bun runs every test file in one process with a
// shared loader, and `mock.restore()` does not undo `mock.module()`.
const realProcess = { ...(await import("./process")) };
const realDrain = { ...(await import("./remotes/local/drain")) };
const realGuardianToken = { ...(await import("./guardian-token")) };
const realDockerSleep = { ...(await import("./remotes/docker/sleep")) };
const realBasetenLifecycle = {
  ...(await import("./remotes/baseten/lifecycle")),
};
const realDaemonReadiness = { ...(await import("./daemon-readiness")) };

const isProcessAliveMock = mock(
  (_pidFile?: string): { alive: boolean; pid: number | null } => ({
    alive: false,
    pid: null,
  }),
);
const stopProcessByPidFileMock = mock(async () => true);
const drainAssistantMock = mock<typeof realDrain.drainAssistant>(
  async () => "drained",
);
const loadGuardianTokenMock = mock((): { accessToken: string } | null => ({
  accessToken: "test-guardian-token",
}));
const getGuardianAccessTokenMock = mock(
  async (): Promise<
    | { ok: true; accessToken: string }
    | { ok: false; status: number; error: string }
  > => ({ ok: true, accessToken: "test-guardian-token" }),
);
const sleepDockerMock = mock(async (): Promise<void> => {});
const sleepBasetenMock = mock(
  async (): Promise<
    { ok: true; kind: "remote" } | { ok: false; status: number; error: string }
  > => ({ ok: true, kind: "remote" }),
);
const isAssistantHealthyMock = mock(async (): Promise<boolean> => false);

mock.module("./daemon-readiness", () => ({
  ...realDaemonReadiness,
  isAssistantHealthy: isAssistantHealthyMock,
}));
mock.module("./process", () => ({
  ...realProcess,
  isProcessAlive: isProcessAliveMock,
  stopProcessByPidFile: stopProcessByPidFileMock,
}));
mock.module("./remotes/local/drain", () => ({
  ...realDrain,
  drainAssistant: drainAssistantMock,
}));
mock.module("./guardian-token", () => ({
  ...realGuardianToken,
  loadGuardianToken: loadGuardianTokenMock,
  getGuardianAccessToken: getGuardianAccessTokenMock,
}));
mock.module("./remotes/docker/sleep", () => ({
  ...realDockerSleep,
  sleepDocker: sleepDockerMock,
}));
mock.module("./remotes/baseten/lifecycle", () => ({
  ...realBasetenLifecycle,
  sleepBaseten: sleepBasetenMock,
}));

// Restore the real modules once this file finishes so the mocks above do not
// leak into other test files in the same `bun test` run.
afterAll(() => {
  mock.module("./process", () => realProcess);
  mock.module("./remotes/local/drain", () => realDrain);
  mock.module("./guardian-token", () => realGuardianToken);
  mock.module("./remotes/docker/sleep", () => realDockerSleep);
  mock.module("./remotes/baseten/lifecycle", () => realBasetenLifecycle);
  mock.module("./daemon-readiness", () => realDaemonReadiness);
});

// The subject resolves per test — see operations-wake.test.ts for why.
let sleepAssistant: typeof import("./operations/sleep").sleepAssistant;

import type { LockfileAssistant } from "./lockfile-contract";
import { readLockfile } from "./lockfile";
import type { SleepResult } from "./operations/sleep";
import { forwardOperatorRequest } from "./operations/routes";

/**
 * Dispatches through the real dispatcher — the rows are its internals, so
 * the tests speak the mount's API, not the match/run seam.
 */
const dispatch = (path: string, method = "GET"): Promise<Response | null> =>
  forwardOperatorRequest(
    new Request(`http://operator.test${path}`, { method }),
  );

let tmpDir: string;
let lockfilePath: string;

beforeEach(async () => {
  ({ sleepAssistant } = await import("./operations/sleep"));
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cadet-sleep-op-"));
  lockfilePath = path.join(tmpDir, "cadet", "lockfile.json");
  process.env.XDG_CONFIG_HOME = tmpDir;
  for (const m of [
    isProcessAliveMock,
    stopProcessByPidFileMock,
    drainAssistantMock,
    loadGuardianTokenMock,
    getGuardianAccessTokenMock,
    sleepDockerMock,
    isAssistantHealthyMock,
  ]) {
    m.mockReset();
  }
  isAssistantHealthyMock.mockResolvedValue(false);
  isProcessAliveMock.mockReturnValue({ alive: false, pid: null });
  stopProcessByPidFileMock.mockResolvedValue(true);
  drainAssistantMock.mockResolvedValue("drained");
  loadGuardianTokenMock.mockReturnValue({ accessToken: "test-guardian-token" });
  getGuardianAccessTokenMock.mockResolvedValue({
    ok: true,
    accessToken: "test-guardian-token",
  });
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const writeLockfile = (data: Record<string, unknown>): void => {
  fs.mkdirSync(path.dirname(lockfilePath), { recursive: true });
  fs.writeFileSync(lockfilePath, JSON.stringify(data));
};

const seedEntry = (entry: Record<string, unknown>) => {
  writeLockfile({ assistants: [entry], activeAssistant: null });
  return readLockfile().assistants[0]!;
};

const writeLeaseFile = (
  instanceDir: string,
  callSessionIds: string[],
): void => {
  fs.mkdirSync(instanceDir, { recursive: true });
  fs.writeFileSync(
    path.join(instanceDir, "active-call-leases.json"),
    JSON.stringify({
      version: 1,
      leases: callSessionIds.map((callSessionId) => ({
        callSessionId,
        providerCallSid: null,
        updatedAt: Date.now(),
      })),
    }),
  );
};

const localEntry = (overrides: Record<string, unknown> = {}) => ({
  assistantId: "asst-local",
  cloud: "local",
  port: 7830,
  instanceDir: tmpDir,
  ...overrides,
});

const stopCalls = (): Array<[string, string, unknown, number, unknown]> =>
  stopProcessByPidFileMock.mock.calls as never;

describe("sleepAssistant — the local stop core", () => {
  test("refuses without --force while an active call lease holds the assistant", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 12345 });
    writeLeaseFile(tmpDir, ["call-active-1", "call-active-2"]);

    const result = await sleepAssistant(entry, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error).toContain("call-active-1, call-active-2");
      expect(result.error).toContain("sleep --force");
    }
    expect(stopProcessByPidFileMock).not.toHaveBeenCalled();
  });

  test("proceeds when the assistant is not running even with a stale lease file", async () => {
    const entry = localEntry() as LockfileAssistant;
    writeLeaseFile(tmpDir, ["call-stale-1"]);
    stopProcessByPidFileMock.mockResolvedValue(false);

    const result = await sleepAssistant(entry, {});

    expect(result).toEqual({
      ok: true,
      kind: "services",
      services: {
        assistant: "not-running",
        gateway: "not-running",
        ces: "not-running",
      },
      notes: [],
      wasRunning: false,
    });
    // assistant + gateway + CES sibling
    expect(stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
  });

  test("default sleep passes the non-escalating service stopper with the right budgets", async () => {
    const entry = localEntry() as LockfileAssistant;

    await sleepAssistant(entry, {});

    expect(stopCalls()[0]).toEqual([
      path.join(tmpDir, "workspace", "cadet.pid"),
      "assistant",
      undefined,
      45_000,
      realProcess.stopProcessGracefully,
    ]);
    // The gateway's stop uses a longer timeout: it has a configurable drain
    // window (5s) before it exits.
    expect(stopCalls()[1]).toEqual([
      path.join(tmpDir, "gateway.pid"),
      "gateway",
      undefined,
      7000,
      realProcess.stopProcessGracefully,
    ]);
    // The CES sibling is stopped by its PID file; a no-op when absent.
    expect(stopCalls()[2]).toEqual([
      path.join(tmpDir, "ces.pid"),
      "credential-executor",
      undefined,
      45_000,
      realProcess.stopProcessGracefully,
    ]);
  });

  test("force stops the assistant even when an active call lease exists", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });
    writeLeaseFile(tmpDir, ["call-active-1"]);

    const result = await sleepAssistant(entry, { force: true });

    expect(result.ok).toBe(true);
    expect(stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
  });

  test("refuses the stop on windows — graceful-only shutdown is unsupported", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const result = await sleepAssistant(
        localEntry() as LockfileAssistant,
        {},
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.error).toContain("Windows");
      }
      expect(stopProcessByPidFileMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
    }
  });

  test("a failed graceful stop surfaces the stopper's message", async () => {
    const entry = localEntry() as LockfileAssistant;
    stopProcessByPidFileMock.mockRejectedValue(
      new Error("assistant did not stop gracefully."),
    );

    const result = await sleepAssistant(entry, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toContain("did not stop gracefully");
    }
  });

  test("the local leg narrates its own verdict through the log callback", async () => {
    const entry = localEntry() as LockfileAssistant;
    stopProcessByPidFileMock.mockImplementation(
      async (...args: unknown[]) => (args[1] as string) === "assistant",
    );
    const lines: string[] = [];

    const result = await sleepAssistant(entry, {
      reporter: {
        log: (line) => lines.push(line),
        warn: () => {},
        error: () => {},
        progress: () => {},
      },
    });

    expect(result.ok).toBe(true);
    expect(lines).toEqual(["Assistant stopped.", "Gateway is not running."]);
  });
});

describe("sleepAssistant — the --wait drain phase", () => {
  test("drains against the recorded gateway port before stopping", async () => {
    const entry = localEntry({ port: 9999 }) as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });

    const result = await sleepAssistant(entry, { wait: true });

    expect(drainAssistantMock).toHaveBeenCalledTimes(1);
    const opts = drainAssistantMock.mock.calls[0]![0];
    expect(opts.baseUrl).toBe("http://127.0.0.1:9999");
    expect(opts.token).toBe("test-guardian-token");
    // Bare --wait waits as long as it takes.
    expect(opts.deadlineAt).toBeNull();
    expect(stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
    expect(
      (result as Extract<SleepResult, { kind: "services" }>).notes,
    ).toEqual([]);
  });

  test("a duration bounds the wait with a deadline", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });

    const before = Date.now();
    await sleepAssistant(entry, { wait: true, waitMs: 90_000 });

    const opts = drainAssistantMock.mock.calls[0]![0];
    expect(opts.deadlineAt).toBeGreaterThanOrEqual(before + 89_000);
    expect(opts.deadlineAt).toBeLessThanOrEqual(Date.now() + 91_000);
  });

  test("a cancelled drain stops nothing and reports cancelled", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });
    drainAssistantMock.mockResolvedValue("cancelled");

    const result = await sleepAssistant(entry, { wait: true });

    expect(result).toEqual({ ok: true, cancelled: true, wasRunning: false });
    expect(stopProcessByPidFileMock).not.toHaveBeenCalled();
  });

  test("a cancelled drain narrates the cancel line through the log callback", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });
    drainAssistantMock.mockResolvedValue("cancelled");
    const lines: string[] = [];

    await sleepAssistant(entry, {
      wait: true,
      reporter: {
        log: (l) => lines.push(l),
        warn: () => {},
        error: () => {},
        progress: () => {},
      },
    });

    expect(lines).toEqual([
      "Waiting for the assistant to finish background work (Ctrl-C cancels)…",
      "Sleep cancelled — the assistant is still running.",
    ]);
  });

  test("skips the drain when the assistant is not running", async () => {
    const entry = localEntry() as LockfileAssistant;

    await sleepAssistant(entry, { wait: true });

    expect(drainAssistantMock).not.toHaveBeenCalled();
    expect(stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
  });

  test("skips the drain and notes it when no guardian token is available", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });
    loadGuardianTokenMock.mockReturnValue(null);

    const result = await sleepAssistant(entry, { wait: true });

    expect(drainAssistantMock).not.toHaveBeenCalled();
    expect(stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
    const notes = (result as Extract<SleepResult, { kind: "services" }>).notes;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("stopping without waiting");
  });

  test("a failed token lease degrades the same way", async () => {
    const entry = localEntry() as LockfileAssistant;
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 4321 });
    getGuardianAccessTokenMock.mockResolvedValue({
      ok: false,
      status: 401,
      error: "expired",
    });

    const result = await sleepAssistant(entry, { wait: true });

    expect(drainAssistantMock).not.toHaveBeenCalled();
    const notes = (result as Extract<SleepResult, { kind: "services" }>).notes;
    expect(notes).toHaveLength(1);
  });
});

describe("sleepAssistant — the dispatch", () => {
  test("docker entries stop their containers and report the pre-sleep liveness", async () => {
    const entry = {
      assistantId: "asst-docker",
      cloud: "docker",
      port: 7831,
    } as LockfileAssistant;
    isAssistantHealthyMock.mockResolvedValue(true);

    const result = await sleepAssistant(entry, {});

    expect(result).toEqual({
      ok: true,
      kind: "containers",
      wasRunning: true,
    });
    // The probe fires BEFORE the stop — the verdict is the pre-sleep state.
    expect(isAssistantHealthyMock).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "asst-docker" }),
    );
    expect(sleepDockerMock).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "asst-docker" }),
      expect.anything(),
    );
  });

  test("entries this machine cannot stop come back structured", async () => {
    const result = await sleepAssistant(
      { assistantId: "asst-cloud", cloud: "cloud" } as LockfileAssistant,
      {},
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.error).toBe(
        "'cadet sleep' is unsupported for a cloud assistant.",
      );
    }
  });
});

describe("the operator route table — the scoped surface's sleep arm", () => {
  test("foreign methods on the sleep path ride the proxy catch-all and never stop the entry", async () => {
    seedEntry({ assistantId: "asst-docker", cloud: "docker", port: 7831 });
    const realFetch = globalThis.fetch;
    globalThis.fetch = mock(
      async (input: unknown, init?: unknown) => new Response("gateway"),
    ) as unknown as typeof fetch;
    try {
      // The sleep row is POST-only; other methods on its path — and other
      // paths on any method, including the malformed decode and the bare
      // unscoped form — ride the ALL proxy row to the gateway, never the leg.
      for (const [path, method] of [
        ["/v1/assistants/asst-docker/sleep/", "DELETE"],
        ["/v1/assistants/asst-docker/retire/", "POST"],
        ["/v1/assistants/asst-docker/conversations", "POST"],
        ["/v1/assistants/%zz/sleep/", "POST"],
        ["/v1/assistants/", "DELETE"],
      ] as const) {
        await dispatch(path, method);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(sleepDockerMock).not.toHaveBeenCalled();
  });

  test("a host-executable entry is answered in process with a 204", async () => {
    seedEntry({
      assistantId: "asst-docker",
      cloud: "docker",
      port: 7831,
    });

    const response = await dispatch(
      "/v1/assistants/asst-docker/sleep/",
      "POST",
    );
    expect(response?.status).toBe(204);
    expect(sleepDockerMock).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "asst-docker" }),
      expect.anything(),
    );
  });

  test("a platform-hosted entry is refused with the operation's 400", async () => {
    seedEntry({ assistantId: "asst-cloud", cloud: "cloud" });

    const response = await dispatch("/v1/assistants/asst-cloud/sleep/", "POST");
    expect(response?.status).toBe(400);
    const body = (await response!.json()) as { detail: string };
    expect(body.detail).toBe(
      "'cadet sleep' is unsupported for a cloud assistant.",
    );
    expect(sleepDockerMock).not.toHaveBeenCalled();
  });

  test("an unknown id answers 404 from the dispatcher", async () => {
    const response = await dispatch(
      "/v1/assistants/no-such-assistant/sleep/",
      "POST",
    );
    expect(response?.status).toBe(404);
    expect(sleepDockerMock).not.toHaveBeenCalled();
  });

  test("a refused stop carries the operation's message and status", async () => {
    const instanceDir = path.join(tmpDir, "instance");
    seedEntry({
      assistantId: "asst-local",
      cloud: "local",
      port: 7830,
      instanceDir,
    });
    isProcessAliveMock.mockReturnValue({ alive: true, pid: 12345 });
    writeLeaseFile(instanceDir, ["call-active-1"]);

    const response = await dispatch("/v1/assistants/asst-local/sleep/", "POST");
    expect(response?.status).toBe(409);
    const body = (await response!.json()) as { detail: string };
    expect(body.detail).toContain("active phone calls");
  });
});

describe("sleepAssistant — the baseten arm", () => {
  const basetenEntry = (overrides: Record<string, unknown> = {}) =>
    ({
      assistantId: "asst-baseten",
      cloud: "baseten",
      name: "sbx-abc123",
      sandboxUrl: "https://sbx-abc123.b10.co",
      port: 7830,
      ...overrides,
    }) as LockfileAssistant;

  test("the sandbox's own `cadet sleep` runs, with the caller's flags", async () => {
    sleepBasetenMock.mockResolvedValue({ ok: true, kind: "remote" });
    const entry = seedEntry(batenSafe(basetenEntry()));
    const result = await sleepAssistant(entry, { force: true, wait: true });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe("remote");
    expect(sleepBasetenMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloud: "baseten" }),
      { force: true, wait: true },
    );
  });

  test("the leg's structured failure rides back with the was-running probe", async () => {
    sleepBasetenMock.mockResolvedValue({
      ok: false,
      status: 500,
      error: "'cadet sleep' inside the sandbox exited with 1.",
    });
    const entry = seedEntry(batenSafe(basetenEntry()));
    const result = await sleepAssistant(entry);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("inside the sandbox");
    expect(result.wasRunning).toBe(false);
  });
});

/** The lockfile's baseten schema is strict — seed through the parse. */
function batenSafe(entry: Record<string, unknown>): Record<string, unknown> {
  return entry;
}
