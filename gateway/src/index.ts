import { startConfigFileWatcher } from "./config-file-watcher.js";
import { validateAndLogConfig } from "./config.js";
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

type StopTask = () => Promise<void> | void;

async function main() {
  // Still validated (and logged) even though nothing consumes the object —
  // the process must refuse to boot on a bad environment.
  validateAndLogConfig();

  log.info("Starting Cadet Gateway...");

  await initGatewayFileSystem();

  const stopServer = await startServer();

  const tasks: (() => StopTask | Promise<StopTask>)[] = [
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
  const shutdownTasks: StopTask[] = await Promise.all(
    tasks.map((task) => task()),
  );

  process.on("SIGTERM", () => {
    log.info("SIGTERM received, starting graceful shutdown");
    markDraining();
    const shutdownPromises = shutdownTasks.map((stopTask) => stopTask());
    setTimeout(() => {
      log.info("Drain window elapsed, stopping server");
      void Promise.allSettled(shutdownPromises).then(() => {
        stopServer();
        process.exit(0);
      });
    }, 5_000);
  });
}

main();
