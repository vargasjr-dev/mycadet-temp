import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

import { resolveIpcEndpoint } from "@mycadet/ipc-server-utils";

import {
  findCesDir,
  resolveCesSocketPath,
  startCes,
} from "./remotes/local/common";
import {
  getLocalSourceRoot,
  resetLocalSourceRoot,
  setLocalSourceRoot,
} from "./source-root";

import { beforeEach, spyOn } from "bun:test";

// resolveCesDir walks the reported source tree for a credential-executor
// sibling — the same report the CLI's entrypoint makes in production.
setLocalSourceRoot(join(import.meta.dir, "..", "..", ".."));

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

// Snapshot the real modules before any `mock.module()` call so we can
// re-register them in a module-scoped `afterAll` below. Bun runs every test
// file in one process with a shared loader; without restoring, these mocks
// leak into sibling files (e.g. `step-runner.test.ts`, whose real `spawn`
// then returns this file's fake child with no `stdin` and a no-op `on`).
const realChildProcess = { ...(await import("node:child_process")) };
const realXdgLog = { ...(await import("./xdg-log.js")) };
const realProcess = { ...(await import("./process.js")) };

// Capture spawn calls so we can assert on cmd/env.
let lastSpawnCall: {
  cmd: string[];
  options: {
    detached?: boolean;
    env?: Record<string, string | undefined>;
    cwd?: string;
  };
} | null = null;

mock.module("node:child_process", () => ({
  spawn: mock((cmd: string, args: string[], options: object) => {
    lastSpawnCall = { cmd: [cmd, ...args], options };
    // Return a fake subprocess with a pid and no-op methods.
    return {
      pid: 42,
      unref: () => {},
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      on: () => {},
    };
  }),
  execSync: () => "",
  execFileSync: () => "",
  spawnSync: () => ({ status: 0, stdout: "", stderr: "" }),
}));

// Mock xdg-log so we don't open real log files.
mock.module("./xdg-log.js", () => ({
  openLogFile: mock(() => 42),
  pipeToLogFile: mock(() => {}),
}));

// Mock process helpers so stopProcessByPidFile is a no-op.
mock.module("./process.js", () => ({
  stopProcessByPidFile: mock(async () => {}),
  isProcessAlive: mock(() => false),
  stopProcessGracefully: mock(async () => {}),
}));

// Restore the real modules once this file finishes so the mocks above do not
// leak into other test files in the same `bun test` run. `mock.restore()` does
// not undo `mock.module()`, so we re-register the captured real exports.
afterAll(() => {
  mock.module("node:child_process", () => realChildProcess);
  mock.module("./xdg-log.js", () => realXdgLog);
  mock.module("./process.js", () => realProcess);
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("startCes", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), "ces-test-"));
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  test("spawns CES with correct env vars and writes PID file", async () => {
    // Create the socket path before calling startCes so the wait loop exits.
    // startCes unlinks it first, then waits for it to reappear. We create it
    // after a short delay to simulate CES binding the socket.
    const resources = {
      assistantId: "test-assistant",
      cloud: "local",
      port: 7830,
      instanceDir: tempDir,
      name: "test-assistant",
    } as unknown as Parameters<typeof startCes>[1];

    // Create the socket file asynchronously after startCes unlinks it.
    // We use a small setTimeout to create it during the wait loop.
    const cadetDir = tempDir;
    mkdirSync(cadetDir, { recursive: true });

    // Pre-create the socket so it exists when startCes checks after unlinking.
    // startCes unlinks the stale socket, then polls for it. We create it with
    // a slight delay so the poll catches it.
    setTimeout(() => {
      const socketDir = join(cadetDir, "ces-data");
      mkdirSync(socketDir, { recursive: true });
      writeFileSync(join(socketDir, "ces.sock"), "");
    }, 50);

    lastSpawnCall = null;
    await startCes(false, resources);

    // Verify spawn was called
    expect(lastSpawnCall).not.toBeNull();
    expect(lastSpawnCall!.options.detached).toBe(true);

    // Under plain bun (source tree / tests), CES must run via `bun run
    // <abs>/src/main.ts` — never an adjacent `credential-executor` binary,
    // which in bun's own bin dir is an unrelated globally-installed package
    // bin. The entry is absolute because the spawn cwd is the XDG state root.
    expect(lastSpawnCall!.cmd[0]).toBe(process.execPath);
    expect(lastSpawnCall!.cmd.some((arg) => arg.endsWith("src/main.ts"))).toBe(
      true,
    );

    // Verify env vars
    const env = lastSpawnCall!.options.env!;
    expect(env["CES_SOCKET_DIR"]).toBe(join(tempDir, "ces-ipc"));
    expect(env["CREDENTIAL_SECURITY_DIR"]).toBeDefined();
    expect(env["CADET_WORKSPACE_DIR"]).toBeDefined();

    // Verify PID file was written
    const cesPidFile = join(cadetDir, "ces.pid");
    expect(existsSync(cesPidFile)).toBe(true);
  }, 15_000);
  test("uses a Windows named pipe for the local CES seam", () => {
    const resources = {
      instanceDir: "C:\\Users\\Example\\Cadet\\assistant-123",
    } as Parameters<typeof resolveCesSocketPath>[0];

    const socketPath = resolveCesSocketPath(resources, "win32");
    expect(socketPath.startsWith("\\\\.\\pipe\\cadet-ces-")).toBe(true);
    expect(socketPath).not.toContain("Example");
  });

  test("POSIX local CES seam matches resolveIpcEndpoint", () => {
    const resources = {
      assistantId: "assistant-123",
      cloud: "local",
      port: 7830,
      instanceDir: "/tmp/assistant-123",
    } as Parameters<typeof resolveCesSocketPath>[0];

    const socketPath = resolveCesSocketPath(resources, "linux");
    expect(socketPath).toBe(
      resolveIpcEndpoint("ces", {
        workspaceDir: join("/tmp/assistant-123", "ces-ipc"),
        platform: "linux",
      }).path,
    );
  });

  test("finds the credential-executor sibling under the reported root", () => {
    /**
     * The CLI reports the repo root as its source tree, and the
     * credential-executor source is a top-level sibling there. The walk
     * must hit it — the returned path proves the reported tree resolved
     * (not node_modules resolution's workspace copy).
     */

    // GIVEN a reported root with a top-level credential-executor sibling
    const root = mkdtempSync(join(tmpdir(), "ces-source-tree-"));
    const cesDir = join(root, "credential-executor");
    mkdirSync(join(cesDir, "src"), { recursive: true });
    writeFileSync(
      join(cesDir, "package.json"),
      JSON.stringify({ name: "@mycadet/credential-executor" }),
    );
    writeFileSync(join(cesDir, "src", "main.ts"), "");

    const reportedRoot = getLocalSourceRoot();
    setLocalSourceRoot(root);
    try {
      // WHEN the source resolves
      const resolved = findCesDir();

      // THEN it came from the reported tree
      expect(resolved).toBe(cesDir);
    } finally {
      setLocalSourceRoot(
        reportedRoot ?? join(import.meta.dir, "..", "..", ".."),
      );
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finds the source from the cwd when no root is reported", () => {
    /**
     * Bundled hosts report nothing (or a ghost path) for their own
     * position — the cwd a hatch was launched from is the anchor that
     * still knows where the checkout is. This is the arm that finds the
     * assistant and gateway sources on the same machine, so the CES
     * resolver must walk it too.
     */

    // GIVEN no reported root and a cwd inside a tree with the source
    const reportedRoot = getLocalSourceRoot();
    resetLocalSourceRoot();
    const root = mkdtempSync(join(tmpdir(), "ces-cwd-"));
    const cesDir = join(root, "credential-executor");
    mkdirSync(join(cesDir, "src"), { recursive: true });
    writeFileSync(
      join(cesDir, "package.json"),
      JSON.stringify({ name: "@mycadet/credential-executor" }),
    );
    writeFileSync(join(cesDir, "src", "main.ts"), "");

    const originalCwd = process.cwd();
    process.chdir(root);
    try {
      // WHEN the source resolves
      const resolved = findCesDir();

      // THEN it came from the cwd's tree
      expect(resolved).toBe(cesDir);
    } finally {
      process.chdir(originalCwd);
      if (reportedRoot !== undefined) setLocalSourceRoot(reportedRoot);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// merged from packages/local-mode/src/remotes-local-retire.test.ts
const remotes_local_retire__testDir = mkdtempSync(
  join(tmpdir(), "retire-local-test-"),
);
const remotes_local_retire__originalConfigHome = process.env.XDG_CONFIG_HOME;

// Snapshot the real modules before mocking so the module-scoped `afterAll`
// below can restore them. Bun runs every test file in one process with a
// shared loader, and `mock.restore()` does not undo `mock.module()`. Without
// restoring, the archive mock in particular leaks its hardcoded
// `test-assistant.*` paths into sibling files, which then fail to find their
// own archives.
const remotes_local_retire__realProcess = { ...(await import("./process")) };
const remotes_local_retire__realArchive = {
  ...(await import("./remotes/local/archive")),
};
const remotes_local_retire__realLoopbackFetch = {
  ...(await import("./loopback-fetch")),
};
const remotes_local_retire__realCloudAuth = {
  ...(await import("./cloud-auth")),
};

const remotes_local_retire__stopProcessByPidFileMock = mock(
  async (
    _pidFile: string,
    _label: string,
    _extraCleanupFiles?: string[],
    _timeoutMs?: number,
  ): Promise<boolean> => true,
);

const { DAEMON_STOP_TIMEOUT_MS } = await import("./lifecycle-budgets");
mock.module("./process", () => ({
  ...remotes_local_retire__realProcess,
  stopProcessByPidFile: remotes_local_retire__stopProcessByPidFileMock,
}));

// Keep archive paths on the same filesystem as the test dir so rename doesn't
// hit EXDEV (cross-device link).
const remotes_local_retire__retiredStagingDir = join(
  remotes_local_retire__testDir,
  "retired",
);
mock.module("./remotes/local/archive", () => ({
  ...remotes_local_retire__realArchive,
  getArchivePath: () =>
    join(remotes_local_retire__retiredStagingDir, "test-assistant.tar.gz"),
  getMetadataPath: () =>
    join(remotes_local_retire__retiredStagingDir, "test-assistant.meta.json"),
}));

// The self-hosted platform unregister rides INSIDE retireLocal (the local
// retire leg owns it now), so the platform seams it dials are pinned here.
const remotes_local_retire__loopbackSafeFetchMock = mock(
  async (): Promise<Response> => new Response(null, { status: 204 }),
);
const remotes_local_retire__readCloudTokenMock = mock(
  (): string | null => null,
);
const remotes_local_retire__authHeadersForKnownOrganizationMock = mock(
  (token: string, organizationId: string) => ({
    "Content-Type": "application/json",
    "X-Session-Token": token,
    "Cadet-Organization-Id": organizationId,
  }),
);
const remotes_local_retire__cloudAuthHeadersMock = mock(async () => ({
  "Content-Type": "application/json",
  "X-Session-Token": "session-token",
}));

mock.module("./loopback-fetch", () => ({
  ...remotes_local_retire__realLoopbackFetch,
  loopbackSafeFetch: remotes_local_retire__loopbackSafeFetchMock,
}));
mock.module("./cloud-auth", () => ({
  ...remotes_local_retire__realCloudAuth,
  readCloudToken: remotes_local_retire__readCloudTokenMock,
  authHeadersForKnownOrganization:
    remotes_local_retire__authHeadersForKnownOrganizationMock,
  cloudAuthHeaders: remotes_local_retire__cloudAuthHeadersMock,
}));

// Restore the real modules once this file finishes so the mocks above do not
// leak into other test files in the same `bun test` run.
afterAll(() => {
  mock.module("./process", () => remotes_local_retire__realProcess);
  mock.module(
    "./remotes/local/archive",
    () => remotes_local_retire__realArchive,
  );
  mock.module(
    "./loopback-fetch",
    () => remotes_local_retire__realLoopbackFetch,
  );
  mock.module("./cloud-auth", () => remotes_local_retire__realCloudAuth);
});

const remotes_local_retire__instanceDir = join(
  remotes_local_retire__testDir,
  "test-instance",
);

describe("retireLocal — CES sibling stop", () => {
  beforeAll(() => {
    process.env.XDG_CONFIG_HOME = remotes_local_retire__testDir;
  });

  beforeEach(() => {
    remotes_local_retire__stopProcessByPidFileMock.mockReset();
    remotes_local_retire__stopProcessByPidFileMock.mockResolvedValue(true);

    rmSync(remotes_local_retire__instanceDir, { recursive: true, force: true });
    rmSync(join(remotes_local_retire__testDir, "retired"), {
      recursive: true,
      force: true,
    });
    mkdirSync(remotes_local_retire__instanceDir, { recursive: true });
    makeEntry({ assistantId: "test-assistant" });

    // Suppress console output from the lifecycle reporter.
    spyOn(console, "log").mockImplementation(() => {});
    spyOn(console, "warn").mockImplementation(() => {});
  });

  afterAll(() => {
    if (remotes_local_retire__originalConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = remotes_local_retire__originalConfigHome;
    }
    rmSync(remotes_local_retire__testDir, { recursive: true, force: true });
  });

  test("stops the CES sibling alongside daemon and gateway", async () => {
    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir,
    });
    const entry = readLocalEntry("test-assistant");
    await retireLocal(entry, {
      progress: () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
    });

    // Verify CES PID file is among the stop calls.
    const cesStopCall =
      remotes_local_retire__stopProcessByPidFileMock.mock.calls.find(
        ([pidFile, label]) =>
          pidFile === join(remotes_local_retire__instanceDir, "ces.pid") &&
          label === "credential-executor",
      );
    expect(cesStopCall).toBeDefined();

    // Also verify daemon and gateway are still stopped (sanity).
    const daemonStopCall =
      remotes_local_retire__stopProcessByPidFileMock.mock.calls.find(
        ([, label]) => label === "daemon",
      );
    expect(daemonStopCall).toBeDefined();

    const gatewayStopCall =
      remotes_local_retire__stopProcessByPidFileMock.mock.calls.find(
        ([, label]) => label === "gateway",
      );
    expect(gatewayStopCall).toBeDefined();
  });

  // The daemon stops its own worker processes (schedule, route host, resource
  // monitor, memory jobs) near the end of a long shutdown sequence. The 2s
  // default in stopProcess would SIGKILL it first, stranding those workers as
  // orphans that outlive the runtime that spawned them.
  test("gives the daemon its full stop budget, not the default grace", async () => {
    makeEntry({ assistantId: "test-assistant" });
    const entry = readLocalEntry("test-assistant");
    await retireLocal(entry, {
      progress: () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
    });

    const daemonStopCall =
      remotes_local_retire__stopProcessByPidFileMock.mock.calls.find(
        ([, label]) => label === "daemon",
      );
    expect(daemonStopCall?.[3]).toBe(DAEMON_STOP_TIMEOUT_MS);
    // The budget is only meaningful if it outlasts the daemon's own 30s
    // force-exit, which is what it is derived from. Anything at or below that
    // kills the daemon before it can fold the WAL and hand off on its way out.
    expect(DAEMON_STOP_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  test("CES stop is a no-op when ces.pid is absent", async () => {
    // stopProcessByPidFile returns false when the PID file doesn't exist.
    // retireLocal should still complete successfully — the CES stop is best-effort.
    remotes_local_retire__stopProcessByPidFileMock.mockImplementation(
      async (pidFile: string): Promise<boolean> => {
        if (pidFile.includes("ces.pid")) return false;
        return true;
      },
    );

    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir,
    });
    const entry = readLocalEntry("test-assistant");
    await retireLocal(entry, {
      progress: () => {},
      log: () => {},
      warn: () => {},
      error: () => {},
    });

    // The CES stop was attempted (PID file checked) but returned false.
    const cesStopCall =
      remotes_local_retire__stopProcessByPidFileMock.mock.calls.find(
        ([pidFile, label]) =>
          pidFile === join(remotes_local_retire__instanceDir, "ces.pid") &&
          label === "credential-executor",
      );
    expect(cesStopCall).toBeDefined();
  });
});

test("uses a Windows-native archive process", () => {
  const archivePath =
    "C:\\Users\\Example User\\Cadet\\retired\\assistant & data.tar.gz";
  const stagingDir = `${archivePath}.staging`;
  const archiveCommand = getRetireArchiveCommand(
    archivePath,
    stagingDir,
    "win32",
  );

  expect(archiveCommand.command).toBe("powershell.exe");
  expect(archiveCommand.args.join(" ")).toContain("tar.exe");
  expect(archiveCommand.args.join(" ")).not.toContain(archivePath);
  expect(archiveCommand.env).toMatchObject({
    CADET_RETIRE_ARCHIVE_PATH: archivePath,
    CADET_RETIRE_ARCHIVE_PARENT: "C:\\Users\\Example User\\Cadet\\retired",
    CADET_RETIRE_STAGING_NAME: "assistant & data.tar.gz.staging",
    CADET_RETIRE_STAGING_DIR: stagingDir,
  });
});

describe("retireLocal — the self-hosted platform unregister", () => {
  const unregisterDir = mkdtempSync(join(tmpdir(), "retire-unregister-"));
  const silentReporter = {
    progress: () => {},
    log: () => {},
    warn: () => {},
    error: () => {},
  };

  beforeAll(() => {
    process.env.XDG_CONFIG_HOME = unregisterDir;
  });

  beforeEach(() => {
    remotes_local_retire__loopbackSafeFetchMock.mockReset();
    remotes_local_retire__loopbackSafeFetchMock.mockResolvedValue(
      new Response(null, { status: 204 }),
    );
    remotes_local_retire__readCloudTokenMock.mockReset();
    remotes_local_retire__readCloudTokenMock.mockReturnValue(null);
    remotes_local_retire__cloudAuthHeadersMock.mockReset();
    remotes_local_retire__cloudAuthHeadersMock.mockResolvedValue({
      "Content-Type": "application/json",
      "X-Session-Token": "session-token",
    });
    remotes_local_retire__authHeadersForKnownOrganizationMock.mockReset();
    remotes_local_retire__authHeadersForKnownOrganizationMock.mockImplementation(
      (token: string, organizationId: string) => ({
        "Content-Type": "application/json",
        "X-Session-Token": token,
        "Cadet-Organization-Id": organizationId,
      }),
    );
    delete process.env.CADET_CLOUD_TOKEN;
    // The cloud URL rides the shared seeds' CADET_CLOUD_URL override.
    process.env.CADET_CLOUD_URL = "https://platform.example.test";

    rmSync(join(unregisterDir, "retired"), { recursive: true, force: true });
  });

  afterAll(() => {
    delete process.env.CADET_CLOUD_TOKEN;
    delete process.env.CADET_CLOUD_URL;
    if (remotes_local_retire__originalConfigHome === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = remotes_local_retire__originalConfigHome;
    }
    rmSync(unregisterDir, { recursive: true, force: true });
  });

  test("unregisters the cloud record straight from the lockfile entry", async () => {
    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir: join(unregisterDir, "instance"),
      cloudAssistantId: "cloud-asst-1",
      cloudOrganizationId: "org-123",
    });
    remotes_local_retire__readCloudTokenMock.mockReturnValue("session-token");
    const entry = readLocalEntry("test-assistant");

    await retireLocal(entry, silentReporter);

    // The cloud record resolves from the entry + env — no gateway credential
    // store is consulted.
    expect(remotes_local_retire__loopbackSafeFetchMock).toHaveBeenCalledWith(
      "https://platform.example.test/v1/assistants/cloud-asst-1/retire/",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Token": "session-token",
          "Cadet-Organization-Id": "org-123",
        },
      },
    );
  });

  test("resolves the organization via the cloud when the entry omits it", async () => {
    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir: join(unregisterDir, "instance"),
      cloudAssistantId: "cloud-asst-1",
    });
    remotes_local_retire__readCloudTokenMock.mockReturnValue("session-token");
    const entry = readLocalEntry("test-assistant");

    await retireLocal(entry, silentReporter);

    expect(remotes_local_retire__cloudAuthHeadersMock).toHaveBeenCalledWith(
      "session-token",
    );
    expect(
      remotes_local_retire__authHeadersForKnownOrganizationMock,
    ).not.toHaveBeenCalled();
    expect(remotes_local_retire__loopbackSafeFetchMock).toHaveBeenCalledWith(
      "https://platform.example.test/v1/assistants/cloud-asst-1/retire/",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Token": "session-token",
        },
      },
    );
  });

  test("skips the cloud unregister when no assistant id is bound", async () => {
    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir: join(unregisterDir, "instance"),
    });
    remotes_local_retire__readCloudTokenMock.mockReturnValue("session-token");
    const entry = readLocalEntry("test-assistant");

    await retireLocal(entry, silentReporter);

    expect(remotes_local_retire__loopbackSafeFetchMock).not.toHaveBeenCalled();
  });

  test("uses the injected platform token from the app host", async () => {
    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir: join(unregisterDir, "instance"),
      cloudAssistantId: "cloud-asst-1",
      cloudOrganizationId: "org-123",
    });
    process.env.CADET_CLOUD_TOKEN = "host-session-token";
    remotes_local_retire__readCloudTokenMock.mockReturnValue(null);
    const entry = readLocalEntry("test-assistant");

    await retireLocal(entry, silentReporter);

    expect(remotes_local_retire__loopbackSafeFetchMock).toHaveBeenCalledWith(
      "https://platform.example.test/v1/assistants/cloud-asst-1/retire/",
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Session-Token": "host-session-token",
          "Cadet-Organization-Id": "org-123",
        },
      },
    );
  });

  test("continues the local teardown when the cloud unregister fails", async () => {
    makeEntry({
      assistantId: "test-assistant",
      remotes_local_retire__instanceDir: join(unregisterDir, "instance"),
      cloudAssistantId: "cloud-asst-1",
      cloudOrganizationId: "org-123",
    });
    remotes_local_retire__readCloudTokenMock.mockReturnValue("session-token");
    remotes_local_retire__loopbackSafeFetchMock.mockResolvedValue(
      new Response("platform unavailable", { status: 503 }),
    );
    const entry = readLocalEntry("test-assistant");
    const warns: string[] = [];
    const warnSpy = spyOn(console, "warn").mockImplementation(
      (...args: unknown[]) => {
        warns.push(args.map(String).join(" "));
      },
    );

    try {
      await retireLocal(entry, silentReporter);
    } finally {
      warnSpy.mockRestore();
    }

    expect(warns.join("\n")).toContain(
      "Platform self-hosted unregister failed (503): platform unavailable",
    );
    expect(warns.join("\n")).toContain("continuing local retire");
  });
});
