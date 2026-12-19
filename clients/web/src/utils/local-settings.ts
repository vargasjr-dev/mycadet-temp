export function getLocalSetting(key: string, fallback: string): string {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * Write a setting. Returns whether the value reached storage, so callers that
 * render the value can keep it in memory when it did not. Callers that treat
 * persistence as fire-and-forget can ignore the result.
 */
export function setLocalSetting(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
  } catch {
    return false;
  }
  notifyChange(key, value);
  return true;
}

/**
 * Announce a value that did not reach storage.
 *
 * A rejected write fires no notification of its own, so a subscriber holding
 * the value in memory has no way to learn it changed. This is the signal for
 * that case; the notification carries the value the caller is standing behind.
 */
export function notifySettingChange(key: string, value: string): void {
  notifyChange(key, value);
}

export function removeLocalSetting(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    return;
  }
  notifyChange(key, null);
}

export function getLocalBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") {
      return true;
    }
    if (raw === "false") {
      return false;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function setLocalBool(key: string, value: boolean): void {
  setLocalSetting(key, value ? "true" : "false");
}

export function getLocalNumber(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      return fallback;
    }
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function setLocalNumber(key: string, value: number): void {
  setLocalSetting(key, String(value));
}

interface PrefChangedDetail {
  key: string;
  value: string | null;
}

export function watchSetting(key: string, callback: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === key) {
      callback();
    }
  };
  const onPrefChanged = (event: Event) => {
    const detail = (event as CustomEvent<PrefChangedDetail>).detail;
    if (detail?.key === key) {
      callback();
    }
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(PREF_CHANGED_EVENT, onPrefChanged);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(PREF_CHANGED_EVENT, onPrefChanged);
  };
}

// ---------------------------------------------------------------------------
// Same-tab notification
// ---------------------------------------------------------------------------

const PREF_CHANGED_EVENT = "cadet:pref-changed";

// `localStorage.setItem` fires the native `storage` event in *other* tabs
// only. Same-tab observers (e.g. the diagnostics gate that toggles client
// reporting when the user flips Share Diagnostics on `/onboarding/privacy`
// or `/settings/privacy`) need a synthetic signal. A single custom event
// covers every key; listeners filter on `detail.key`.
function notifyChange(key: string, value: string | null): void {
  try {
    window.dispatchEvent(
      new CustomEvent(PREF_CHANGED_EVENT, { detail: { key, value } }),
    );
  } catch {
    // CustomEvent construction shouldn't fail; swallow defensively so a
    // broken environment can't strand callers that expect this to be a
    // fire-and-forget side effect.
  }
}
