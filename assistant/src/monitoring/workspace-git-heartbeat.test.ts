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
    const stop = startWorkspaceGitHeartbeat();
    try {
      expect(getAllWorkspaceGitServices().has(dir)).toBe(true);
      await getWorkspaceGitService(dir).ensureInitialized();
      writeFileSync(join(dir, "session.txt"), "pending");
    } finally {
      await stop();
    }

    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    expect(git("show", "HEAD:session.txt")).toBe("pending");
    expect(git("log", "-1", "--pretty=%B")).toContain("shutdown");
  });

  test("only the monitoring worker runs the workspace heartbeat", () => {
    const source = (path: string) =>
      readFileSync(join(import.meta.dir, "..", path), "utf8");
    const worker = source("monitoring/worker.ts");
    expect(worker.match(/startWorkspaceGitHeartbeat\(/g)).toHaveLength(1);
    expect(worker).toContain("await stopWorkspaceGitHeartbeat?.()");
    for (const file of ["main.ts", "daemon/shutdown-handlers.ts"]) {
      expect(source(file)).not.toContain("workspace/heartbeat-service");
      expect(source(file)).not.toContain("startWorkspaceGitHeartbeat");
    }
  });
});
