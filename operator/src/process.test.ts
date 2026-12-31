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
setLocalSourceRoot(join(import.meta.dir, "..", ".."));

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
        reportedRoot ?? join(import.meta.dir, "..", ".."),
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

test.skipIf(process.platform !== "linux" || !Bun.which("python3"))(
  "a terminated service counts as stopped before its parent reaps it",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "cadet-stop-"));
    const pidFile = join(dir, "service.pid");
    // Keep the child waitable until the assertions finish, even on CI hosts
    // where init immediately reaps orphaned children.
    const parent = Bun.spawn(
      [
        "python3",
        "-c",
        `import subprocess, sys
with subprocess.Popen(["sleep", "10"]) as child:
    print(child.pid, flush=True)
    sys.stdin.read()
    child.terminate()`,
      ],
      { stdin: "pipe", stdout: "pipe" },
    );
    try {
      const { value } = await parent.stdout.getReader().read();
      const pid = Number(new TextDecoder().decode(value));
      writeFileSync(pidFile, String(pid));
      expect(realProcess.isProcessAlive(pidFile)).toEqual({ alive: true, pid });
      expect(
        await realProcess.stopProcessGracefully(pid, "test service", 1000),
      ).toBe(true);
      expect(process.kill(pid, 0)).toBe(true);
      expect(realProcess.isProcessAlive(pidFile)).toEqual({
        alive: false,
        pid: null,
      });
    } finally {
      parent.stdin.end();
      await parent.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
