/**
 * Client-side sort helper for workspace tree entries.
 *
 * The tree endpoint always returns `directories first, then alphabetical`,
 * which is the right ordering for "sort by name" mode. The "sort by size"
 * mode interleaves files and folders by recursive byte size; this helper
 * implements that re-ordering without requiring a second round-trip.
 */

export type WorkspaceSortMode = "name" | "size";

export interface SortableWorkspaceEntry {
  name?: string;
  type?: string;
  size?: number | null;
}

export function sortEntries<T extends SortableWorkspaceEntry>(
  entries: T[],
  mode: WorkspaceSortMode,
): T[] {
  if (mode === "name") {
    return entries;
  }
  const copy = entries.slice();
  copy.sort((a, b) => {
    const aSize = a.size ?? null;
    const bSize = b.size ?? null;
    if (aSize === null && bSize === null) {
      return (a.name ?? "").localeCompare(b.name ?? "");
    }
    if (aSize === null) {
      return 1;
    }
    if (bSize === null) {
      return -1;
    }
    if (aSize !== bSize) {
      return bSize - aSize;
    }
    return (a.name ?? "").localeCompare(b.name ?? "");
  });
  return copy;
}
