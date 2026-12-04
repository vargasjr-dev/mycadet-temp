/**
 * Whether this device has seen the welcome front door (`/account/onboarding/welcome`).
 *
 * The shell's unauthenticated resolution needs ONE bit to tell a brand-new
 * install (which should meet the front door, not the pair page) from a device
 * that has already been here and now bounces off an expired session (for
 * which the pair page is the recoverable destination). A device-local
 * storage flag is that bit: the welcome screen marks it on mount, and the
 * shell's unauthenticated redirect reads it.
 *
 * Deliberately NOT part of the onboarding store: the reader runs in the
 * portable shell's navigation effect, which must not mount the store
 * (or any provider) just to learn one boolean, and the flag outlives the
 * onboarding funnel — a device that logged in and later expired its session
 * stays "has seen welcome" forever.
 */
import { getLocalSetting, setLocalSetting } from "@app/utils/local-settings";

const KEY_SEEN_WELCOME = "cadet:onboarding:seenWelcome";

/** Whether the welcome front door has ever rendered on this device. */
export function readHasSeenWelcome(): boolean {
  return getLocalSetting(KEY_SEEN_WELCOME, "") === "1";
}

/** Record that the welcome front door rendered. Best-effort, like every
 * local setting: a device where storage is unavailable simply repeats its
 * first visit on every launch, landing on welcome each time. */
export function markWelcomeSeen(): void {
  setLocalSetting(KEY_SEEN_WELCOME, "1");
}
