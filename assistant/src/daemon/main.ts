#!/usr/bin/env bun
process.title = "cadet-daemon"; // TODO: Rename this to `cadet-assistant`

import { getDataDir, getWorkspaceDir } from "../util/layout.js";
import { getLogger } from "../util/logger.js";
import { runDaemon } from "./lifecycle.js";
import { emitDaemonError } from "./startup-error.js";

// TODOS:
// Inline `runDaemon` into this file
// move this file to `assistant/src/main.ts`
// rename `runDaemon` to `main()`
runDaemon().catch((err) => {
  // Try structured log first; fall back to console.error because
  // startDaemon() captures the child process's stderr to surface error
  // details to the parent process.
  try {
    const log = getLogger("daemon-main");
    log.fatal({ err }, "Failed to start daemon");
  } catch {
    // Logger may not be initialized yet
  }
  console.error("Failed to start assistant:", err);
  console.error(
    `Troubleshooting: check if another assistant is already running, verify ${getWorkspaceDir()} permissions, and review logs at ${getDataDir()}/logs/`,
  );
  // Emit a structured error line as the last line of stderr so consumers
  // (e.g. the macOS app) can parse it reliably.
  emitDaemonError(err);
  process.exit(1);
});
