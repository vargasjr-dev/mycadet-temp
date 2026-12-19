export function migrateValue(
  key: string,
  oldValue: string,
  newValue: string,
): void {
  try {
    if (localStorage.getItem(key) === oldValue) {
      localStorage.setItem(key, newValue);
    }
  } catch {
  }
}

/**
 * Remove a legacy key that has no successor. Idempotent.
 */
export function removeKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
  }
}

/**
 * Migrate a single static key. Idempotent: writes the new key only
 * when it doesn't already exist, removes the old key only after the
 * new key is confirmed persisted (guards against QuotaExceededError
 * silently losing the value).
 */
export function migrateKey(oldKey: string, newKey: string): void {
  try {
    const value = localStorage.getItem(oldKey);
    if (value === null) {
      return;
    }
    if (localStorage.getItem(newKey) === null) {
      localStorage.setItem(newKey, value);
    }
    if (localStorage.getItem(newKey) !== null) {
      localStorage.removeItem(oldKey);
    }
  } catch {
  }
}

/**
 * Migrate all keys matching `oldPrefix` to `newPrefix`, preserving
 * the suffix. Uses a snapshot of keys to avoid mutating during
 * iteration.
 */
export function migratePrefix(oldPrefix: string, newPrefix: string): void {
  try {
    const pairs: [string, string][] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(oldPrefix)) {
        const suffix = key.slice(oldPrefix.length);
        pairs.push([key, newPrefix + suffix]);
      }
    }
    for (const [oldKey, newKey] of pairs) {
      migrateKey(oldKey, newKey);
    }
  } catch {
    // Storage unavailable.
  }
}

/**
 * Remove every key matching `prefix`. Snapshots keys first to avoid mutating
 * during iteration. Caller is responsible for the try/catch.
 */
function removeAllWithPrefix(prefix: string): void {
  const keys: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key && key.startsWith(prefix)) {
      keys.push(key);
    }
  }
  for (const key of keys) {
    localStorage.removeItem(key);
  }
}

export function collapseSelectedAssistantKeys(): void {
  const target = "cadet:selectedAssistantId";
  const tabLocalKey = "cadet:local:selectedAssistantId";
  const perOrgPrefix = "cadet:currentAssistantId:";
  try {
    if (localStorage.getItem(target) === null) {
      let candidate = localStorage.getItem(tabLocalKey);
      if (candidate === null) {
        candidate = activeOrgSelection(perOrgPrefix);
      }
      if (candidate === null) {
        let smallestKey: string | null = null;
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith(perOrgPrefix)) {
            if (smallestKey === null || key < smallestKey) {
              smallestKey = key;
            }
          }
        }
        if (smallestKey !== null) {
          candidate = localStorage.getItem(smallestKey);
        }
      }
      if (candidate) {
        localStorage.setItem(target, candidate);
      }
    }
    localStorage.removeItem(tabLocalKey);
    removeAllWithPrefix(perOrgPrefix);
  } catch {
  }
}

/** The per-org selection for the persisted active org, or null. */
function activeOrgSelection(perOrgPrefix: string): string | null {
  let activeOrg: string | null = null;
  try {
    activeOrg = sessionStorage.getItem("cadet_active_organization_id");
  } catch {
    return null;
  }
  if (!activeOrg) {
    return null;
  }
  return localStorage.getItem(`${perOrgPrefix}${activeOrg}`);
}

/**
 * Run all pending storage key migrations. Called from
 * `run-storage-migrations.ts` (side-effect import at the top of
 * `main.tsx`).
 *
 * Each migration is a one-time rename: read old → write new → remove old.
 * The order within each group doesn't matter since there are no
 * inter-key dependencies.
 */
export function runStorageMigrations(): void {
  // -- Static key renames ------------------------------------------------

  // Unprefixed → cadet: (these escaped cleanup entirely before)
  migrateKey("assistantSidebarCollapsed", "cadet:sidebar:collapsed");
  migrateKey("assistantSidebarWidth", "cadet:sidebar:width");

  // voice: → cadet:voice:
  migrateKey("voice:permissionPrimerSeen", "cadet:voice:permissionPrimerSeen");
  // `voice:conversationTimeoutSeconds` is intentionally not migrated: the
  // setting was a leftover of the Swift macOS app, and nothing on web has read
  // it since that client was removed.
  migrateKey("voice:ttsProvider", "cadet:voice:ttsProvider");
  migrateKey("voice:sttProvider", "cadet:voice:sttProvider");
  migrateKey("voice:activationKey", "cadet:voice:activationKey");

  // integrations. → cadet:integrations:
  migrateKey(
    "integrations.bannerDismissed",
    "cadet:integrations:bannerDismissed",
  );

  // onboarding. → cadet:onboarding:
  migrateKey("onboarding.tosAccepted", "cadet:onboarding:tosAccepted");
  migrateKey("onboarding.aiDataConsent", "cadet:onboarding:aiDataConsent");
  removeKey("onboarding.completed");
  removeKey("cadet:onboarding:completed");
  migrateKey("onboarding.selectedVersion", "cadet:onboarding:selectedVersion");

  // cadet:skillsTabTipDismissed → cadet:skills:tipDismissed (consistent naming)
  migrateKey("cadet:skillsTabTipDismissed", "cadet:skills:tipDismissed");

  // cadet_ → cadet:ai: (AI settings page)
  migrateKey("cadet_image_gen_mode", "cadet:ai:imageGenMode");
  migrateKey("cadet_image_gen_model", "cadet:ai:imageGenModel");
  // Image generation is configured by provider alone; convert a stored
  // legacy mode into the equivalent provider so a previously-managed
  // browser does not fall back to the BYOK default before the daemon
  // config loads.
  try {
    if (localStorage.getItem("cadet:ai:imageGenProvider") === null) {
      const legacyImageGenMode = localStorage.getItem("cadet:ai:imageGenMode");
      if (legacyImageGenMode === "managed") {
        localStorage.setItem("cadet:ai:imageGenProvider", "cadet");
      } else if (legacyImageGenMode === "your-own") {
        localStorage.setItem("cadet:ai:imageGenProvider", "gemini");
      }
    }
  } catch {
    // Storage unavailable. Retry on next load.
  }
  migrateKey("cadet_web_search_mode", "cadet:ai:webSearchMode");
  migrateKey("cadet_web_search_provider", "cadet:ai:webSearchProvider");
  migrateKey("cadet_email_mode", "cadet:ai:emailMode");
  migrateKey("cadet_email_byo_provider", "cadet:ai:emailByoProvider");
  migrateKey("cadet_gemini_key", "cadet:ai:geminiKey");
  migrateKey("cadet_perplexity_key", "cadet:ai:perplexityKey");
  migrateKey("cadet_brave_key", "cadet:ai:braveKey");
  migrateKey("cadet_tavily_key", "cadet:ai:tavilyKey");

  // cadetDebug. → cadet:debug:
  migrateKey(
    "cadetDebug.flags.impersonateAssistantVersion",
    "cadet:debug:impersonateAssistantVersion",
  );

  for (const key of [
    "gw:token",
    "gw:expiresAt",
    "gw:tokenSource",
    "cadet:gw:token",
    "cadet:gw:expiresAt",
    "cadet:gw:tokenSource",
  ]) {
    removeKey(key);
  }

  // local: → cadet:local:
  migrateKey("local:lockfile", "cadet:local:lockfile");
  migrateKey("local:selectedAssistantId", "cadet:local:selectedAssistantId");

  // Flag key renames. A developer's local override is stored under the flag
  // key, so renaming a key orphans the override and the flag silently falls
  // back to its registry default.
  migrateKey("cadet:ff:watch", "cadet:ff:teach");

  // -- Prefix renames (dynamic/per-entity keys) --------------------------

  // voice: per-provider keys → cadet:voice:
  migratePrefix("voice:ttsApiKey:", "cadet:voice:ttsApiKey:");
  migratePrefix("voice:ttsVoiceId:", "cadet:voice:ttsVoiceId:");
  migratePrefix("voice:sttApiKey:", "cadet:voice:sttApiKey:");

  // ff:client: → cadet:ff:
  migratePrefix("ff:client:", "cadet:ff:");

  // Unprefixed per-entity → cadet:
  migratePrefix(
    "disk-pressure-warning-dismissed-",
    "cadet:diskPressureDismissed:",
  );

  // cadet_ per-org → cadet:
  migratePrefix("cadet_current_assistant_id__", "cadet:currentAssistantId:");

  // Collapse the canonicalized legacy selection keys (tab-local + per-org map)
  // into the single `cadet:selectedAssistantId`. Must run AFTER the renames
  // above so it sees the canonical key names.
  collapseSelectedAssistantKeys();

  // -- Value format migrations ---------------------------------------------
  // Skills tip was stored as "1"; getLocalBool expects "true".
  migrateValue("cadet:skills:tipDismissed", "1", "true");

  // -- Dead key removals --------------------------------------------------
  // Legacy nudge keys superseded by the `cadet:nudge-prefs` Zustand
  // persist store. Also remove the one-time cleanup flag itself.
  removeKey("app.githubNudge.starred");
  removeKey("app.githubNudge.bannerDismissed");
  removeKey("app.githubNudge.bannerDismissedAt");
  removeKey("app.discordNudge.joined");
  removeKey("app.discordNudge.bannerDismissed");
  removeKey("app.discordNudge.firstSeenAt");
  removeKey("app.nudgeLegacy.cleaned");

  // Proactive tips state has no active reader.
  removeKey("device:tips:records");
  removeKey("device:tips:enabled");
  removeKey("device:tips:first_seen_at");
  removeKey("cadet:ff-str:proactiveTips");
}
