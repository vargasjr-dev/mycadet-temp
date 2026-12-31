/**
 * The version of each file the assistant last saw, per conversation.
 *
 * A file the assistant read, wrote or edited is recorded with its modification
 * time and size as they stood right after. A later write or edit in the same
 * conversation compares the file on disk against that record: when they
 * differ, someone (the guardian, another process, a shell command) changed the
 * file since, and writing from the stale view would drop their change. The
 * tools then ask the model to read the file again instead.
 *
 * A file the conversation has not seen has no record and is not blocked, so
 * the guard never adds a step to a normal write. Records live in memory: a
 * restart forgets them, which only means the next write is not checked.
 */

import type { Stats } from "node:fs";

export interface FileVersion {
  mtimeMs: number;
  size: number;
}

/** Conversations remembered at once; the least recently used is dropped. */
const MAX_CONVERSATIONS = 200;
/** Files remembered per conversation; the least recently used is dropped. */
const MAX_FILES_PER_CONVERSATION = 1000;

const seen = new Map<string, Map<string, FileVersion>>();

export function fileVersionOf(stats: Stats): FileVersion {
  return { mtimeMs: stats.mtimeMs, size: stats.size };
}

/** Moves `key` to the most recently used end of `map`. */
function touch<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
}

function evictOldest<V>(map: Map<string, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    map.delete(oldest);
  }
}

export function rememberFileVersion(
  conversationId: string,
  filePath: string,
  version: FileVersion,
): void {
  const files = seen.get(conversationId) ?? new Map<string, FileVersion>();
  touch(files, filePath, version);
  evictOldest(files, MAX_FILES_PER_CONVERSATION);
  touch(seen, conversationId, files);
  evictOldest(seen, MAX_CONVERSATIONS);
}

/** The version this conversation last saw, or undefined when it saw none. */
export function lastSeenFileVersion(
  conversationId: string,
  filePath: string,
): FileVersion | undefined {
  return seen.get(conversationId)?.get(filePath);
}

export function isSameFileVersion(a: FileVersion, b: FileVersion): boolean {
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}
