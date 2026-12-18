/**
 * Presentation ordering for inference profiles. `llm.profileOrder` lists the
 * keys a workspace wants surfaced first; the resolver ignores it, so it exists
 * purely to keep profile pickers consistent across surfaces.
 */

import {
  DEFAULT_PROFILE_KEYS,
  MANAGED_ONLY_PROFILE_KEYS,
} from "./default-profile-names.js";

const catalogOrder = [...DEFAULT_PROFILE_KEYS, ...MANAGED_ONLY_PROFILE_KEYS];

/** Insert newly shipped profiles next to their siblings without moving user-ordered keys. */
export function resolveProfileOrder(order: readonly string[] = []): string[] {
  const result = [...order];
  let previous = -1;
  for (const name of catalogOrder) {
    const index = result.indexOf(name);
    if (index >= 0) {
      previous = index;
    } else {
      previous = previous < 0 ? result.length : previous + 1;
      result.splice(previous, 0, name);
    }
  }
  return result;
}

/**
 * Order profile keys for presentation: keys named in `profileOrder` first
 * (deduped, and only those that resolve to a real profile), then the remaining
 * keys alphabetically.
 */
export function orderProfileKeys(
  profiles: Record<string, unknown>,
  profileOrder: readonly string[] | undefined,
): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const name of resolveProfileOrder(profileOrder)) {
    // Own properties only: a persisted name such as `constructor` would
    // otherwise resolve through `Object.prototype` and surface a phantom.
    if (
      Object.prototype.hasOwnProperty.call(profiles, name) &&
      profiles[name] != null &&
      !seen.has(name)
    ) {
      ordered.push(name);
      seen.add(name);
    }
  }
  const tail = Object.keys(profiles)
    .filter((n) => !seen.has(n))
    .sort();
  return [...ordered, ...tail];
}
