import type { WatcherProvider } from "./provider-types.js";
import { githubProvider } from "./providers/github.js";
import { gmailProvider } from "./providers/gmail.js";
import { googleCalendarProvider } from "./providers/google-calendar.js";
import { linearProvider } from "./providers/linear.js";
import { outlookProvider } from "./providers/outlook.js";
import { outlookCalendarProvider } from "./providers/outlook-calendar.js";

const providers = new Map<string, WatcherProvider>(
  [
    gmailProvider,
    googleCalendarProvider,
    githubProvider,
    linearProvider,
    outlookProvider,
    outlookCalendarProvider,
  ].map((provider) => [provider.id, provider]),
);

export function getWatcherProvider(id: string): WatcherProvider | undefined {
  return providers.get(id);
}

export function listWatcherProviders(): WatcherProvider[] {
  return Array.from(providers.values());
}
