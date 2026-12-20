import { afterEach, beforeEach } from "bun:test";

import {
  type BroadcastOverride,
  setBroadcastOverrideForTesting,
} from "../../runtime/assistant-event-hub.js";

/** Observe the events that would reach clients without opening SSE connections. */
export function captureBroadcasts(observe: BroadcastOverride) {
  beforeEach(() => {
    setBroadcastOverrideForTesting(observe);
  });
  afterEach(() => {
    setBroadcastOverrideForTesting();
  });
}

export function captureSyncEvents(
  observe: (tags: string[], originClientId?: string) => void,
) {
  captureBroadcasts((event) => {
    if (event.type === "sync_changed") {
      observe(event.tags, event.originClientId);
    }
  });
}
