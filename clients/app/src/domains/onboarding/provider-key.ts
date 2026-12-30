import {
  HatchProviderSchema,
  type HatchProvider,
} from "@mycadet/operator/hatch-contract";
// Provider settings staged between the API-key screen and hatch. Keep them
// on failure so a retry can resend; clear them after a successful hatch.

const PENDING_KEY_STORAGE = "onboarding.providerKey";

export function setPendingProviderKey(value: HatchProvider | null): void {
  try {
    if (value === null) {
      sessionStorage.removeItem(PENDING_KEY_STORAGE);
      return;
    }
    sessionStorage.setItem(PENDING_KEY_STORAGE, JSON.stringify(value));
  } catch {
    // Storage unavailable (private mode / quota) — degrade silently.
  }
}

export function peekPendingProviderKey(): HatchProvider | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY_STORAGE);
    if (!raw) {
      return null;
    }
    return HatchProviderSchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}
