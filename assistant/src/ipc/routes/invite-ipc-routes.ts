import { z } from "zod";

import { composeInvitePresentation } from "../../runtime/invite-service.js";
import type { RouteHandlerArgs } from "../../runtime/routes/types.js";

const ComposeInvitePresentationParamsSchema = z.object({
  contactId: z.string().min(1).optional(),
  invite: z.record(z.string(), z.unknown()),
  rawToken: z.string().min(1).optional(),
});

/**
 * Compose the daemon-owned presentation fields (share link, guardian
 * instruction, channel handle) for a gateway-minted invite payload.
 *
 * Called best-effort by the gateway HTTP create handler so direct gateway
 * callers receive the same presentation the daemon create relay layers on
 * in-process. The invite row and its secrets stay gateway-owned; this only
 * derives display fields from the one-time create payload.
 */
async function handleComposeInvitePresentation({
  body = {},
}: RouteHandlerArgs) {
  const params = ComposeInvitePresentationParamsSchema.parse(body);
  const invite = await composeInvitePresentation(params);
  return { invite };
}

/** Gateway-only callback for presentation of a newly minted invite. */
export const INVITE_IPC_METHODS: Record<
  string,
  (args: RouteHandlerArgs) => unknown
> = {
  invites_compose_presentation: handleComposeInvitePresentation,
};
