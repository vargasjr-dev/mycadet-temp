/**
 * Channel-scoped permission profiles.
 *
 * Maps Slack channel IDs to permission/trust overrides. When processing
 * an inbound message from a channel, the permission profile is looked up
 * to determine which tools are available, what trust level applies, etc.
 *
 * Permission profiles are stored in the Slack skill config section:
 *   skills.entries.slack.config.channelPermissions
 *
 * Each entry maps a channel ID to a ChannelPermissionProfile.
 */

import { z } from "zod";

import { getConfig } from "../config/loader.js";
import { getObjectProperty } from "../util/object.js";

// ── Types ───────────────────────────────────────────────────────────

const channelPermissionProfileSchema = z.object({
  label: z.string().optional(),
  allowedToolCategories: z.array(z.string()).optional(),
  blockedTools: z.array(z.string()).optional(),
  trustLevel: z.enum(["restricted", "standard"]).optional(),
});
export type ChannelPermissionProfile = z.infer<
  typeof channelPermissionProfileSchema
>;
export type ChannelPermissionMap = Record<string, ChannelPermissionProfile>;

function getChannelPermissionProfile(
  channelId: string,
): ChannelPermissionProfile | null {
  const perms = getConfig().skills?.entries?.slack?.config?.channelPermissions;
  const profile = getObjectProperty(perms, channelId);
  return profile == null ? null : channelPermissionProfileSchema.parse(profile);
}

// ── Permission resolution ───────────────────────────────────────────

/**
 * Check whether a specific tool is allowed in a channel.
 * If no permission profile exists for the channel, all tools are allowed.
 */
export function isToolAllowedInChannel(
  channelId: string,
  toolName: string,
  toolCategory?: string,
): boolean {
  const profile = getChannelPermissionProfile(channelId);
  if (!profile) {
    return true;
  }

  // Check explicit block list first
  if (profile.blockedTools?.includes(toolName)) {
    return false;
  }

  // Check allowed categories (if specified)
  if (
    profile.allowedToolCategories &&
    profile.allowedToolCategories.length > 0
  ) {
    if (!toolCategory) {
      return false;
    }
    return profile.allowedToolCategories.includes(toolCategory);
  }

  return true;
}
