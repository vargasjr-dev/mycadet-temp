import type { StopTask } from "@mycadet/shared/lifecycle";

import { ensureCloudIdentityIds } from "../config/cloud-identity.js";
import { gmailMessagingProvider } from "../messaging/providers/gmail/adapter.js";
import { outlookMessagingProvider } from "../messaging/providers/outlook/adapter.js";
import { slackProvider as slackMessagingProvider } from "../messaging/providers/slack/adapter.js";
import { telegramBotMessagingProvider } from "../messaging/providers/telegram-bot/adapter.js";
import { whatsappMessagingProvider } from "../messaging/providers/whatsapp/adapter.js";
import { registerMessagingProvider } from "../messaging/registry.js";
import { initializeProviders } from "../providers/registry.js";
import { validateSubagentRoleAllowlists } from "../subagent/validate-allowlists.js";
import { initializeTools } from "../tools/registry.js";
import { getLogger } from "../util/logger.js";
import { initWatcherEngine } from "../watcher/engine.js";
import { registerWatcherProvider } from "../watcher/provider-registry.js";
import { githubProvider } from "../watcher/providers/github.js";
import { gmailProvider } from "../watcher/providers/gmail.js";
import { googleCalendarProvider } from "../watcher/providers/google-calendar.js";
import { linearProvider } from "../watcher/providers/linear.js";
import { outlookProvider } from "../watcher/providers/outlook.js";
import { outlookCalendarProvider } from "../watcher/providers/outlook-calendar.js";
const log = getLogger("lifecycle");

export async function initializeProvidersAndTools(): Promise<void> {
  try {
    await ensureCloudIdentityIds();
    await initializeProviders();
    await initializeTools();
    try {
      validateSubagentRoleAllowlists();
    } catch (err) {
      log.warn(
        { err },
        "Subagent role allowlist validation failed — continuing startup",
      );
    }
  } catch (err) {
    log.warn(
      { err },
      "Provider/tool initialization failed — continuing with degraded functionality",
    );
    return;
  }
  log.info("Daemon startup: providers and tools initialized");
}

export function startWatcherProviders(): StopTask {
  // TODO: do we need these register calls? or can the registry just start with these 6 in it?
  registerWatcherProvider(gmailProvider);
  registerWatcherProvider(googleCalendarProvider);
  registerWatcherProvider(githubProvider);
  registerWatcherProvider(linearProvider);
  registerWatcherProvider(outlookProvider);
  registerWatcherProvider(outlookCalendarProvider);

  initWatcherEngine();
  return () => {};
}

export function startMessagingProviders(): StopTask {
  // TODO: Same question here?
  registerMessagingProvider(slackMessagingProvider);
  registerMessagingProvider(gmailMessagingProvider);
  registerMessagingProvider(outlookMessagingProvider);
  registerMessagingProvider(telegramBotMessagingProvider);
  registerMessagingProvider(whatsappMessagingProvider);
  return () => {};
}
