import { afterEach, beforeEach } from "bun:test";

import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
  setHubPublishOverrideForTesting,
} from "../../runtime/assistant-event-hub.js";

/** The hub is process-wide. Only intercept calls while the owning test runs. */
function perTest<T>(setOverride: (override?: T) => void) {
  return (override: T) => {
    beforeEach(() => setOverride(override));
    afterEach(() => setOverride());
  };
}

export const captureBroadcasts = perTest(setBroadcastOverrideForTesting);
export const captureHubPublishes = perTest(setHubPublishOverrideForTesting);
export const useHubClients = perTest(setHubClientsForTesting);

export function captureSyncEvents(
  observe: (tags: string[], originClientId?: string) => void,
) {
  captureBroadcasts((event) => {
    if (event.type === "sync_changed") {
      observe(event.tags, event.originClientId);
    }
  });
}
