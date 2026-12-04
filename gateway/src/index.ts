import { type StopTask, type Task } from "@mycadet/shared/lifecycle";
import { startConfigFileWatcher } from "./config-file-watcher.js";
import { startCredentialWatcher } from "./credential-watcher.js";
import { startPluginIngressWebhookRouteWatcher } from "./channels/plugin-webhook-route-sync.js";
import { getLogger } from "./logger.js";
import { startLogRetentionSweep } from "./log-retention-sweep.js";
import { initGatewayFileSystem } from "./gateway-file-system.js";
import { startDiscordGateway } from "./discord/lifecycle.js";
import { startSlackGateway } from "./slack/lifecycle.js";
import { startSleepWakeDetector } from "./sleep-wake-detector.js";
import { startIpcServer } from "./ipc/server.js";
import { startTunnelClient } from "./tunnel/lifecycle.js";
import { markDraining, startServer } from "./server.js";
import { startInboundEventExpirationCleanup } from "./channels/inbound-event.js";
import { startEmail } from "./email/lifecycle.js";
import { startTelegram } from "./telegram/lifecycle.js";
import { startWhatsapp } from "./whatsapp/lifecycle.js";
process.title = "cadet-gateway";

const log = getLogger("main");

async function main() {
  // Handlers install before anything can start: a signal during startup
  // drains whichever tasks have started so far.
  const shutdownTasks: StopTask[] = [];
  process.on("SIGTERM", () => {
    log.info("SIGTERM received, starting graceful shutdown");
    markDraining();
    // The stack unwinds first in, last out — the server stops last.
    const shutdownPromises = [...shutdownTasks]
      .reverse()
      .map((stopTask) => stopTask());
    setTimeout(() => {
      log.info("Drain window elapsed, stopping server");
      void Promise.allSettled(shutdownPromises).then(() => {
        process.exit(0);
      });
    }, 5_000);
  });

  log.info("Starting Cadet Gateway...");

  await initGatewayFileSystem();

  const stopServer = await startServer();
  // First thing started, so it is the last out of the stack.
  shutdownTasks.push(stopServer);

  const tasks: Task[] = [
    startLogRetentionSweep,
    startCredentialWatcher,
    startIpcServer,
    startConfigFileWatcher,
    startSleepWakeDetector,
    startInboundEventExpirationCleanup,
    startPluginIngressWebhookRouteWatcher,
    startTelegram,
    startWhatsapp,
    startEmail,
    startSlackGateway,
    startDiscordGateway,
    startTunnelClient,
  ];
  await Promise.all(
    tasks.map(async (task) => {
      shutdownTasks.push(await task());
    }),
  );
}

main();
