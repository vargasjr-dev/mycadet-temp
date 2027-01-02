/**
 * Discord channel invite adapter.
 *
 * Resolves the bot username for channel readiness. Discord uses the
 * six-digit invite code for redemption.
 */

import { getConfig } from "../../config/loader.js";
import type { ChannelInviteAdapter } from "../channel-invite-types.js";

export const discordInviteAdapter: ChannelInviteAdapter = {
  channel: "discord",

  resolveChannelHandle(): string | undefined {
    const { botUsername } = getConfig().discord;
    if (!botUsername) {
      return undefined;
    }
    return `@${botUsername}`;
  },
};
