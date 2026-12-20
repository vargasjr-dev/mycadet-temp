#!/usr/bin/env bun
process.title = "cadet-assistant";

import { type StopTask, type Task } from "@mycadet/shared/lifecycle";
import { config as dotenvConfig } from "dotenv";

import { startAcpSessionManager } from "./acp/index.js";
import { startAppPinReconcileSweep } from "./apps/app-pin-reconciler.js";
import { syncAvatarToCloud } from "./avatar/sync-avatar.js";
import { startTwilioProvider } from "./calls/call-recovery.js";
import { syncWorkspaceIdentityToPlatform } from "./cloud/sync-identity.js";
import { validateEnv } from "./config/env.js";
import { initializeCesClient } from "./credential-execution/ces-runtime.js";
import { startConfigWatcher } from "./daemon/config-watcher.js";
import { startConversationStore } from "./daemon/conversation-store.js";
import { startPidFile } from "./daemon/daemon-control.js";
import {
  finishMigrations,
  setDbMigrating,
  setDbMigrationFailed,
  setStartupComplete,
} from "./daemon/daemon-readiness.js";
import { startDiskPressureGuardForLifecycle } from "./daemon/disk-pressure-guard-lifecycle.js";
import { startEventLoopWatchdog } from "./daemon/event-loop-watchdog.js";
import { initializePlugins } from "./daemon/external-plugins-bootstrap.js";
import { startResumeConversations } from "./daemon/interrupted-turn-reconciler.js";
import { startOrphanReaper } from "./daemon/orphan-reaper.js";
import { startResourcePressureGuardForLifecycle } from "./daemon/resource-pressure-guard-lifecycle.js";
import {
  exitDuringStartup,
  installShutdownHandlers,
  stopBackgroundServices,
  stopDatabase,
} from "./daemon/shutdown-handlers.js";
import { emitError } from "./daemon/startup-error.js";
import { startHeartbeatService } from "./heartbeat/heartbeat-service.js";
import { startCliIpcServer } from "./ipc/assistant-server.js";
import { startConfiguredMcpServers } from "./mcp/startup.js";
import { startMonitoring } from "./monitoring/control.js";
import { recordDaemonBootTime } from "./monitoring/daemon-boot-time.js";
import { seedOAuthProviders } from "./oauth/seed-providers.js";
import { getMaxPersistedConversationSeq } from "./persistence/conversation-crud.js";
import {
  initializeDb,
  type InitializeDbResult,
} from "./persistence/db-init.js";
import { startEmbeddingRuntimeManager } from "./persistence/embeddings/embedding-backend.js";
import { startLexicalBackfillOnUpgrade } from "./persistence/job-handlers/message-lexical-backfill.js";
import { clearLifecycleQuiesce } from "./persistence/lifecycle-quiesce.js";
import { ensurePromptFiles } from "./prompts/system-prompt.js";
import { initializeProviders } from "./providers/registry.js";
import { startRouteHost } from "./routes/control.js";
import { floorSeqAbove } from "./runtime/assistant-stream-state.js";
import {
  startRuntimeHttpServer,
  startRuntimeHttpServerBackgroundSweeps,
} from "./runtime/http-server.js";
import { markCurrentProcessAsMain } from "./runtime/process-role.js";
import { startScheduler } from "./schedule/scheduler.js";
import { startSubagentManager } from "./subagent/manager.js";
import { startBrowserManager } from "./tools/browser/browser-manager.js";
import {
  ensureDataDir,
  getDotEnvPath,
  getWorkspaceDir,
} from "./util/layout.js";
import { getLogger } from "./util/logger.js";
import { DAEMON_OOM_SCORE_ADJ, setOomScoreAdj } from "./util/oom-priority.js";
import { APP_VERSION } from "./version.js";
import { startWatcherEngine } from "./watcher/watcher-store.js";
import { startWorkflowManager } from "./workflows/run-manager.js";
import { startCommitEnrichmentService } from "./workspace/commit-message-enrichment-service.js";
import { WORKSPACE_MIGRATIONS } from "./workspace/migrations/registry.js";
import { runWorkspaceMigrations } from "./workspace/migrations/runner.js";

const log = getLogger("main");

function loadDotEnv(): void {
  dotenvConfig({ path: getDotEnvPath(), quiet: true });
}

async function main(): Promise<void> {
  // Identify this process as the Assistant before anything can publish: it owns
  // the event hub real clients subscribe to, so plugin-facing publishes made
  // here fan out locally rather than routing to the Assistant over IPC.
  markCurrentProcessAsMain();
  // Before the first spawn: every child inherits this value and resets its
  // own, so the kernel OOM killer takes a tool or worker before the Assistant.
  const oomProtected = setOomScoreAdj(DAEMON_OOM_SCORE_ADJ);

  const startupStartedAt = Date.now();
  // dotenv loads before the first log call so the lazy root logger
  // initializes against the final CADET_WORKSPACE_DIR / log path, not
  // whatever was in the live environment at process spawn.
  loadDotEnv();
  validateEnv();
  log.info(
    {
      version: APP_VERSION,
      oomScoreAdj: oomProtected ? DAEMON_OOM_SCORE_ADJ : undefined,
    },
    "Assistant starting",
  );

  const shutdownTasks: StopTask[] = [];
  installShutdownHandlers(shutdownTasks);

  ensureDataDir();

  // Persist this process's boot time for the monitor's out-of-process recovery
  // pass, which fences its stale-`processing_started_at` sweep on it: a flag
  // set before boot belongs to a process that has exited, one at or after it to
  // a live turn. Recorded before any turn can start so every live flag is at or
  // after it.
  recordDaemonBootTime(startupStartedAt);

  setDbMigrating();

  // The PID stays published until all other tasks have drained.
  const tasks: Task[] = [
    startPidFile,
    () => stopBackgroundServices,
    () => stopDatabase,
    startBrowserManager,
    // Serve health probes while migrations run. Drain HTTP before SQLite.
    startRuntimeHttpServer,
    initializeWorkspace,
    startTwilioProvider,
    startCommitEnrichmentService,
    initializeCesClient,
    // The monitor commits pending workspace changes after conversations drain.
    startMonitoring,
    startConversationStore,
    initializePlugins,
    initializeProviders,
    syncWorkspaceIdentityToPlatform,
    syncAvatarToCloud,
    startCliIpcServer,
    startConfiguredMcpServers,
    startConfigWatcher,
    startDiskPressureGuardForLifecycle,
    startResourcePressureGuardForLifecycle,
    startOrphanReaper,
    startEventLoopWatchdog,
    startWorkflowManager,
    startAcpSessionManager,
    startSubagentManager,
    startAppPinReconcileSweep,
    startScheduler,
    startLexicalBackfillOnUpgrade,
    startRouteHost,
    startHeartbeatService,
    startResumeConversations,
    startWatcherEngine,
    // A cold embedding runtime download can take minutes.
    startEmbeddingRuntimeManager,
  ];

  for (const task of tasks) {
    const stop = await task();
    if (stop) {
      shutdownTasks.push(stop);
    }
  }

  setStartupComplete();

  log.info({ durationMs: Date.now() - startupStartedAt }, "Assistant started");
}

async function initializeWorkspace(): Promise<void> {
  log.info("Assistant startup: initializing DB");
  ensurePromptFiles();

  // Workspace migrations need an open database even on a degraded boot.
  let initResult: InitializeDbResult | undefined;
  try {
    initResult = await initializeDb();
    // Clear the previous boot's lease before yielding to HTTP.
    clearLifecycleQuiesce();
    // Never reuse a sequence number already served to a client. The anchor
    // column may be unavailable after a failed migration.
    try {
      floorSeqAbove(getMaxPersistedConversationSeq());
    } catch (err) {
      log.warn(
        { err },
        "stream seq floor from persisted anchors failed — continuing startup",
      );
    }
    if (initResult.migrationsOk) {
      log.info("Assistant startup: DB initialized");
    } else {
      setDbMigrationFailed(undefined, initResult);
      log.error(initResult, "Assistant startup: DB migrations failed");
    }
    // Guardian expiry still runs on an open database in degraded mode.
    startRuntimeHttpServerBackgroundSweeps();
  } catch (err) {
    setDbMigrationFailed(err);
    log.error(
      { err },
      "DB initialization failed — continuing startup in degraded mode",
    );
  }

  if (!initResult) {
    return;
  }

  try {
    seedOAuthProviders();
  } catch (err) {
    log.warn({ err }, "OAuth provider seeding failed — continuing startup");
  }

  const summary = await runWorkspaceMigrations(
    getWorkspaceDir(),
    WORKSPACE_MIGRATIONS,
  );
  log.info(summary, "Assistant startup: workspace migrations complete");
  finishMigrations();
}

main().catch((err) => {
  // Try structured log first; fall back to console.error because
  // startDaemon() captures the child process's stderr to surface error
  // details to the user's terminal.
  try {
    log.error({ err }, "Assistant process failed to start");
  } catch {
    console.error(err);
  }
  emitError(err);
  exitDuringStartup(1);
});
