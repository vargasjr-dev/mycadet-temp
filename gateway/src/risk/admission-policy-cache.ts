import type { AdmissionPolicy } from "@mycadet/gateway-client";
import {
  ADMISSION_POLICY_DEFAULT,
  AdmissionPolicyStore,
} from "../db/admission-policy-store.js";
import { isChannelId, type ChannelId } from "../channels/types.js";
import { isAdmissionPolicyExemptChannel } from "@mycadet/gateway-client";

// ---------------------------------------------------------------------------
// Cache class
// ---------------------------------------------------------------------------

/**
 * In-memory cache of per-channel admission policies. Loaded on first use
 * (`getAdmissionPolicyCache`), hit by `handle-inbound` on every inbound,
 * refreshed on mutation via {@link invalidateAdmissionPolicyCache}.
 *
 * Per-channel defaults are owned by the startup seed
 * (`seedAdmissionPolicyDefaults`), so the cache holds only what's in the DB
 * and does not re-derive defaults.
 */
class AdmissionPolicyCache {
  private store: AdmissionPolicyStore;
  private policies: Map<ChannelId, AdmissionPolicy> = new Map();

  constructor(store: AdmissionPolicyStore) {
    this.store = store;
    this.refresh();
  }

  refresh(): void {
    this.policies.clear();
    for (const row of this.store.list()) {
      this.policies.set(row.channelType, row.policy);
    }
  }

  /**
   * Resolve the policy for a channel. Rows are seeded for every enforced
   * channel, so this normally hits the map; the `ADMISSION_POLICY_DEFAULT`
   * fallback is a safety net for a channel that has no row yet (e.g. one
   * added between releases, before the next seed runs).
   */
  get(channelType: ChannelId): AdmissionPolicy {
    return this.policies.get(channelType) ?? ADMISSION_POLICY_DEFAULT;
  }
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let cache: AdmissionPolicyCache | null = null;

export function getAdmissionPolicyCache(): AdmissionPolicyCache {
  if (!cache) cache = new AdmissionPolicyCache(new AdmissionPolicyStore());
  return cache;
}

export function invalidateAdmissionPolicyCache(): void {
  cache?.refresh();
}

export function resetAdmissionPolicyCache(): void {
  cache = null;
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

/**
 * Resolve a channel's admission policy, folding the §8.1 exempt-channel skip
 * and the channel-id guard. Returns `null` when the channel is exempt or the
 * string is not a known channel — the single source of truth for every
 * admission-policy call site.
 */
export function resolveAdmissionPolicy(
  channelType: string,
): AdmissionPolicy | null {
  if (isAdmissionPolicyExemptChannel(channelType)) return null;
  if (!isChannelId(channelType)) return null;
  return getAdmissionPolicyCache().get(channelType);
}
