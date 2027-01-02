import {
  INVITES_IPC_METHODS,
  type InviteWire,
  ListInvitesIpcResponseSchema,
} from "@mycadet/gateway-client";

import { ipcCallPersistentValidated } from "../ipc/gateway-validated-call.js";

export interface ListInvitesFilters {
  sourceChannel?: string;
  status?: string;
}

/** List sanitized gateway invite rows, optionally filtered. */
export async function listInvites(
  filters: ListInvitesFilters = {},
): Promise<InviteWire[]> {
  const response = await ipcCallPersistentValidated(
    INVITES_IPC_METHODS.list,
    {
      ...(filters.sourceChannel
        ? { sourceChannel: filters.sourceChannel }
        : {}),
      ...(filters.status ? { status: filters.status } : {}),
    },
    ListInvitesIpcResponseSchema,
  );
  return response.invites;
}
