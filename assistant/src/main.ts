#!/usr/bin/env bun
process.title = "cadet-assistant";

import { type StopTask, type Task } from "@mycadet/shared/lifecycle";

import { startAcpSessionManager } from "./acp/index.js";
import { startAppPinReconcileSweep } from "./apps/app-pin-reconciler.js";
import { syncAvatarToCloud } from "./avatar/sync-avatar.js";
import { startTwilioProvider } from "./calls/call-recovery.js";
import { syncWorkspaceIdentityToPlatform } from "./cloud/sync-identity.js";
import { loadEnv } from "./config/env.js";
import { initializeCesClient } from "./credential-execution/ces-runtime.js";
import { startConfigWatcher } from "./daemon/config-watcher.js";
import { startConversationStore } from "./daemon/conversation-store.js";
import { startPidFile } from "./daemon/daemon-control.js";
import { setStartupComplete } from "./daemon/daemon-readiness.js";
import { startDiskPressureGuardForLifecycle } from "./daemon/disk-pressure-guard-lifecycle.js";
import { startEventLoopWatchdog } from "./daemon/event-loop-watchdog.js";
import { initializePlugins } from "./daemon/external-plugins-bootstrap.js";
import { startResumeConversations } from "./daemon/interrupted-turn-reconciler.js";
import { startOrphanReaper } from "./daemon/orphan-reaper.js";
import { startResourcePressureGuardForLifecycle } from "./daemon/resource-pressure-guard-lifecycle.js";
import {
  exitDuringStartup,
  installShutdownHandlers,
} from "./daemon/shutdown-handlers.js";
import { emitError } from "./daemon/startup-error.js";
import { startHeartbeatService } from "./heartbeat/heartbeat-service.js";
import { startCliIpcServer } from "./ipc/assistant-server.js";
import { startConfiguredMcpServers } from "./mcp/startup.js";
import { startMonitoring } from "./monitoring/control.js";
import { startEmbeddingRuntimeManager } from "./persistence/embeddings/embedding-backend.js";
import { startLexicalBackfillOnUpgrade } from "./persistence/job-handlers/message-lexical-backfill.js";
import { initializeProviders } from "./providers/registry.js";
import { startRouteHost } from "./routes/control.js";
import { startChannelRetrySweep } from "./runtime/channel-retry-sweep.js";
import { startRuntimeHttpServer } from "./runtime/http-server.js";
import { startGuardianExpirySweep } from "./runtime/routes/guardian-expiry-sweep.js";
import { startInferenceProfileSessionReaper } from "./runtime/routes/inference-profile-session-reaper.js";
import { startPluginScheduleReconcileSweep } from "./schedule/plugin-schedule-reconciler.js";
import { startScheduler } from "./schedule/scheduler.js";
import { startSubagentManager } from "./subagent/manager.js";
import { startTelegramWebhookHealthSweep } from "./telegram/webhook-health.js";
import { startBrowserManager } from "./tools/browser/browser-manager.js";
import { getLogger } from "./util/logger.js";
import { startWatcherEngine } from "./watcher/watcher-store.js";
import { startWorkflowManager } from "./workflows/run-manager.js";
import { startCommitEnrichmentService } from "./workspace/commit-message-enrichment-service.js";
import { startWorkspaceMigrations } from "./workspace/start.js";

const log = getLogger("main");

async function main(): Promise<void> {
  const startupStartedAt = Date.now();
  loadEnv();

  const shutdownTasks: StopTask[] = [];
  installShutdownHandlers(shutdownTasks);

  // HTTP must serve probes during migrations, then drain before SQLite closes.
  // Register these stops in dependency order so PID cleanup still runs last.
  shutdownTasks.push(startPidFile());
  const stopBrowser = startBrowserManager();
  const stopHttp = await startRuntimeHttpServer();
  const stopWorkspace = await startWorkspaceMigrations();
  shutdownTasks.push(stopWorkspace, stopBrowser);
  if (stopHttp) {
    shutdownTasks.push(stopHttp);
  }

  const tasks: Task[] = [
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
    // Expiry and cleanup can still run on an open database in degraded mode.
    startGuardianExpirySweep,
    startInferenceProfileSessionReaper,
    startTelegramWebhookHealthSweep,
    startPluginScheduleReconcileSweep,
    startAppPinReconcileSweep,
    startScheduler,
    startLexicalBackfillOnUpgrade,
    startRouteHost,
    startHeartbeatService,
    startResumeConversations,
    startWatcherEngine,
    startChannelRetrySweep,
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
