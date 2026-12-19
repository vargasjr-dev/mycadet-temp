import type { LiveVoiceSessionState } from "@/domains/chat/voice/live-voice/live-voice-store";

/**
 * Visual mode the {@link VoiceAvatar} renders, distilled from the richer
 * live-voice session phase. Several session phases collapse to one visual
 * (e.g. `transcribing` and `thinking` both read as `"thinking"`), and the
 * orthogonal `reconnecting` signal promotes `connecting` to `"reconnecting"`.
 */
export type VoiceAvatarVisual =
  | "idle"
  | "listening"
  | "thinking"
  | "responding"
  | "reconnecting";

export function toVoiceAvatarVisual(
  state: LiveVoiceSessionState,
  reconnecting: boolean,
  assistantAudioActive = true,
): VoiceAvatarVisual {
  switch (state) {
    case "connecting":
      return reconnecting ? "reconnecting" : "idle";
    case "idle":
    case "ending":
    case "failed":
      return "idle";
    case "listening":
      return "listening";
    case "transcribing":
    case "thinking":
      return "thinking";
    case "speaking":
      return assistantAudioActive ? "responding" : "thinking";
  }
}
