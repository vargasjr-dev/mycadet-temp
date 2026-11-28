/**
 * Per-key difference between two snapshots of the same counter object. Used to
 * turn cumulative since-boot kernel counters (memory.stat, memory.events,
 * cpu.stat) into per-window deltas. A key is null in the result when either
 * side lacks it; the whole result is null when either snapshot is missing.
 */
export function diffCounters<K extends string>(
  prev: Record<K, number> | null,
  current: Record<K, number> | null,
): Record<K, number> | null;
export function diffCounters<K extends string>(
  prev: Record<K, number | null> | null,
  current: Record<K, number | null> | null,
): Record<K, number | null> | null;
export function diffCounters<K extends string>(
  prev: Record<K, number | null> | null,
  current: Record<K, number | null> | null,
): Record<K, number | null> | null {
  if (prev == null || current == null) {
    return null;
  }
  const out = { ...current };
  for (const key in out) {
    if (!Object.hasOwn(out, key)) {
      continue;
    }
    const before = prev[key];
    const after = current[key];
    out[key] = before != null && after != null ? after - before : null;
  }
  return out;
}
