/**
 * Names of the code-defined default inference profiles.
 *
 * Keep this module import-free so the catalog and picker can share names
 * without import cycles.
 */

/**
 * Stable keys of the always-available default profiles, in picker order.
 *
 * A key is an on-disk contract: `llm.callSites.*.profile`, `activeProfile`,
 * mix arms and schedule pins all reference it, so a key is fixed regardless of
 * the label its profile carries. `cost-optimized` is labelled "Budget" and
 * `latency-optimized` is labelled "Fast" (see `default-profile-catalog.ts`).
 *
 * `latency-optimized` also backs the live-voice front model, which is why it
 * exists as a profile rather than a raw model pin on the call site: a pin
 * resolves to a provider BYOK installs may hold no credential for.
 */
export const DEFAULT_PROFILE_KEYS = [
  "balanced",
  "quality-optimized",
  "cost-optimized",
  "latency-optimized",
] as const;
export type DefaultProfileKey = (typeof DEFAULT_PROFILE_KEYS)[number];

/**
 * Stable keys of the cloud backup profiles, one per default profile.
 * Deliberately NOT part of `DEFAULT_PROFILE_KEYS`: that array drives picker
 * order and the intent x provider matrix, while backups are companions of
 * the cloud (`cadet`) column only. Each backup pins a model at a
 * different upstream provider than its primary, so an outage at the
 * primary's provider can be served by re-sending on the backup (see the
 * `fallbackProfile` field on `ProfileEntry`).
 */
export const BACKUP_PROFILE_KEYS = [
  "balanced-backup",
  "quality-optimized-backup",
  "cost-optimized-backup",
  "latency-optimized-backup",
] as const;
export type BackupProfileKey = (typeof BACKUP_PROFILE_KEYS)[number];

/**
 * The backup profile each default profile falls back to. Applied to the
 * managed (`cadet`) column implementations only: BYOK installs may hold no
 * credential for the backup's provider, so their columns carry no
 * `fallbackProfile` pointers.
 */
export const FALLBACK_PROFILE_BY_KEY: Record<
  DefaultProfileKey,
  BackupProfileKey
> = {
  balanced: "balanced-backup",
  "quality-optimized": "quality-optimized-backup",
  "cost-optimized": "cost-optimized-backup",
  "latency-optimized": "latency-optimized-backup",
};

export function isDefaultProfileKey(value: string): value is DefaultProfileKey {
  return DEFAULT_PROFILE_KEYS.some((candidate: string) => candidate === value);
}

/**
 * Cloud profile for the TypeSafe decision model (Jev). Deliberately NOT
 * part of `DEFAULT_PROFILE_KEYS`: it has no BYOK column, because the
 * platform serves Jev only through the cloud route, and its model returns
 * structured answers rather than chat text, so it can never be the active
 * or conversation profile. It exists as a pin target for the call sites
 * that consume a yes/no verdict (the voice judges, the memory selector).
 */
export const JEV_MANAGED_PROFILE_KEY = "jev-managed";

/**
 * The call sites that consume a structured verdict and so may be pinned to
 * the Jev profile. Every other site expects chat text or a tool call, which
 * the decision model never produces.
 */
export const JEV_MANAGED_PROFILE_CALL_SITES = [
  "voiceEscalationJudge",
  "voiceContinuationJudge",
  "memoryV3SelectL2",
] as const;

/**
 * Keys whose profile exists on the cloud (`cadet`) column only: the
 * backups and the Jev profile. Under a BYOK or ChatGPT
 * default provider these names have no body to resolve to.
 */
export const MANAGED_ONLY_PROFILE_KEYS = [
  ...BACKUP_PROFILE_KEYS,
  JEV_MANAGED_PROFILE_KEY,
] as const;

export function isCloudOnlyProfileKey(value: string): boolean {
  return MANAGED_ONLY_PROFILE_KEYS.some(
    (candidate: string) => candidate === value,
  );
}
