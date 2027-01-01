import type {
  Watcher,
  WatcherEvent,
} from "@/domains/schedules/hooks/use-watchers";

export function makeWatcher(overrides: Partial<Watcher> = {}): Watcher {
  return {
    id: "watcher-1",
    name: "Inbox triage",
    providerId: "gmail",
    enabled: true,
    pollIntervalMs: 300_000,
    actionPrompt: "Tell me when a customer writes about an outage.",
    lastError: null,
    lastPollAt: Date.UTC(2026, 0, 1, 9, 0),
    nextPollAt: Date.UTC(2026, 0, 1, 9, 5),
    ...overrides,
  };
}

export function makeWatcherEvent(
  overrides: Partial<WatcherEvent> = {},
): WatcherEvent {
  return {
    id: "event-1",
    eventType: "new_email",
    summary: "Email from Dana: checkout is down",
    disposition: "silent",
    llmAction: "Processed by LLM",
    attempts: 0,
    retryAt: null,
    createdAt: Date.UTC(2026, 0, 1, 9, 0),
    ...overrides,
  };
}
