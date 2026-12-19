import {
  getLocalSetting,
  setLocalSetting,
  removeLocalSetting,
} from "@/utils/local-settings";

const STORAGE_KEY = "cadet:debug:impersonateAssistantVersion";

/**
 * Read the impersonated version synchronously. Safe to call at any
 * time, including from inside the assistant identity store's
 * `setIdentity` action (which is the primary consumer).
 *
 * Returns `null` when no override is set, the storage key is missing,
 * or localStorage access throws (private browsing / sandboxed iframes).
 */
export function getImpersonatedAssistantVersion(): string | null {
  const raw = getLocalSetting(STORAGE_KEY, "");
  return raw.length > 0 ? raw : null;
}

export function setImpersonatedAssistantVersion(
  value?: string | null,
): string | null {
  if (value === undefined) {
    const current = getImpersonatedAssistantVersion();
    console.info(
      `[cadetDebug] impersonateAssistantVersion (current) = ${
        current === null ? "null" : JSON.stringify(current)
      }`,
    );
    return current;
  }

  if (value === null || value === "") {
    removeLocalSetting(STORAGE_KEY);
    if (getImpersonatedAssistantVersion() !== null) {
      console.warn(
        "[cadetDebug] failed to clear impersonateAssistantVersion flag",
      );
      return getImpersonatedAssistantVersion();
    }
    console.info(
      "[cadetDebug] impersonateAssistantVersion = null (cleared) - reloading…",
    );
  } else {
    setLocalSetting(STORAGE_KEY, value);
    if (getImpersonatedAssistantVersion() !== value) {
      console.warn(
        "[cadetDebug] failed to persist impersonateAssistantVersion flag",
      );
      return getImpersonatedAssistantVersion();
    }
    console.info(
      `[cadetDebug] impersonateAssistantVersion = ${JSON.stringify(
        value,
      )} - reloading…`,
    );
  }
  window.location.reload();
  return value === "" ? null : value;
}
