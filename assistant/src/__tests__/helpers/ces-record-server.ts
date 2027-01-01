import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import { useSuiteEnv } from "./test-env.js";

/** Keep the same discovery path when an outage test stops and restarts CES. */
export function useCesRecordServer() {
  const socketDir = mkdtempSync(join(tmpdir(), "cadet-test-ces-"));
  useSuiteEnv("CES_SOCKET_DIR", socketDir);
  const server = startTestCesRecordServer({ socketDir });
  afterAll(async () => {
    try {
      await server.stop();
    } finally {
      rmSync(socketDir, { recursive: true, force: true });
    }
  });
  return server;
}
