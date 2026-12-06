import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import * as sleepOps from "./sleep";
import * as wakeOps from "./wake";
import * as retireOps from "./retire";
import * as backupOps from "../backup-ops";
import * as readiness from "../daemon-readiness";
import * as lookup from "./lookup";
import * as localTeleport from "../remotes/local/teleport";
import * as dockerTeleport from "../remotes/docker/teleport";
import type { LockfileAssistant } from "../lockfile-contract";
import { teleportAssistant } from "./teleport";

import type {} from "./sleep";

import { afterEach, describe, mock } from "bun:test";
import type {} from "./sleep";

const sleepLeg = spyOn(sleepOps, "sleepAssistant");
const wakeLeg = spyOn(wakeOps, "wakeAssistant");
const retireLeg = spyOn(retireOps, "retireAssistant");
const createBackupSpy = spyOn(backupOps, "createBackup");
const pruneSpy = spyOn(backupOps, "pruneOldBackups").mockImplementation(
  (() => {}) as never,
);
const healthSpy = spyOn(readiness, "checkHealth");
const findAssistant = spyOn(lookup, "findAssistant");

const source: LockfileAssistant = {
  assistantId: "source",
  cloud: "local",
  port: 7830,
};

let order: string[];
let running: Map<string, boolean>;

beforeEach(() => {
  order = [];
  running = new Map([["source", true]]);
  for (const spy of [
    sleepLeg,
    wakeLeg,
    retireLeg,
    createBackupSpy,
    healthSpy,
    findAssistant,
  ]) {
    spy.mockReset();
  }
  findAssistant.mockReturnValue(null);
  sleepLeg.mockImplementation(async (entry) => {
    order.push(`sleep:${entry.assistantId}`);
    const wasRunning = running.get(entry.assistantId) ?? false;
    running.set(entry.assistantId, false);
    return {
      ok: true,
      wasRunning,
      kind: "services",
      services: {
        assistant: wasRunning ? "stopped" : "not-running",
        gateway: wasRunning ? "stopped" : "not-running",
        ces: wasRunning ? "stopped" : "not-running",
      },
      notes: [],
    } as never;
  });
  wakeLeg.mockImplementation(async (entry) => {
    order.push(`wake:${entry.assistantId}`);
    running.set(entry.assistantId, true);
    return { ok: true };
  });
  retireLeg.mockImplementation(async (entry) => {
    order.push(`retire:${entry.assistantId}`);
    return { ok: true };
  });
  createBackupSpy.mockImplementation(async (assistantId) => {
    order.push(`backup:${assistantId}`);
    return `/backups/${assistantId}-pre-teleport.tar.gz`;
  });
  healthSpy.mockImplementation(async (entry: LockfileAssistant) =>
    running.get(entry.assistantId)
      ? ({ version: "0.0.1", status: "healthy", authenticated: true } as never)
      : ({
          version: undefined,
          status: "unreachable",
          authenticated: true,
        } as never),
  );
});
afterAll(() => {
  for (const spy of [
    sleepLeg,
    wakeLeg,
    retireLeg,
    createBackupSpy,
    pruneSpy,
    healthSpy,
    findAssistant,
  ]) {
    spy.mockRestore();
  }
});

// ---------------------------------------------------------------------------
// the ideal path: sleep -> backup -> move (retire + init) -> wake
// ---------------------------------------------------------------------------

test("a docker move sleeps, backs up, retires the source, initializes the same-named target, and wakes it", async () => {
  const dockerInit = spyOn(dockerTeleport, "initializeDockerTeleportTarget");
  const fresh = { ...source, cloud: "docker" as const };
  dockerInit.mockImplementation(async (instanceName) => {
    order.push(`init:docker:${instanceName}`);
    return fresh;
  });
  try {
    const result = await teleportAssistant({
      source,
      target: "docker",
    });

    // The assistant keeps its name across the move.
    expect(result).toEqual({
      ok: true,
      sourceId: "source",
      targetId: "source",
    });
    // The transferred archive is the exact stopped-source safety tar; the
    // source is already retired by the time the target wakes.
    expect(dockerInit).toHaveBeenCalledWith(
      "source",
      "/backups/source-pre-teleport.tar.gz",
      expect.objectContaining({ log: expect.any(Function) }),
    );
    expect(order).toEqual([
      "sleep:source",
      "backup:source",
      "retire:source",
      "init:docker:source",
      "wake:source",
    ]);
    expect(pruneSpy).toHaveBeenCalledWith("source", 3, "pre-teleport");
  } finally {
    dockerInit.mockRestore();
  }
});

test("a local move rides the local init arm", async () => {
  const localInit = spyOn(localTeleport, "initializeLocalTeleportTarget");
  const dockerSource = { ...source, cloud: "docker" as const };
  localInit.mockImplementation(async (instanceName) => {
    order.push(`init:local:${instanceName}`);
    return { ...source };
  });
  try {
    const result = await teleportAssistant({
      source: dockerSource,
      target: "local",
    });

    expect(result.ok).toBe(true);
    expect(order).toEqual([
      "sleep:source",
      "backup:source",
      "retire:source",
      "init:local:source",
      "wake:source",
    ]);
  } finally {
    localInit.mockRestore();
  }
});

// ---------------------------------------------------------------------------
// the refusals that run before anything stops
// ---------------------------------------------------------------------------

test("a cloud destination refuses before any host operation", async () => {
  const result = await teleportAssistant({
    source,
    target: "cloud",
  });
  expect(result).toEqual({
    ok: false,
    status: 400,
    error:
      "Cloud teleport is unavailable until cloud root archive transfer is supported. No installation was changed.",
  });
  expect(order).toEqual([]);
});

test("an apple-container source refuses before any host operation", async () => {
  const result = await teleportAssistant({
    source: { ...source, cloud: "apple-container" } as never,
    target: "docker",
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain(
      "Teleport is not yet supported for this remote",
    );
  }
  expect(order).toEqual([]);
});

test("the same remote refuses before any host operation", async () => {
  const result = await teleportAssistant({
    source,
    target: "local",
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("Cannot teleport between two local");
    expect(result.error).toContain("different remotes");
  }
  expect(order).toEqual([]);
});

test("a multi-patch downgrade fails before shutdown", async () => {
  healthSpy.mockImplementation(
    async () =>
      ({ version: "1.2.3", status: "healthy", authenticated: true }) as never,
  );
  const result = await teleportAssistant({
    source,
    target: "docker",
  });

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("older than source");
  }
  expect(order).toEqual([]);
});

// ---------------------------------------------------------------------------
// the failure rewinds what it can
// ---------------------------------------------------------------------------

test("a source backup failure wakes the source and moves nothing", async () => {
  createBackupSpy.mockResolvedValue(null);
  const result = await teleportAssistant({
    source,
    target: "docker",
  });

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("Could not capture 'source'");
  }
  expect(order).toEqual(["sleep:source", "wake:source"]);
});

test("a failed graceful shutdown aborts with sleep's own error", async () => {
  sleepLeg.mockImplementation(
    async () =>
      ({
        ok: false,
        status: 500,
        error: "the process tree refused to stop",
        wasRunning: true,
      }) as never,
  );
  const result = await teleportAssistant({
    source,
    target: "docker",
  });

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("the process tree refused to stop");
  }
  expect(order).toEqual([]);
});

test("a failed source retirement wakes the source and moves nothing", async () => {
  retireLeg.mockImplementation(async (entry) => {
    order.push(`retire:${entry.assistantId}`);
    return { ok: false, status: 500, error: "the instance dir held on" };
  });
  const result = await teleportAssistant({
    source,
    target: "docker",
  });

  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toContain("the instance dir held on");
  }
  expect(order).toEqual([
    "sleep:source",
    "backup:source",
    "retire:source",
    "wake:source",
  ]);
});

test("a failed init cleans the half-built target up and reports the archive", async () => {
  const dockerInit = spyOn(dockerTeleport, "initializeDockerTeleportTarget");
  dockerInit.mockImplementation(async () => {
    throw new Error("the volumes refused to form");
  });
  try {
    const result = await teleportAssistant({
      source,
      target: "docker",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("the volumes refused to form");
    }
    // The source is already retired and nothing was built — the archive is
    // the recovery path.
    expect(order).toEqual(["sleep:source", "backup:source", "retire:source"]);
  } finally {
    dockerInit.mockRestore();
  }
});

test("an init whose save landed before the throw cleans the half-built target up", async () => {
  const dockerInit = spyOn(dockerTeleport, "initializeDockerTeleportTarget");
  dockerInit.mockImplementation(async () => {
    // The save landed (the record exists again) before the leg died.
    findAssistant.mockReturnValue({ ...source, cloud: "docker" } as never);
    throw new Error("died after the save");
  });
  try {
    const result = await teleportAssistant({
      source,
      target: "docker",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("died after the save");
    }
    expect(order).toEqual([
      "sleep:source",
      "backup:source",
      "retire:source",
      "sleep:source",
      "retire:source",
    ]);
  } finally {
    dockerInit.mockRestore();
  }
});

test("a failed wake cleans the target up", async () => {
  const dockerInit = spyOn(dockerTeleport, "initializeDockerTeleportTarget");
  dockerInit.mockImplementation(async (instanceName) => ({
    ...source,
    cloud: "docker" as const,
    assistantId: instanceName,
  }));
  wakeLeg.mockImplementation(async (entry) => {
    order.push(`wake:${entry.assistantId}`);
    return { ok: false, status: 503, error: "the gateway refused to start" };
  });
  try {
    const result = await teleportAssistant({
      source,
      target: "docker",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("the gateway refused to start");
    }
    expect(order).toEqual([
      "sleep:source",
      "backup:source",
      "retire:source",
      "wake:source",
      "sleep:source",
      "retire:source",
    ]);
  } finally {
    dockerInit.mockRestore();
  }
});

test("an originally sleeping source stays asleep on a pre-move failure", async () => {
  running.set("source", false);
  createBackupSpy.mockResolvedValue(null);
  const result = await teleportAssistant({
    source,
    target: "docker",
  });

  expect(result.ok).toBe(false);
  expect(order).toEqual(["sleep:source"]);
});

// merged from packages/local-mode/src/operations-restart.test.ts
const operations_restart__sleepLeg = spyOn(sleepOps, "sleepAssistant");
const operations_restart__wakeLeg = spyOn(wakeOps, "wakeAssistant");

const operations_restart__okSleep = (
  overrides: Partial<SleepResult> = {},
): SleepResult =>
  ({
    ok: true,
    kind: "services",
    services: { assistant: "stopped", gateway: "stopped", ces: "stopped" },
    notes: [],
    wasRunning: true,
    ...overrides,
  }) as SleepResult;

beforeEach(() => {
  operations_restart__sleepLeg.mockReset();
  operations_restart__wakeLeg.mockReset();
  operations_restart__sleepLeg.mockResolvedValue(operations_restart__okSleep());
  operations_restart__wakeLeg.mockResolvedValue({ ok: true });
});
afterAll(() => {
  for (const spy of [operations_restart__sleepLeg, operations_restart__wakeLeg])
    spy.mockRestore();
});

const operations_restart__entry: LockfileAssistant = {
  assistantId: "test",
  cloud: "local",
  port: 7830,
};

test("restart sleeps then wakes the same operations_restart__entry", async () => {
  const result = await restartAssistant({ operations_restart__entry });

  expect(result.ok).toBe(true);
  expect(operations_restart__sleepLeg).toHaveBeenCalledTimes(1);
  expect(operations_restart__wakeLeg).toHaveBeenCalledTimes(1);
  expect(operations_restart__wakeLeg).toHaveBeenCalledWith(
    operations_restart__entry,
  );
  const [report] = result.reports;
  expect(report.assistantId).toBe("test");
  expect(report.sleep.ok).toBe(true);
  expect(report.wake?.ok).toBe(true);
  const callOrder = [
    operations_restart__sleepLeg.mock.calls[0]?.[0].assistantId,
    operations_restart__wakeLeg.mock.calls[0]?.[0].assistantId,
  ];
  expect(callOrder).toEqual(["test", "test"]);
});

test("narration reaches the sleep half", async () => {
  const lines: string[] = [];
  await restartAssistant({
    operations_restart__entry,
    reporter: {
      log: (line) => lines.push(line),
      warn: () => {},
      error: () => {},
      progress: () => {},
    },
  });

  expect(operations_restart__sleepLeg).toHaveBeenCalledWith(
    operations_restart__entry,
    {
      reporter: expect.objectContaining({ log: expect.any(Function) }),
    },
  );
});

test("a failed sleep never wakes the assistant", async () => {
  operations_restart__sleepLeg.mockResolvedValue({
    ok: false,
    status: 500,
    error: "the process tree refused to stop",
    wasRunning: true,
  });

  const result = await restartAssistant({ operations_restart__entry });

  expect(result.ok).toBe(false);
  expect(result.reports).toEqual([
    {
      assistantId: "test",
      sleep: {
        ok: false,
        status: 500,
        error: "the process tree refused to stop",
        wasRunning: true,
      },
    },
  ]);
  expect(operations_restart__wakeLeg).not.toHaveBeenCalled();
});

test("a user-cancelled drain stays stopped", async () => {
  operations_restart__sleepLeg.mockResolvedValue({
    ok: true,
    cancelled: true,
    wasRunning: true,
  } as SleepResult);

  const result = await restartAssistant({ operations_restart__entry });

  expect(result.ok).toBe(false);
  expect(result.reports[0]?.wake).toBeUndefined();
  expect(operations_restart__wakeLeg).not.toHaveBeenCalled();
});

test("a failed wake fails the restart but keeps the sleep report", async () => {
  operations_restart__wakeLeg.mockResolvedValue({
    ok: false,
    status: 503,
    error: "the gateway refused to start",
  });

  const result = await restartAssistant({ operations_restart__entry });

  expect(result.ok).toBe(false);
  expect(result.reports[0]?.sleep.ok).toBe(true);
  expect(result.reports[0]?.wake).toEqual({
    ok: false,
    status: 503,
    error: "the gateway refused to start",
  });
});

test("restart without an operations_restart__entry or all is a caller contract error", async () => {
  await expect(restartAssistant({})).rejects.toBeInstanceOf(TypeError);
});

// ---------------------------------------------------------------------------
// restart --all: handled inside the one operation
// ---------------------------------------------------------------------------

const operations_restart__allEntries: LockfileAssistant[] = [
  { assistantId: "one", cloud: "local", port: 7830 },
  { assistantId: "two", cloud: "docker", port: 7831 },
  {
    assistantId: "apple",
    cloud: "apple-container",
    mgmtSocket: "/tmp/apple.sock",
    port: 7832,
  },
];

test("restart --all sleeps every operations_restart__entry, then wakes the manageable ones", async () => {
  const all = spyOn(lookup, "loadAllAssistants").mockReturnValue(
    operations_restart__allEntries,
  );
  try {
    const result = await restartAssistant({ all: true });

    expect(result.ok).toBe(true);
    expect(result.reports.map((r) => r.assistantId)).toEqual(["one", "two"]);
    expect(operations_restart__sleepLeg).toHaveBeenCalledTimes(2);
    expect(operations_restart__wakeLeg).toHaveBeenCalledTimes(2);
    // All sleeps run before any wake.
    const wakeIds = operations_restart__wakeLeg.mock.calls.map(
      (c) => c[0].assistantId,
    );
    expect(wakeIds).toEqual(["one", "two"]);
  } finally {
    all.mockRestore();
  }
});

test("restart --all never blocks the other assistants on one failure", async () => {
  const all = spyOn(lookup, "loadAllAssistants").mockReturnValue(
    operations_restart__allEntries,
  );
  operations_restart__sleepLeg.mockImplementation(
    async (e: LockfileAssistant) =>
      e.assistantId === "one"
        ? ({
            ok: false,
            status: 500,
            error: "refused",
            wasRunning: true,
          } as SleepResult)
        : operations_restart__okSleep(),
  );
  try {
    const result = await restartAssistant({ all: true });

    expect(result.ok).toBe(false);
    const one = result.reports.find((r) => r.assistantId === "one");
    const two = result.reports.find((r) => r.assistantId === "two");
    expect(one?.wake).toBeUndefined();
    expect(two?.wake).toEqual({ ok: true });
    // The failed operations_restart__entry's wake never ran; the other operations_restart__entry's did.
    expect(
      operations_restart__wakeLeg.mock.calls.map((c) => c[0].assistantId),
    ).toEqual(["two"]);
  } finally {
    all.mockRestore();
  }
});

test("a cancelled drain in the all sweep fails the aggregate", async () => {
  const all = spyOn(lookup, "loadAllAssistants").mockReturnValue(
    operations_restart__allEntries,
  );
  operations_restart__sleepLeg.mockImplementation(
    async (e: LockfileAssistant) =>
      e.assistantId === "one"
        ? ({ ok: true, cancelled: true, wasRunning: true } as SleepResult)
        : operations_restart__okSleep(),
  );
  try {
    const result = await restartAssistant({ all: true });

    expect(result.ok).toBe(false);
    expect(
      result.reports.find((r) => r.assistantId === "one")?.wake,
    ).toBeUndefined();
    expect(
      operations_restart__wakeLeg.mock.calls.map((c) => c[0].assistantId),
    ).toEqual(["two"]);
  } finally {
    all.mockRestore();
  }
});

// merged from packages/local-mode/src/operations-sleep.test.ts
// Snapshot the real modules before mocking so the module-scoped `afterAll`
// below can restore them — bun runs every test file in one process with a
// shared loader, and `mock.restore()` does not undo `mock.module()`.
const operations_sleep__realProcess = { ...(await import("../process")) };
const operations_sleep__realDrain = {
  ...(await import("../remotes/local/drain")),
};
const operations_sleep__realGuardianToken = {
  ...(await import("../guardian-token")),
};
const operations_sleep__realDockerSleep = {
  ...(await import("../remotes/docker/sleep")),
};
const operations_sleep__realBasetenLifecycle = {
  ...(await import("../remotes/baseten/lifecycle")),
};
const operations_sleep__realDaemonReadiness = {
  ...(await import("../daemon-readiness")),
};

const operations_sleep__isProcessAliveMock = mock(
  (_pidFile?: string): { alive: boolean; pid: number | null } => ({
    alive: false,
    pid: null,
  }),
);
const operations_sleep__stopProcessByPidFileMock = mock(async () => true);
const operations_sleep__drainAssistantMock = mock<
  typeof operations_sleep__realDrain.drainAssistant
>(async () => "drained");
const operations_sleep__loadGuardianTokenMock = mock(
  (): { accessToken: string } | null => ({
    accessToken: "test-guardian-token",
  }),
);
const operations_sleep__getGuardianAccessTokenMock = mock(
  async (): Promise<
    | { ok: true; accessToken: string }
    | { ok: false; status: number; error: string }
  > => ({ ok: true, accessToken: "test-guardian-token" }),
);
const operations_sleep__sleepDockerMock = mock(async (): Promise<void> => {});
const operations_sleep__sleepBasetenMock = mock(
  async (): Promise<
    { ok: true; kind: "remote" } | { ok: false; status: number; error: string }
  > => ({ ok: true, kind: "remote" }),
);
const operations_sleep__isAssistantHealthyMock = mock(
  async (): Promise<boolean> => false,
);

mock.module("../daemon-readiness", () => ({
  ...operations_sleep__realDaemonReadiness,
  isAssistantHealthy: operations_sleep__isAssistantHealthyMock,
}));
mock.module("../process", () => ({
  ...operations_sleep__realProcess,
  isProcessAlive: operations_sleep__isProcessAliveMock,
  stopProcessByPidFile: operations_sleep__stopProcessByPidFileMock,
}));
mock.module("../remotes/local/drain", () => ({
  ...operations_sleep__realDrain,
  drainAssistant: operations_sleep__drainAssistantMock,
}));
mock.module("../guardian-token", () => ({
  ...operations_sleep__realGuardianToken,
  loadGuardianToken: operations_sleep__loadGuardianTokenMock,
  getGuardianAccessToken: operations_sleep__getGuardianAccessTokenMock,
}));
mock.module("../remotes/docker/sleep", () => ({
  ...operations_sleep__realDockerSleep,
  sleepDocker: operations_sleep__sleepDockerMock,
}));
mock.module("../remotes/baseten/lifecycle", () => ({
  ...operations_sleep__realBasetenLifecycle,
  sleepBaseten: operations_sleep__sleepBasetenMock,
}));

// Restore the real modules once this file finishes so the mocks above do not
// leak into other test files in the same `bun test` run.
afterAll(() => {
  mock.module("../process", () => operations_sleep__realProcess);
  mock.module("../remotes/local/drain", () => operations_sleep__realDrain);
  mock.module("../guardian-token", () => operations_sleep__realGuardianToken);
  mock.module(
    "../remotes/docker/sleep",
    () => operations_sleep__realDockerSleep,
  );
  mock.module(
    "../remotes/baseten/lifecycle",
    () => operations_sleep__realBasetenLifecycle,
  );
  mock.module(
    "../daemon-readiness",
    () => operations_sleep__realDaemonReadiness,
  );
});

// The subject resolves per test — see operations-wake.test.ts for why.
let operations_sleep__sleepAssistant: typeof import("./sleep").operations_sleep__sleepAssistant;

/**
 * Dispatches through the real dispatcher — the rows are its internals, so
 * the tests speak the mount's API, not the match/run seam.
 */
const operations_sleep__dispatch = (
  path: string,
  method = "GET",
): Promise<Response | null> =>
  forwardOperatorRequest(
    new Request(`http://operator.test${path}`, { method }),
  );

let operations_sleep__tmpDir: string;
let operations_sleep__lockfilePath: string;

beforeEach(async () => {
  ({ operations_sleep__sleepAssistant } = await import("./sleep"));
  operations_sleep__tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "cadet-sleep-op-"),
  );
  operations_sleep__lockfilePath = path.join(
    operations_sleep__tmpDir,
    "cadet",
    "lockfile.json",
  );
  process.env.XDG_CONFIG_HOME = operations_sleep__tmpDir;
  for (const m of [
    operations_sleep__isProcessAliveMock,
    operations_sleep__stopProcessByPidFileMock,
    operations_sleep__drainAssistantMock,
    operations_sleep__loadGuardianTokenMock,
    operations_sleep__getGuardianAccessTokenMock,
    operations_sleep__sleepDockerMock,
    operations_sleep__isAssistantHealthyMock,
  ]) {
    m.mockReset();
  }
  operations_sleep__isAssistantHealthyMock.mockResolvedValue(false);
  operations_sleep__isProcessAliveMock.mockReturnValue({
    alive: false,
    pid: null,
  });
  operations_sleep__stopProcessByPidFileMock.mockResolvedValue(true);
  operations_sleep__drainAssistantMock.mockResolvedValue("drained");
  operations_sleep__loadGuardianTokenMock.mockReturnValue({
    accessToken: "test-guardian-token",
  });
  operations_sleep__getGuardianAccessTokenMock.mockResolvedValue({
    ok: true,
    accessToken: "test-guardian-token",
  });
});

afterEach(() => {
  delete process.env.XDG_CONFIG_HOME;
  fs.rmSync(operations_sleep__tmpDir, { recursive: true, force: true });
});

const operations_sleep__writeLockfile = (
  data: Record<string, unknown>,
): void => {
  fs.mkdirSync(path.dirname(operations_sleep__lockfilePath), {
    recursive: true,
  });
  fs.writeFileSync(operations_sleep__lockfilePath, JSON.stringify(data));
};

const operations_sleep__seedEntry = (entry: Record<string, unknown>) => {
  operations_sleep__writeLockfile({
    assistants: [entry],
    activeAssistant: null,
  });
  return readLockfile().assistants[0]!;
};

const operations_sleep__writeLeaseFile = (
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

const operations_sleep__localEntry = (
  overrides: Record<string, unknown> = {},
) => ({
  assistantId: "asst-local",
  cloud: "local",
  port: 7830,
  instanceDir: operations_sleep__tmpDir,
  ...overrides,
});

const operations_sleep__stopCalls = (): Array<
  [string, string, unknown, number, unknown]
> => operations_sleep__stopProcessByPidFileMock.mock.calls as never;

describe("operations_sleep__sleepAssistant — the local stop core", () => {
  test("refuses without --force while an active call lease holds the assistant", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 12345,
    });
    operations_sleep__writeLeaseFile(operations_sleep__tmpDir, [
      "call-active-1",
      "call-active-2",
    ]);

    const result = await operations_sleep__sleepAssistant(entry, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error).toContain("call-active-1, call-active-2");
      expect(result.error).toContain("sleep --force");
    }
    expect(operations_sleep__stopProcessByPidFileMock).not.toHaveBeenCalled();
  });

  test("proceeds when the assistant is not running even with a stale lease file", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__writeLeaseFile(operations_sleep__tmpDir, [
      "call-stale-1",
    ]);
    operations_sleep__stopProcessByPidFileMock.mockResolvedValue(false);

    const result = await operations_sleep__sleepAssistant(entry, {});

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
    expect(operations_sleep__stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
  });

  test("default sleep passes the non-escalating service stopper with the right budgets", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;

    await operations_sleep__sleepAssistant(entry, {});

    expect(operations_sleep__stopCalls()[0]).toEqual([
      path.join(operations_sleep__tmpDir, "workspace", "cadet.pid"),
      "assistant",
      undefined,
      45_000,
      operations_sleep__realProcess.stopProcessGracefully,
    ]);
    // The gateway's stop uses a longer timeout: it has a configurable drain
    // window (5s) before it exits.
    expect(operations_sleep__stopCalls()[1]).toEqual([
      path.join(operations_sleep__tmpDir, "gateway.pid"),
      "gateway",
      undefined,
      7000,
      operations_sleep__realProcess.stopProcessGracefully,
    ]);
    // The CES sibling is stopped by its PID file; a no-op when absent.
    expect(operations_sleep__stopCalls()[2]).toEqual([
      path.join(operations_sleep__tmpDir, "ces.pid"),
      "credential-executor",
      undefined,
      45_000,
      operations_sleep__realProcess.stopProcessGracefully,
    ]);
  });

  test("force stops the assistant even when an active call lease exists", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });
    operations_sleep__writeLeaseFile(operations_sleep__tmpDir, [
      "call-active-1",
    ]);

    const result = await operations_sleep__sleepAssistant(entry, {
      force: true,
    });

    expect(result.ok).toBe(true);
    expect(operations_sleep__stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
  });

  test("refuses the stop on windows — graceful-only shutdown is unsupported", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const result = await operations_sleep__sleepAssistant(
        operations_sleep__localEntry() as LockfileAssistant,
        {},
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.error).toContain("Windows");
      }
      expect(operations_sleep__stopProcessByPidFileMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
    }
  });

  test("a failed graceful stop surfaces the stopper's message", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__stopProcessByPidFileMock.mockRejectedValue(
      new Error("assistant did not stop gracefully."),
    );

    const result = await operations_sleep__sleepAssistant(entry, {});

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(500);
      expect(result.error).toContain("did not stop gracefully");
    }
  });

  test("the local leg narrates its own verdict through the log callback", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__stopProcessByPidFileMock.mockImplementation(
      async (...args: unknown[]) => (args[1] as string) === "assistant",
    );
    const lines: string[] = [];

    const result = await operations_sleep__sleepAssistant(entry, {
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

describe("operations_sleep__sleepAssistant — the --wait drain phase", () => {
  test("drains against the recorded gateway port before stopping", async () => {
    const entry = operations_sleep__localEntry({
      port: 9999,
    }) as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });

    const result = await operations_sleep__sleepAssistant(entry, {
      wait: true,
    });

    expect(operations_sleep__drainAssistantMock).toHaveBeenCalledTimes(1);
    const opts = operations_sleep__drainAssistantMock.mock.calls[0]![0];
    expect(opts.baseUrl).toBe("http://127.0.0.1:9999");
    expect(opts.token).toBe("test-guardian-token");
    // Bare --wait waits as long as it takes.
    expect(opts.deadlineAt).toBeNull();
    expect(operations_sleep__stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
    expect(
      (result as Extract<SleepResult, { kind: "services" }>).notes,
    ).toEqual([]);
  });

  test("a duration bounds the wait with a deadline", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });

    const before = Date.now();
    await operations_sleep__sleepAssistant(entry, {
      wait: true,
      waitMs: 90_000,
    });

    const opts = operations_sleep__drainAssistantMock.mock.calls[0]![0];
    expect(opts.deadlineAt).toBeGreaterThanOrEqual(before + 89_000);
    expect(opts.deadlineAt).toBeLessThanOrEqual(Date.now() + 91_000);
  });

  test("a cancelled drain stops nothing and reports cancelled", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });
    operations_sleep__drainAssistantMock.mockResolvedValue("cancelled");

    const result = await operations_sleep__sleepAssistant(entry, {
      wait: true,
    });

    expect(result).toEqual({ ok: true, cancelled: true, wasRunning: false });
    expect(operations_sleep__stopProcessByPidFileMock).not.toHaveBeenCalled();
  });

  test("a cancelled drain narrates the cancel line through the log callback", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });
    operations_sleep__drainAssistantMock.mockResolvedValue("cancelled");
    const lines: string[] = [];

    await operations_sleep__sleepAssistant(entry, {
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
    const entry = operations_sleep__localEntry() as LockfileAssistant;

    await operations_sleep__sleepAssistant(entry, { wait: true });

    expect(operations_sleep__drainAssistantMock).not.toHaveBeenCalled();
    expect(operations_sleep__stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
  });

  test("skips the drain and notes it when no guardian token is available", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });
    operations_sleep__loadGuardianTokenMock.mockReturnValue(null);

    const result = await operations_sleep__sleepAssistant(entry, {
      wait: true,
    });

    expect(operations_sleep__drainAssistantMock).not.toHaveBeenCalled();
    expect(operations_sleep__stopProcessByPidFileMock).toHaveBeenCalledTimes(3);
    const notes = (result as Extract<SleepResult, { kind: "services" }>).notes;
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("stopping without waiting");
  });

  test("a failed token lease degrades the same way", async () => {
    const entry = operations_sleep__localEntry() as LockfileAssistant;
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 4321,
    });
    operations_sleep__getGuardianAccessTokenMock.mockResolvedValue({
      ok: false,
      status: 401,
      error: "expired",
    });

    const result = await operations_sleep__sleepAssistant(entry, {
      wait: true,
    });

    expect(operations_sleep__drainAssistantMock).not.toHaveBeenCalled();
    const notes = (result as Extract<SleepResult, { kind: "services" }>).notes;
    expect(notes).toHaveLength(1);
  });
});

describe("operations_sleep__sleepAssistant — the operations_sleep__dispatch", () => {
  test("docker entries stop their containers and report the pre-sleep liveness", async () => {
    const entry = {
      assistantId: "asst-docker",
      cloud: "docker",
      port: 7831,
    } as LockfileAssistant;
    operations_sleep__isAssistantHealthyMock.mockResolvedValue(true);

    const result = await operations_sleep__sleepAssistant(entry, {});

    expect(result).toEqual({
      ok: true,
      kind: "containers",
      wasRunning: true,
    });
    // The probe fires BEFORE the stop — the verdict is the pre-sleep state.
    expect(operations_sleep__isAssistantHealthyMock).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "asst-docker" }),
    );
    expect(operations_sleep__sleepDockerMock).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "asst-docker" }),
      expect.anything(),
    );
  });

  test("entries this machine cannot stop come back structured", async () => {
    const result = await operations_sleep__sleepAssistant(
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
    operations_sleep__seedEntry({
      assistantId: "asst-docker",
      cloud: "docker",
      port: 7831,
    });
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
        await operations_sleep__dispatch(path, method);
      }
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(operations_sleep__sleepDockerMock).not.toHaveBeenCalled();
  });

  test("a host-executable entry is answered in process with a 204", async () => {
    operations_sleep__seedEntry({
      assistantId: "asst-docker",
      cloud: "docker",
      port: 7831,
    });

    const response = await operations_sleep__dispatch(
      "/v1/assistants/asst-docker/sleep/",
      "POST",
    );
    expect(response?.status).toBe(204);
    expect(operations_sleep__sleepDockerMock).toHaveBeenCalledWith(
      expect.objectContaining({ assistantId: "asst-docker" }),
      expect.anything(),
    );
  });

  test("a platform-hosted entry is refused with the operation's 400", async () => {
    operations_sleep__seedEntry({ assistantId: "asst-cloud", cloud: "cloud" });

    const response = await operations_sleep__dispatch(
      "/v1/assistants/asst-cloud/sleep/",
      "POST",
    );
    expect(response?.status).toBe(400);
    const body = (await response!.json()) as { detail: string };
    expect(body.detail).toBe(
      "'cadet sleep' is unsupported for a cloud assistant.",
    );
    expect(operations_sleep__sleepDockerMock).not.toHaveBeenCalled();
  });

  test("an unknown id answers 404 from the dispatcher", async () => {
    const response = await operations_sleep__dispatch(
      "/v1/assistants/no-such-assistant/sleep/",
      "POST",
    );
    expect(response?.status).toBe(404);
    expect(operations_sleep__sleepDockerMock).not.toHaveBeenCalled();
  });

  test("a refused stop carries the operation's message and status", async () => {
    const instanceDir = path.join(operations_sleep__tmpDir, "instance");
    operations_sleep__seedEntry({
      assistantId: "asst-local",
      cloud: "local",
      port: 7830,
      instanceDir,
    });
    operations_sleep__isProcessAliveMock.mockReturnValue({
      alive: true,
      pid: 12345,
    });
    operations_sleep__writeLeaseFile(instanceDir, ["call-active-1"]);

    const response = await operations_sleep__dispatch(
      "/v1/assistants/asst-local/sleep/",
      "POST",
    );
    expect(response?.status).toBe(409);
    const body = (await response!.json()) as { detail: string };
    expect(body.detail).toContain("active phone calls");
  });
});

describe("operations_sleep__sleepAssistant — the baseten arm", () => {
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
    operations_sleep__sleepBasetenMock.mockResolvedValue({
      ok: true,
      kind: "remote",
    });
    const entry = operations_sleep__seedEntry(
      operations_sleep__batenSafe(basetenEntry()),
    );
    const result = await operations_sleep__sleepAssistant(entry, {
      force: true,
      wait: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.kind).toBe("remote");
    expect(operations_sleep__sleepBasetenMock).toHaveBeenCalledWith(
      expect.objectContaining({ cloud: "baseten" }),
      { force: true, wait: true },
    );
  });

  test("the leg's structured failure rides back with the was-running probe", async () => {
    operations_sleep__sleepBasetenMock.mockResolvedValue({
      ok: false,
      status: 500,
      error: "'cadet sleep' inside the sandbox exited with 1.",
    });
    const entry = operations_sleep__seedEntry(
      operations_sleep__batenSafe(basetenEntry()),
    );
    const result = await operations_sleep__sleepAssistant(entry);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("inside the sandbox");
    expect(result.wasRunning).toBe(false);
  });
});

/** The lockfile's baseten schema is strict — seed through the parse. */
function operations_sleep__batenSafe(
  entry: Record<string, unknown>,
): Record<string, unknown> {
  return entry;
}
