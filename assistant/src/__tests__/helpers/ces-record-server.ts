import { afterAll } from "bun:test";

import { startTestCesRecordServer } from "@mycadet/ces-client/test-support";

import { saveEnv } from "./test-env.js";

/** The server redirects discovery on both start and stop, including simulated outages. */
export function useCesRecordServer() {
  const restoreEnv = saveEnv("CES_SOCKET_DIR");
  const server = startTestCesRecordServer();
  afterAll(async () => {
    try {
      await server.stop();
    } finally {
      restoreEnv();
    }
  });
  return server;
}
