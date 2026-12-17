import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  _resetGitServiceRegistry,
  getAllWorkspaceGitServices,
  getWorkspaceGitService,
} from "../workspace/git-service.js";
import { startWorkspaceGitHeartbeat } from "./workspace-git-heartbeat.js";

describe("workspace git heartbeat on the monitoring worker", () => {
  const original = process.env.CADET_WORKSPACE_DIR;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "cadet-monitor-heartbeat-"));
    process.env.CADET_WORKSPACE_DIR = dir;
    _resetGitServiceRegistry();
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env.CADET_WORKSPACE_DIR;
    } else {
      process.env.CADET_WORKSPACE_DIR = original;
    }
    _resetGitServiceRegistry();
    rmSync(dir, { recursive: true, force: true });
  });

  test("registers the workspace and commits pending changes once on shutdown", async () => {
    const handle = startWorkspaceGitHeartbeat();
    try {
      expect(startWorkspaceGitHeartbeat()).toBe(handle);
      expect(getAllWorkspaceGitServices().has(dir)).toBe(true);
      await getWorkspaceGitService(dir).ensureInitialized();
      const file = join(dir, "session.txt");
      writeFileSync(file, "pending");
      const stop = handle.stop();
      expect(handle.stop()).toBe(stop);
      await stop;
      writeFileSync(file, "later");
      await handle.stop();
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: dir, encoding: "utf8" });
      expect(git("show", "HEAD:session.txt")).toBe("pending");
      expect(git("log", "-1", "--pretty=%B")).toContain("shutdown");
    } finally {
      await handle.stop();
    }
  });

  test("only the monitoring worker runs the workspace heartbeat", () => {
    const source = (path: string) =>
      readFileSync(join(import.meta.dir, "..", path), "utf8");
    const worker = source("monitoring/worker.ts");
    expect(worker).toContain("startWorkspaceGitHeartbeat(");
    expect(worker).toContain("await workspaceGitHeartbeat?.stop()");
    for (const file of ["main.ts", "daemon/shutdown-handlers.ts"]) {
      expect(source(file)).not.toContain("workspace/heartbeat-service");
      expect(source(file)).not.toContain("startWorkspaceGitHeartbeat");
    }
  });
});
