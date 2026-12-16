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
    watermark: "wm",
    conversationId: null,
    status: "idle",
    consecutiveErrors: 0,
    lastError: null,
    lastPollAt: Date.UTC(2026, 0, 1, 9, 0),
    nextPollAt: Date.UTC(2026, 0, 1, 9, 5),
    configJson: null,
    credentialService: "gmail",
    createdAt: Date.UTC(2026, 0, 1),
    updatedAt: Date.UTC(2026, 0, 1),
    ...overrides,
  };
}

export function makeWatcherEvent(
  overrides: Partial<WatcherEvent> = {},
): WatcherEvent {
  return {
    id: "event-1",
    watcherId: "watcher-1",
    externalId: "ext-1",
    eventType: "new_email",
    summary: "Email from Dana: checkout is down",
    payloadJson: "{}",
    disposition: "silent",
    llmAction: "Processed by LLM",
    processedAt: Date.UTC(2026, 0, 1, 9, 1),
    attempts: 0,
    retryAt: null,
    createdAt: Date.UTC(2026, 0, 1, 9, 0),
    ...overrides,
  };
}
