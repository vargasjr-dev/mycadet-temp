import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";

import { resetDbForTesting } from "../db-test-helpers.js";
import { useSuiteEnv } from "./test-env.js";

/** Suites that erase workspace contents or replace schemas need their own files and connections. */
export function useTemporaryWorkspace(): string {
  const workspace = realpathSync(
    mkdtempSync(join(tmpdir(), "cadet-workspace-")),
  );
  resetDbForTesting();
  useSuiteEnv("CADET_WORKSPACE_DIR", workspace);
  afterAll(() => {
    resetDbForTesting();
    rmSync(workspace, { recursive: true, force: true });
  });
  return workspace;
}
