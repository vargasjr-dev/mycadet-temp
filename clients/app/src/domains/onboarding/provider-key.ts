import type { OnboardingProviderId } from "@app/domains/onboarding/provider-catalog";

// Provider settings staged between the API-key screen and hatch. Keep them
// on failure so a retry can resend; clear them after a successful hatch.

const PENDING_KEY_STORAGE = "onboarding.providerKey";

export interface PendingProviderKey {
  provider: OnboardingProviderId;
  /** Empty for keyless providers (e.g. Ollama). */
  key: string;
  /** Selected model for the initial local assistant profile. */
  model?: string;
  /** Base URL for openai-compatible providers. */
  baseUrl?: string;
  /** Comma-separated model identifiers for openai-compatible providers. */
  customModels?: string;
}

export function parseCustomModels(input: string) {
  return [
    ...new Set(
      input
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  ];
}

export function hatchProviderConfig(pending: PendingProviderKey | null) {
  if (pending?.provider === "openai-compatible") {
    return {
      baseUrl: pending.baseUrl,
      models: parseCustomModels(pending.customModels ?? ""),
    };
  }
  if (pending?.provider === "ollama" && pending.model) {
    return { models: [pending.model] };
  }
  return undefined;
}

export function setPendingProviderKey(value: PendingProviderKey | null): void {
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

function isPendingProviderKey(value: unknown): value is PendingProviderKey {
  return (
    value !== null &&
    typeof value === "object" &&
    "provider" in value &&
    typeof value.provider === "string" &&
    "key" in value &&
    typeof value.key === "string" &&
    (!("model" in value) || typeof value.model === "string") &&
    (!("baseUrl" in value) || typeof value.baseUrl === "string") &&
    (!("customModels" in value) || typeof value.customModels === "string")
  );
}

export function peekPendingProviderKey(): PendingProviderKey | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY_STORAGE);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    return isPendingProviderKey(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function consumePendingProviderKey(): PendingProviderKey | null {
  const value = peekPendingProviderKey();
  try {
    sessionStorage.removeItem(PENDING_KEY_STORAGE);
  } catch {
    // ignore
  }
  return value;
}
