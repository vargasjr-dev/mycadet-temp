import { afterEach, beforeEach, spyOn } from "bun:test";

import { HostFileProxy } from "../../daemon/host-file-proxy.js";
import {
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../../runtime/assistant-event-hub.js";

/** Start disconnected so local file tests can't dispatch to a host. */
export function useHostFileClient() {
  let restoreRequest: (() => void) | undefined;
  beforeEach(() => {
    setBroadcastOverrideForTesting(() => {});
    setHubClientsForTesting({
      listClientsByCapability: () => [],
      getMostRecentClientByCapability: () => null,
    });
  });
  afterEach(() => {
    restoreRequest?.();
    restoreRequest = undefined;
    setHubClientsForTesting();
    setBroadcastOverrideForTesting();
  });
  return function connectHostFileClient() {
    setHubClientsForTesting({
      listClientsByCapability: () => [],
      getMostRecentClientByCapability: (cap) =>
        cap === "host_file" ? { id: "client" } : null,
    });
    const request = spyOn(HostFileProxy.instance, "request");
    restoreRequest = () => request.mockRestore();
    return request;
  };
}
