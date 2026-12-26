import { afterEach, beforeEach } from "bun:test";

import type { HostTransferRequestEvent } from "../../api/events/host-transfer.js";
import { HostTransferProxy } from "../../daemon/host-transfer-proxy.js";
import {
  assistantEventHub,
  setBroadcastOverrideForTesting,
} from "../../runtime/assistant-event-hub.js";
import type { ToolExecutionResult } from "../../tools/types.js";
import { clearHubClients, registerHubClient } from "./hub-clients.js";

export function useHostTransfers() {
  const requests: HostTransferRequestEvent[] = [];
  let firstRequest: Promise<HostTransferRequestEvent>;
  beforeEach(() => {
    requests.length = 0;
    firstRequest = new Promise((resolve) => {
      setBroadcastOverrideForTesting((event) => {
        if (event.type === "host_transfer_request") {
          requests.push(event);
          resolve(event);
        }
      });
    });
  });
  afterEach(() => {
    HostTransferProxy.disposeInstance();
    clearHubClients(assistantEventHub);
    setBroadcastOverrideForTesting();
  });
  return {
    requests,
    connect() {
      registerHubClient({
        hub: assistantEventHub,
        clientId: "client-A",
        actorPrincipalId: "actor-1",
        capabilities: ["host_file"],
      });
    },
    async waitForRequest(result: Promise<ToolExecutionResult>) {
      return Promise.race([
        firstRequest,
        result.then((value) => {
          throw new Error(
            "Transfer finished before dispatch: " + value.content,
          );
        }),
      ]);
    },
  };
}
