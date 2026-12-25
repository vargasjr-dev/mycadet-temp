import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, beforeEach, spyOn } from "bun:test";

import { overrideWorkerSpawnForTesting } from "../../util/worker-process.js";
// Above the platform PID limit so the real process table cannot supply a matching worker.
export function useWorkerProcess(pidPath: () => string) {
  const pid = 2_000_000_000;
  const launches: Array<{ cmd: string[]; detached: boolean }> = [];
  const signals: Array<string | number | undefined> = [];
  let crash = false;
  let rejectStop = false;
  let restore: () => void;
  function running() {
    mkdirSync(dirname(pidPath()), { recursive: true });
    writeFileSync(pidPath(), String(pid));
  }
  beforeEach(() => {
    crash = false;
    rejectStop = false;
    signals.length = 0;
    launches.length = 0;
    const kill = spyOn(process, "kill").mockImplementation((target, signal) => {
      if (target !== pid) {
        throw new Error("Unexpected signal target");
      }
      if (signal !== 0) {
        signals.push(signal);
        if (rejectStop) {
          throw new Error("kill EPERM");
        }
      }
      return true;
    });
    const reset = overrideWorkerSpawnForTesting(({ cmd, detached }) => {
      launches.push({ cmd, detached });
      if (!crash) {
        running();
      }
      return {
        pid,
        unref() {},
        kill() {
          signals.push("SIGTERM");
        },
        exited: crash ? Promise.resolve(1) : undefined,
      };
    });
    restore = () => {
      reset();
      kill.mockRestore();
    };
  });
  afterEach(() => {
    restore();
    rmSync(pidPath(), { force: true });
  });
  return {
    pid,
    running,
    signals,
    launches,
    exitEarly() {
      crash = true;
    },
    rejectStop() {
      rejectStop = true;
    },
  };
}
