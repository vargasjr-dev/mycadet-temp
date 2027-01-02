/**
 * Assistant IPC supports listing invites and the live-call voice flow.
 *   get_active_voice_invite
 *     params : { callerExternalUserId: string }
 *     returns: { invite: ActiveVoiceInvite | null }           (display metadata
 *              only — inviteId/inviteeName/guardianName/codeDigits; never the
 *              code or its hash)
 *
 *   redeem_voice_invite
 *     params : { callerExternalUserId: string; code: string }
 *     returns: { ok: true; outcome: InviteRedemptionOutcome } on
 *              redeemed/already_member, or
 *              { ok: false; reason: "invalid_or_expired" }    (single generic
 *              failure — never leaks which check refused)
 *
 * (Note: invites_trigger_call is NOT relayed here — it stays daemon-local on the
 * assistant. The gateway HTTP call path validates its row then delegates the
 * provider call to the assistant via triggerInviteCallNative; relaying it back
 * over IPC would loop gateway→assistant→gateway.)
 *
 */

import {
  GetActiveVoiceInviteRequestSchema,
  INVITES_IPC_METHODS,
  RedeemVoiceInviteRequestSchema,
} from "@mycadet/gateway-client";
import { z } from "zod";

import { ContactStore } from "../db/contact-store.js";
import { listInvitesNative } from "../http/routes/contacts-control-plane-proxy.js";
import { listInviteQueryShape } from "../http/routes/invite-validation.js";
import {
  getActiveVoiceInviteForCaller,
  redeemVoiceInvite,
} from "../verification/invite-redemption.js";
import type { IpcRoute } from "./server.js";

let store: ContactStore | null = null;

function getStore(): ContactStore {
  if (!store) {
    store = new ContactStore();
  }
  return store;
}

// The no-filter list is the common case; the daemon relay calls
// `ipcCallPersistent("invites_list")` with no params (req.params === undefined).
// The server validates req.params against this schema BEFORE the handler runs,
// so the schema must accept omitted/undefined params and default them to {}.
// Field validations stay intact for when params ARE provided. The omitted-params
// tolerance is the IPC-layer concern; the field shape is shared with the HTTP
// list-query validator.
const ListInvitesParamsSchema = z.preprocess(
  (v) => v ?? {},
  z.object(listInviteQueryShape),
);

export const inviteRoutes: IpcRoute[] = [
  {
    // Single gateway-DB read, sanitized (no code/token hashes). Shares the
    // HTTP list native implementation.
    method: INVITES_IPC_METHODS.list,
    schema: ListInvitesParamsSchema,
    handler: async (params?: Record<string, unknown>) => {
      const query = ListInvitesParamsSchema.parse(params ?? {});
      return await listInvitesNative(query);
    },
  },
  {
    // Voice-invite detection for an inbound caller: the active phone invite
    // bound to the caller's number, projected to display metadata only.
    method: INVITES_IPC_METHODS.getActiveVoiceInvite,
    schema: GetActiveVoiceInviteRequestSchema,
    handler: (params?: Record<string, unknown>) => {
      const { callerExternalUserId } =
        GetActiveVoiceInviteRequestSchema.parse(params);
      return {
        invite: getActiveVoiceInviteForCaller(callerExternalUserId, getStore()),
      };
    },
  },
  {
    method: INVITES_IPC_METHODS.redeemVoiceInvite,
    schema: RedeemVoiceInviteRequestSchema,
    handler: async (params?: Record<string, unknown>) => {
      const parsed = RedeemVoiceInviteRequestSchema.parse(params);
      const result = await redeemVoiceInvite({ ...parsed, store: getStore() });
      if (result.status === "failed") {
        return { ok: false, reason: result.reason };
      }
      return { ok: true, outcome: result.outcome };
    },
  },
];
