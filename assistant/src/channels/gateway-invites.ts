/**
 * Gateway-backed invite client.
 *
 * The Assistant relays list, revoke and redeem operations to Gateway.
 * Creation is exclusive to authenticated Gateway HTTP.
 *
 * Error posture (fail-closed — there is no local fallback): every wrapper
 * THROWS on transport failure or a malformed response. An `IpcCallError`
 * keeps the gateway's statusCode/errorCode so relay routes surface 4xx
 * engine reasons as 4xx. Voice-call invite detection/redemption does NOT
 * live here: the hot call-setup path uses `calls/gateway-invite-reader.ts`
 * (one-shot `ipcCall`, explicit short timeouts, fail-soft detection) instead
 * of the persistent client these control-plane relays share.
 */

import {
  INVITES_IPC_METHODS,
  type InvitesIpcMethod,
  type InviteWire,
  ListInvitesIpcResponseSchema,
  type RedeemInviteByTokenRequest,
  type RedeemInviteTokenIpcResponse,
  RedeemInviteTokenIpcResponseSchema,
  type RedeemInviteVoiceIpcResponse,
  RedeemInviteVoiceIpcResponseSchema,
  type RedeemVoiceInviteRequest,
  RevokeInviteIpcResponseSchema,
} from "@mycadet/gateway-client";
import type { ZodType } from "zod";

import { ipcCallPersistentValidated } from "../ipc/gateway-validated-call.js";

/**
 * Call a gateway invite route and validate the response against its contract
 * schema (typed to the invite method union).
 */
async function callGateway<T>(
  method: InvitesIpcMethod,
  params: Record<string, unknown>,
  responseSchema: ZodType<T>,
): Promise<T> {
  return ipcCallPersistentValidated(method, params, responseSchema);
}

export interface ListInvitesFilters {
  sourceChannel?: string;
  status?: string;
}

/** List sanitized gateway invite rows, optionally filtered. */
export async function listInvites(
  filters: ListInvitesFilters = {},
): Promise<InviteWire[]> {
  const response = await callGateway(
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

/** Revoke an invite (idempotent for already-terminal invites). */
export async function revokeInvite(id: string): Promise<InviteWire> {
  const response = await callGateway(
    INVITES_IPC_METHODS.revoke,
    { id },
    RevokeInviteIpcResponseSchema,
  );
  return response.invite;
}

/**
 * Redeem a link-token invite (`invites_redeem`, token branch — selected by
 * the absence of `code`). Engine failures throw a relayed 400 with the
 * engine reason.
 */
export async function redeemInviteByToken(
  params: RedeemInviteByTokenRequest,
): Promise<RedeemInviteTokenIpcResponse> {
  return callGateway(
    INVITES_IPC_METHODS.redeem,
    params,
    RedeemInviteTokenIpcResponseSchema,
  );
}

/**
 * Redeem a spoken voice code (`invites_redeem`, voice branch — selected by
 * the presence of `code`). `assistantId` is a daemon passthrough.
 */
export async function redeemInviteByVoiceCode(
  params: RedeemVoiceInviteRequest & { assistantId?: string },
): Promise<RedeemInviteVoiceIpcResponse> {
  return callGateway(
    INVITES_IPC_METHODS.redeem,
    params,
    RedeemInviteVoiceIpcResponseSchema,
  );
}
