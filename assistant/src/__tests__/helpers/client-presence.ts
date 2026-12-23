import { afterEach, beforeEach } from "bun:test";

import { setHubClientsForTesting } from "../../runtime/assistant-event-hub.js";

/** Exercise presence resolution with a single connected client per interface. */
export function useClientPresence() {
  const defaults = (): {
    focusedConversationId: string | null;
    actorPrincipalId: string;
    desktopAttended: boolean;
    failWeb: boolean;
    failDesktop: boolean;
    reads: string[];
  } => ({
    focusedConversationId: null,
    actorPrincipalId: "guardian-1",
    desktopAttended: false,
    failWeb: false,
    failDesktop: false,
    reads: [],
  });
  const state = defaults();
  beforeEach(() => {
    Object.assign(state, defaults());
    setHubClientsForTesting({
      listClientsByInterface(interfaceId) {
        state.reads.push(interfaceId);
        const now = new Date();
        const client = {
          interfaceId,
          actorPrincipalId: state.actorPrincipalId,
          lastActiveAt: now,
        };
        if (interfaceId === "web") {
          if (state.failWeb) {
            throw new Error("simulated web presence read failure");
          }
          return [
            {
              ...client,
              webPresence: {
                visible: true,
                focusedConversationId: state.focusedConversationId,
                reportedAt: now,
              },
            },
          ];
        }
        if (state.failDesktop) {
          throw new Error("simulated desktop presence read failure");
        }
        return state.desktopAttended
          ? [{ ...client, presence: { state: "active", reportedAt: now } }]
          : [];
      },
    });
  });
  afterEach(() => setHubClientsForTesting());
  return state;
}
