import type { ContactChannelPayload } from "@/domains/contacts/types";

/**
 * Channel ids whose contact rows get the dual Link account + Invite
 * treatment. Slack-only for v1 (LUM-2701); other adapters need more
 * investigation before getting it.
 */
export const LINKABLE_CHANNEL_IDS: ReadonlySet<string> = new Set(["slack"]);

/**
 * Normalized account row every per-adapter roster endpoint returns.
 * `GET /v1/slack/users` is the first implementation of this contract.
 */
export interface RosterAccount {
  id: string;
  username: string;
  displayName: string;
  imageUrl: string | null;
}

/**
 * A contact channel counts as verified when explicitly marked so, or when
 * active with a recorded verification timestamp.
 */
export function isVerifiedContactChannel(
  channel: Pick<ContactChannelPayload, "status" | "verifiedAt">,
): boolean {
  return (
    channel.status === "verified" ||
    (channel.status === "active" && channel.verifiedAt != null)
  );
}
