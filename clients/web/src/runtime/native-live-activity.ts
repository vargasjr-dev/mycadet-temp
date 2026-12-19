import { registerPlugin } from "@capacitor/core";

import type { ActiveLiveVoiceSessionState } from "@/domains/chat/voice/live-voice/live-voice-store";
import {
  callNativeVoice,
  subscribeNativeVoiceListener,
} from "@/runtime/native-voice";
import { isNativeIOS, isNativeMobile } from "@/runtime/platform-detection";

export interface VoiceLiveActivityContent {
  phase: ActiveLiveVoiceSessionState;
  /**
   * User-facing activity copy. Pass the `chat` catalog's message for
   * `liveVoiceSurfaceLabelKey(state, reconnecting, assistantAudioActive,
   * muted)` so the island shows exactly what the voice room shows, in the same
   * language; the native side deliberately owns no phase wording of its own.
   */
  label: string;
  /** Avatar accent as `#RRGGBB`. Unparseable values fall back to a neutral gray natively. */
  accentHex: string;
  muted: boolean;
  outputMuted: boolean;
  /**
   * One short line describing what the current turn is doing ("Reading a
   * file"), or `""` for none. Pass the live-voice store's `activityLabel`
   * verbatim: the daemon words it so that this local push and the APNs push it
   * dispatches carry identical content.
   */
  detail: string;
  approvalRequestId: string;
}

/** {@link VoiceLiveActivityContent} plus the fields fixed for the activity's lifetime. */
export interface VoiceLiveActivityStart extends VoiceLiveActivityContent {
  assistantName: string;
  /**
   * The assistant's avatar as base64 PNG or JPEG, sized to fit ActivityKit's
   * payload ceiling by `encodeAvatarForIsland`. Omitted when there is no
   * avatar or none small enough, which the island renders as its accent glyph.
   *
   * An attribute rather than content: it is fixed for the activity's lifetime,
   * so it is sent once at `start` and never re-sent. Pushing image bytes
   * through `update` would burn the ActivityKit update budget this module's
   * caller works to stay inside.
   */
  avatarBase64?: string;
}

/** The `liveActivityPushToken` event payload. */
export interface VoiceLiveActivityPushToken {
  /** APNs device token for the running activity, hex-encoded. */
  token: string;
}

export type VoiceLiveActivityControlAction =
  | "muteMicrophone"
  | "unmuteMicrophone"
  | "muteAssistantAudio"
  | "unmuteAssistantAudio"
  | "endSession"
  | "approveRequest"
  | "denyRequest";

/** The `liveActivityControl` event payload. */
export interface VoiceLiveActivityControl {
  action: VoiceLiveActivityControlAction;
  requestId?: string;
}

interface VoiceLiveActivityPlugin {
  start(options: VoiceLiveActivityStart): Promise<{ started: boolean }>;
  update(content: VoiceLiveActivityContent): Promise<void>;
  end(): Promise<void>;
  addListener(
    eventName: "liveActivityPushToken",
    handler: (event: VoiceLiveActivityPushToken) => void,
  ): Promise<{ remove(): Promise<void> }>;
  addListener(
    eventName: "liveActivityControl",
    handler: (event: VoiceLiveActivityControl) => void,
  ): Promise<{ remove(): Promise<void> }>;
}

const VoiceLiveActivity =
  registerPlugin<VoiceLiveActivityPlugin>("VoiceLiveActivity");

async function callVoiceLiveActivity<T>(
  invoke: () => Promise<T>,
  fallback: T,
): Promise<T> {
  if (!isNativeMobile()) {
    return fallback;
  }
  return callNativeVoice(invoke, fallback);
}

export async function startVoiceLiveActivity(
  options: VoiceLiveActivityStart,
): Promise<boolean> {
  return callVoiceLiveActivity(async () => {
    // Only the result crosses this `async` boundary, never `VoiceLiveActivity`
    // itself: per `docs/CAPACITOR.md` § "Capacitor plugins must be destructured
    // inline", a plugin Proxy in a Promise-resolution context dispatches a
    // native `then()` that never resolves and hangs the caller forever.
    const { started } = await VoiceLiveActivity.start(options);
    return started === true;
  }, false);
}

export async function updateVoiceLiveActivity(
  content: VoiceLiveActivityContent,
): Promise<void> {
  return callVoiceLiveActivity(async () => {
    await VoiceLiveActivity.update(content);
  }, undefined);
}

/**
 * Dismiss the cloud status surface at the end of a session. A no-op when
 * none is running, off native mobile, and on an older shell. Never throws.
 */
export async function endVoiceLiveActivity(): Promise<void> {
  return callVoiceLiveActivity(async () => {
    await VoiceLiveActivity.end();
  }, undefined);
}

export function subscribeVoiceLiveActivityPushToken(
  handler: (event: VoiceLiveActivityPushToken) => void,
): () => void {
  if (!isNativeIOS()) {
    return () => undefined;
  }
  return subscribeNativeVoiceListener(
    () => VoiceLiveActivity.addListener("liveActivityPushToken", handler),
    "native-live-activity",
  );
}

export function subscribeVoiceLiveActivityControl(
  handler: (event: VoiceLiveActivityControl) => void,
): () => void {
  if (!isNativeIOS()) {
    return () => undefined;
  }
  return subscribeNativeVoiceListener(
    () => VoiceLiveActivity.addListener("liveActivityControl", handler),
    "native-live-activity",
  );
}
