import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";

import {
  classifyOrphanAfterWait,
  cleanupWorkerPidFile,
  createWorkerSupervisor,
  decideWorkerSlot,
  resolveWorkerCommand,
  startWorkerPidFileGuard,
  workerKindSignature,
  type WorkerProcessStatus,
} from "./worker-process.js";

const entry = new URL("file:///source/monitoring/worker.ts");

describe("resolveWorkerCommand", () => {
  test("runs workers from source through the bundled bun", () => {
    expect(
      resolveWorkerCommand(entry, {
        platform: "win32",
        execPath: "/runtime/bun.exe",
        executableExists: () => false,
      }),
    ).toEqual([
      "/runtime/bun.exe",
      "--smol",
      "run",
      "/source/monitoring/worker.ts",
    ]);
  });

  test("falls back to PATH lookup outside a bundled runtime", () => {
    expect(
      resolveWorkerCommand(entry, {
        platform: "win32",
        execPath: "/runtime/cadet-daemon.exe",
        executableExists: () => false,
      }),
    ).toEqual(["bun", "--smol", "run", "/source/monitoring/worker.ts"]);
  });
});

describe("workerKindSignature", () => {
  const schedule = new URL(
    "file:////app/runtime/0.11.7/src/schedule/worker.ts",
  );

  test("is the same for a worker of this kind from any install", () => {
    const previous = new URL(
      "file:////app/runtime/0.10.11/src/schedule/worker.ts",
    );
    expect(workerKindSignature(schedule)).toEqual(
      workerKindSignature(previous),
    );
  });

  test("distinguishes one worker kind from another", () => {
    const monitoring = new URL(
      "file:////app/runtime/0.11.7/src/monitoring/worker.ts",
    );
    expect(workerKindSignature(schedule)).not.toEqual(
      workerKindSignature(monitoring),
    );
  });

  // The signature only guards against signalling a recycled PID, so it has to
  // be specific enough that an unrelated program running its own worker.ts
  // never matches.
  const matches = (command: string, signature: readonly string[]): boolean =>
    signature.every((part) => command.includes(part));

  test("does not match an unrelated program running some other worker.ts", () => {
    const signature = workerKindSignature(schedule);
    expect(matches("bun run /home/dev/side-project/worker.ts", signature)).toBe(
      false,
    );
    expect(matches("node /srv/queue/src/jobs/worker.ts", signature)).toBe(
      false,
    );
  });

  test("matches the same worker from a previous install", () => {
    const signature = workerKindSignature(schedule);
    expect(
      matches(
        "bun --smol run /app/runtime/0.10.11/src/schedule/worker.ts",
        signature,
      ),
    ).toBe(true);
  });

  test("distinguishes worker kinds by entry path", () => {
    const scheduleSig = workerKindSignature(schedule);
    expect(
      matches(
        "bun --smol run /app/runtime/0.10.11/src/schedule/worker.ts",
        scheduleSig,
      ),
    ).toBe(true);
    expect(
      matches(
        "bun --smol run /app/runtime/0.10.11/src/monitoring/worker.ts",
        scheduleSig,
      ),
    ).toBe(false);
  });
});

// Every branch that can reach a kill. `reclaim` is the only decision that
// signals a process, so each test below is really asking: could this input
// have killed something it should not have?
describe("decideWorkerSlot", () => {
  const DAEMON = 900;
  const WORKER = 4242;
  const signature = ["src/schedule/worker.ts"];
  const running = { status: "running" as const, pid: WORKER };
  const ours = `bun --smol run /app/runtime/0.11.7/src/schedule/worker.ts`;
  const previous = `bun --smol run /app/runtime/0.10.11/src/schedule/worker.ts`;
  const alive = () => true;
  const dead = () => false;

  const decide = (
    row: { pid: number; ppid: number; command: string } | null,
    isOwnerAlive = alive,
    pid1OwnsWorkers = false,
    status: WorkerProcessStatus = running,
  ) =>
    decideWorkerSlot(
      status,
      row,
      signature,
      DAEMON,
      isOwnerAlive,
      pid1OwnsWorkers,
    );

  test("spawns when the PID file names nothing running", () => {
    expect(decide(null, alive, false, { status: "not_running" })).toEqual({
      action: "spawn",
    });
  });

  test("adopts this daemon's own worker", () => {
    expect(decide({ pid: WORKER, ppid: DAEMON, command: ours })).toEqual({
      action: "adopt",
      pid: WORKER,
    });
  });

  test("reclaims a worker reparented to init after its daemon died", () => {
    expect(decide({ pid: WORKER, ppid: 1, command: previous })).toEqual({
      action: "reclaim",
      pid: WORKER,
    });
  });

  test("reclaims a worker whose owner is gone", () => {
    expect(decide({ pid: WORKER, ppid: 777, command: previous }, dead)).toEqual(
      {
        action: "reclaim",
        pid: WORKER,
      },
    );
  });

  // `isOwnerAlive` is "is the owner a daemon", not "does that PID exist". These
  // workers have exactly one legitimate owner, so a recycled owner PID must not
  // keep a stranded worker looking owned.
  test("adopts a worker a live daemon owns", () => {
    expect(decide({ pid: WORKER, ppid: 777, command: ours }, alive)).toEqual({
      action: "adopt",
      pid: WORKER,
    });
  });

  test("reclaims a worker whose owner PID was recycled to a non-daemon", () => {
    const ownerIsNotADaemon = () => false;
    expect(
      decide({ pid: WORKER, ppid: 777, command: previous }, ownerIsNotADaemon),
    ).toEqual({ action: "reclaim", pid: WORKER });
  });

  // In a container the daemon is PID 1, so a worker parented to 1 is a live
  // sibling's, not an orphan.
  test("adopts a PID-1 child when PID 1 is the daemon", () => {
    expect(
      decide({ pid: WORKER, ppid: 1, command: ours }, alive, true),
    ).toEqual({ action: "adopt", pid: WORKER });
  });

  // The cases below must never reach a kill. Unmatched command lines spawn
  // a new worker without signalling the stranger holding the recycled PID.
  test("never signals an unrelated process on a recycled PID", () => {
    expect(
      decide({ pid: WORKER, ppid: 1, command: "/usr/bin/postgres -D /data" }),
    ).toEqual({ action: "spawn" });
  });

  test("never signals another project's worker.ts on a recycled PID", () => {
    expect(
      decide({
        pid: WORKER,
        ppid: 1,
        command: "bun run /home/dev/side-project/worker.ts",
      }),
    ).toEqual({ action: "spawn" });
  });

  test("never signals a different worker kind holding this slot", () => {
    expect(
      decide({
        pid: WORKER,
        ppid: 1,
        command: "bun --smol run /app/runtime/0.10.11/src/monitoring/worker.ts",
      }),
    ).toEqual({ action: "spawn" });
  });

  test("never signals when the process table could not be read", () => {
    expect(decide(null)).toEqual({ action: "adopt", pid: WORKER });
  });
});

// Escalation happens after an awaited SIGTERM grace, so the PID alone cannot
// carry identity across it: the orphan may exit mid-wait and the OS may hand
// its PID to a stranger, or the process table may simply fail to answer.
// Only a positive re-match escalates, and only a proven "gone" releases the
// slot; a live PID whose identity cannot be read resolves to reuse, because
// releasing it would spawn a second worker next to a live one.
describe("classifyOrphanAfterWait", () => {
  const signature = ["src/schedule/worker.ts"];
  const ours = "bun --smol run /app/runtime/0.10.11/src/schedule/worker.ts";

  test("dead PID: gone, slot may be released", () => {
    expect(classifyOrphanAfterWait(false, null, signature)).toBe("gone");
    expect(classifyOrphanAfterWait(false, ours, signature)).toBe("gone");
  });

  test("still this worker: escalation proceeds", () => {
    expect(classifyOrphanAfterWait(true, ours, signature)).toBe("orphan");
  });

  test("PID reused by a stranger: orphan exited, never SIGKILL", () => {
    expect(
      classifyOrphanAfterWait(true, "/usr/bin/postgres -D /data", signature),
    ).toBe("gone");
  });

  test("PID reused by a different worker kind: never SIGKILL", () => {
    expect(
      classifyOrphanAfterWait(
        true,
        "bun --smol run /app/runtime/0.10.11/src/monitoring/worker.ts",
        signature,
      ),
    ).toBe("gone");
  });

  // The fail-safe vex pinned: a live PID with an unreadable command line is
  // neither killable nor releasable.
  test("alive but command unreadable: identity-unreadable, reuse the slot", () => {
    expect(classifyOrphanAfterWait(true, null, signature)).toBe(
      "identity-unreadable",
    );
  });
});

const GUARD_INTERVAL_MS = 20;
const SETTLE_MS = GUARD_INTERVAL_MS * 6;

let tempDirs: string[] = [];
let disposers: Array<() => void> = [];

function mkPidFile(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "pid-guard-test-"));
  tempDirs.push(dir);
  const path = join(dir, "worker.pid");
  writeFileSync(path, contents, "utf-8");
  return path;
}

afterEach(() => {
  for (const dispose of disposers) {
    dispose();
  }
  disposers = [];
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe("cleanupWorkerPidFile", () => {
  test("removes a file naming this process", () => {
    const path = mkPidFile(String(process.pid));
    cleanupWorkerPidFile(path);
    expect(existsSync(path)).toBe(false);
  });

  test("leaves a file naming another process", () => {
    const path = mkPidFile(String(process.pid + 1));
    cleanupWorkerPidFile(path);
    expect(existsSync(path)).toBe(true);
  });

  test("no-ops on a missing file", () => {
    const path = mkPidFile(String(process.pid));
    rmSync(path);
    expect(() => cleanupWorkerPidFile(path)).not.toThrow();
  });
});

describe("startWorkerPidFileGuard", () => {
  function startGuard(path: string): { evictions: string[] } {
    const evictions: string[] = [];
    const dispose = startWorkerPidFileGuard(path, {
      intervalMs: GUARD_INTERVAL_MS,
      onEvicted: (reason) => {
        evictions.push(reason);
      },
    });
    disposers.push(dispose);
    return { evictions };
  }

  test("does not evict while the file names this process", async () => {
    const path = mkPidFile(String(process.pid));
    const { evictions } = startGuard(path);
    await Bun.sleep(SETTLE_MS);
    expect(evictions).toEqual([]);
  });

  test("evicts synchronously on arm when the file already names a successor", () => {
    const path = mkPidFile(String(process.pid + 1));
    const { evictions } = startGuard(path);
    // No await: the on-arm check runs synchronously inside the guard, so a
    // worker superseded before it starts work evicts without any interval
    // elapsing. This is the property the workers rely on when they arm the
    // guard right before their first tick.
    expect(evictions.length).toBe(1);
    expect(evictions[0]).toContain(String(process.pid + 1));
  });

  test("evicts synchronously on arm when the file is already missing", () => {
    const path = mkPidFile(String(process.pid));
    rmSync(path);
    const { evictions } = startGuard(path);
    expect(evictions.length).toBe(1);
  });

  test("does not evict on arm while the file names this process", () => {
    const path = mkPidFile(String(process.pid));
    const { evictions } = startGuard(path);
    expect(evictions).toEqual([]);
  });

  test("evicts exactly once when the file names a successor", async () => {
    const path = mkPidFile(String(process.pid));
    const { evictions } = startGuard(path);
    writeFileSync(path, String(process.pid + 1), "utf-8");
    await Bun.sleep(SETTLE_MS);
    expect(evictions.length).toBe(1);
    expect(evictions[0]).toContain(String(process.pid + 1));
  });

  test("evicts when the file is missing", async () => {
    const path = mkPidFile(String(process.pid));
    const { evictions } = startGuard(path);
    rmSync(path);
    await Bun.sleep(SETTLE_MS);
    expect(evictions.length).toBe(1);
  });

  test("the disposer stops the guard before it can evict", async () => {
    const path = mkPidFile(String(process.pid));
    const evictions: string[] = [];
    const dispose = startWorkerPidFileGuard(path, {
      intervalMs: GUARD_INTERVAL_MS,
      onEvicted: (reason) => {
        evictions.push(reason);
      },
    });
    dispose();
    rmSync(path);
    await Bun.sleep(SETTLE_MS);
    expect(evictions).toEqual([]);
  });
});

/**
 * Guard against deriving a filesystem path from a `file:` URL's `.pathname`.
 *
 * `URL.pathname` is percent-encoded, so any path segment containing a space
 * survives as `%20` and every downstream `existsSync` / spawn against it
 * fails. This is not theoretical: macOS desktop installs live under
 * `~/Library/Application Support/…`, so the encoded form broke every
 * background worker spawn on that platform. `fileURLToPath()` decodes.
 *
 * Two shapes are checked:
 *   1. `.pathname` read off a URL built from `import.meta.url`.
 *   2. `.pathname` passed inside a `cmd: [...]` spawn array, the sink that
 *      turns an encoded path into a "Module not found" at runtime.
 */

const SRC_DIR = join(import.meta.dir, "..");

/** This guard's own file, which necessarily contains the forbidden patterns. */
const SELF = relative(SRC_DIR, import.meta.path);

/** `.pathname` read off a URL derived from `import.meta.url`. */
const IMPORT_META_URL_PATHNAME =
  /import\.meta\.url[\s\S]{0,80}?\)\s*\.pathname/;

/** A `cmd: [...]` spawn array (bounded so it can't run away over a file). */
const SPAWN_CMD_ARRAY = /cmd:\s*\[[\s\S]{0,300}?\]/g;

function collectSourceFiles(rootDir: string): string[] {
  const pending = [rootDir];
  const files: string[] = [];

  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) {
      continue;
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") {
          pending.push(fullPath);
        }
        continue;
      }
      if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

function offenders(predicate: (source: string) => boolean): string[] {
  return collectSourceFiles(SRC_DIR)
    .map((path) => ({ path, rel: relative(SRC_DIR, path) }))
    .filter(({ rel }) => rel !== SELF)
    .filter(({ path }) => predicate(readFileSync(path, "utf-8")))
    .map(({ rel }) => rel)
    .sort();
}

describe("file URL → path guard", () => {
  test("worker paths containing spaces are decoded before spawning", () => {
    const path = join(tmpdir(), "Application Support", "worker.ts");
    expect(resolveWorkerCommand(pathToFileURL(path)).at(-1)).toBe(path);
  });
  test("no path is derived from import.meta.url via .pathname", () => {
    expect(
      offenders((source) => IMPORT_META_URL_PATHNAME.test(source)),
    ).toEqual([]);
  });

  test("no .pathname is passed as a spawn argument", () => {
    expect(
      offenders((source) =>
        [...source.matchAll(SPAWN_CMD_ARRAY)].some((match) =>
          match[0].includes(".pathname"),
        ),
      ),
    ).toEqual([]);
  });
});

const RUNNING: WorkerProcessStatus = { status: "running", pid: 100 };
const NOT_RUNNING: WorkerProcessStatus = { status: "not_running" };

describe("createWorkerSupervisor", () => {
  test("does not respawn a running worker", async () => {
    let respawns = 0;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => RUNNING,
      respawn: async () => {
        respawns++;
        return { pid: 1, alreadyRunning: false };
      },
    });

    await sup.ensureAlive();

    expect(respawns).toBe(0);
  });

  test("respawns a dead worker and fires onRespawn with the pid", async () => {
    let respawns = 0;
    let respawnedPid: number | undefined;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        respawns++;
        return { pid: 42, alreadyRunning: false };
      },
      onRespawn: (pid) => {
        respawnedPid = pid;
      },
    });

    await sup.ensureAlive();

    expect(respawns).toBe(1);
    expect(respawnedPid).toBe(42);
  });

  test("does not fire onRespawn when the worker was already running", async () => {
    let onRespawnCalls = 0;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => ({ pid: 42, alreadyRunning: true }),
      onRespawn: () => {
        onRespawnCalls++;
      },
    });

    await sup.ensureAlive();

    expect(onRespawnCalls).toBe(0);
  });

  test("backs off after a failed respawn and skips attempts within the window", async () => {
    let respawns = 0;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        respawns++;
        throw new Error("spawn failed");
      },
      minBackoffMs: 1000,
      maxBackoffMs: 10_000,
    });

    await sup.ensureAlive(0); // attempt 1 fails → nextAttemptAt = 1000
    expect(respawns).toBe(1);
    await sup.ensureAlive(500); // within backoff → skipped
    expect(respawns).toBe(1);
    await sup.ensureAlive(1500); // past backoff → attempt 2
    expect(respawns).toBe(2);
  });

  test("fires onPersistentFailure exactly once at the threshold", async () => {
    let persistentCalls = 0;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        throw new Error("nope");
      },
      minBackoffMs: 1,
      maxBackoffMs: 1,
      persistentFailureThreshold: 3,
      onPersistentFailure: () => {
        persistentCalls++;
      },
    });

    await sup.ensureAlive(0); // fail 1
    await sup.ensureAlive(10); // fail 2
    await sup.ensureAlive(20); // fail 3 → fires
    await sup.ensureAlive(30); // fail 4 → no additional fire

    expect(persistentCalls).toBe(1);
  });

  test("a later successful respawn resets the failure counters", async () => {
    let mode: "fail" | "ok" = "fail";
    let persistentCalls = 0;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        if (mode === "fail") {
          throw new Error("nope");
        }
        return { pid: 7, alreadyRunning: false };
      },
      minBackoffMs: 1,
      maxBackoffMs: 1,
      persistentFailureThreshold: 2,
      onPersistentFailure: () => {
        persistentCalls++;
      },
    });

    await sup.ensureAlive(0); // fail 1
    mode = "ok";
    await sup.ensureAlive(10); // success → resets counter
    mode = "fail";
    await sup.ensureAlive(20); // fail 1 again (counter was reset)

    expect(persistentCalls).toBe(0);
  });

  test("does not respawn while suppressed (operator stop)", async () => {
    let respawns = 0;
    let suppressed = true;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        respawns++;
        return { pid: 1, alreadyRunning: false };
      },
      isSuppressed: () => suppressed,
    });

    await sup.ensureAlive();
    expect(respawns).toBe(0);

    suppressed = false;
    await sup.ensureAlive();
    expect(respawns).toBe(1);
  });

  test("dispose mid-respawn kills the child that resolves after disposal", async () => {
    let releaseRespawn: () => void = () => {};
    const respawnGate = new Promise<void>((resolve) => {
      releaseRespawn = resolve;
    });
    let killedPid: number | undefined;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        await respawnGate;
        return { pid: 99, alreadyRunning: false };
      },
      killChild: (pid) => {
        killedPid = pid;
      },
    });

    const inflight = sup.ensureAlive(); // starts respawn, awaits the gate
    sup.dispose(); // dispose while the respawn is in flight
    releaseRespawn(); // respawn resolves now
    await inflight;

    expect(killedPid).toBe(99);
  });

  test("suppression mid-respawn kills the child and skips onRespawn (operator stop)", async () => {
    let releaseRespawn: () => void = () => {};
    const respawnGate = new Promise<void>((resolve) => {
      releaseRespawn = resolve;
    });
    let suppressed = false;
    let killedPid: number | undefined;
    let onRespawnCalls = 0;
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        await respawnGate;
        return { pid: 77, alreadyRunning: false };
      },
      isSuppressed: () => suppressed,
      killChild: (pid) => {
        killedPid = pid;
      },
      onRespawn: () => {
        onRespawnCalls++;
      },
    });

    const inflight = sup.ensureAlive(); // probes dead, starts respawn, awaits gate
    suppressed = true; // operator stop lands while the respawn is in flight
    releaseRespawn(); // respawn resolves now
    await inflight;

    expect(killedPid).toBe(77);
    expect(onRespawnCalls).toBe(0);
  });

  test("concurrent ensureAlive calls do not double-spawn", async () => {
    let respawns = 0;
    let releaseRespawn: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseRespawn = resolve;
    });
    const sup = createWorkerSupervisor({
      label: "t",
      probe: () => NOT_RUNNING,
      respawn: async () => {
        respawns++;
        await gate;
        return { pid: 1, alreadyRunning: false };
      },
    });

    const a = sup.ensureAlive();
    const b = sup.ensureAlive(); // skipped by the inFlight guard
    releaseRespawn();
    await Promise.all([a, b]);

    expect(respawns).toBe(1);
  });
});
