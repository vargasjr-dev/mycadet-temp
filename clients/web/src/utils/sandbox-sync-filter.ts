export const RESERVED_SYNC_TAG_PREFIXES = [
  "assistant:",
  "conversation:",
  "conversations:",
  "apps:",
  "documents:",
  "plugins:",
  "feature-flags:",
] as const;

export function isReservedSyncTag(tag: string): boolean {
  return RESERVED_SYNC_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix));
}

export function forwardableSyncTags(
  subscribedTags: readonly string[],
  eventTags: readonly string[],
): string[] {
  if (subscribedTags.length === 0) {
    return [];
  }
  const wanted = new Set(subscribedTags);
  return eventTags.filter((tag) => wanted.has(tag) && !isReservedSyncTag(tag));
}
