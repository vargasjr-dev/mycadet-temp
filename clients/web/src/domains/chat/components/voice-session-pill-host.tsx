import { useCallback } from "react";
import { useNavigate } from "react-router";
import type { ReactNode } from "react";

import { navigateToConversation } from "@/utils/conversation-navigation";

import {
  VoiceSessionErrorChip,
  VoiceSessionPill,
} from "@/domains/chat/components/voice-session-pill";
import { useComposerOnScreen } from "@/domains/chat/hooks/use-composer-on-screen";
import {
  dismissLiveVoiceFailure,
  endLiveVoiceSession,
  getLiveVoiceInputAmplitude,
  getLiveVoiceOutputAmplitude,
  isLiveVoiceSessionActive,
  isOnToolStep,
  liveVoiceSurfaceLabelKey,
  setLiveVoiceMuted,
  setLiveVoiceOutputMuted,
  useLiveVoiceStore,
} from "@/domains/chat/voice/live-voice/live-voice-store";
import { useOwningComposerSurfaceVisible } from "@/domains/chat/voice/voice-room/use-is-voice-room-visible";
import { useVoiceSurfacePaint } from "@/domains/chat/voice/voice-room/use-voice-surface-paint";
import { useTranslation } from "@/i18n";

export interface VoiceSessionPillHostProps {
  /**
   * Placement variant, all rendering nothing when there is neither an active
   * session to control nor a failure to surface.
   *
   * - `"header"` (default): the elongated pill, for composition into the
   *   header's right cluster on a desktop-width window.
   * - `"row"`: the full-bleed band a phone lays out above the thread header,
   *   where the header row has no width to give a pill.
   * - `"standalone"`: floats the pill over the window's top-right corner, for
   *   windows without a header (Electron pop-out thread windows).
   */
  variant?: "header" | "row" | "standalone";
}

function useVoiceSessionPillPresence(): {
  visible: boolean;
  showFailure: boolean;
} {
  const state = useLiveVoiceStore.use.state();
  const error = useLiveVoiceStore.use.error();
  const composerOnScreen = useComposerOnScreen();
  const owningSurfaceVisible = useOwningComposerSurfaceVisible();
  return {
    visible: isLiveVoiceSessionActive(state) && !owningSurfaceVisible,
    showFailure: state === "failed" && error !== null && !composerOnScreen,
  };
}

export function VoiceSessionPillHost({
  variant = "header",
}: VoiceSessionPillHostProps) {
  const { t } = useTranslation("chat");
  const state = useLiveVoiceStore.use.state();
  const error = useLiveVoiceStore.use.error();
  const sessionConversationId = useLiveVoiceStore.use.conversationId();
  const muted = useLiveVoiceStore.use.muted();
  const outputMuted = useLiveVoiceStore.use.outputMuted();
  const assistantAudioActive = useLiveVoiceStore.use.assistantAudioActive();
  const responsePhase = useLiveVoiceStore.use.responsePhase();
  const onToolStep = useLiveVoiceStore(isOnToolStep);

  // The session's own word, taken as a catalog key so the pill reads in the
  // user's language. Reconnect is left unfired, while actual playback keeps a
  // silent handoff distinct from active speech. Mute stays in the branch below:
  // the pill says "Muted" in every phase, not only the one the session relabels.
  const stateKey = liveVoiceSurfaceLabelKey(
    state,
    false,
    assistantAudioActive,
    false,
    responsePhase,
    onToolStep,
  );
  const stateLabel = stateKey ? t(stateKey) : "";

  const navigate = useNavigate();

  const { visible, showFailure } = useVoiceSessionPillPresence();

  // The room's fill for the pill to paint itself in, from the session
  // assistant's avatar, so the pill and the room are the same surface at two
  // sizes. Fetch-gated to a visible pill; the query is shared with every other
  // avatar consumer.
  const paint = useVoiceSurfacePaint();

  const handleNavigate = useCallback(() => {
    if (sessionConversationId) {
      navigateToConversation(navigate, sessionConversationId);
    }
  }, [navigate, sessionConversationId]);

  let content: ReactNode = null;
  // `showFailure` already implies a non-null `error`; repeating the check here
  // is what re-narrows the type for the chip, since the flag now arrives from
  // the shared hook rather than an inline comparison.
  if (showFailure && error !== null) {
    content = (
      <VoiceSessionErrorChip
        message={error}
        onDismiss={dismissLiveVoiceFailure}
      />
    );
  } else if (visible) {
    content = (
      <VoiceSessionPill
        primaryLabel={muted ? t("voiceSessionPillHost.muted") : stateLabel}
        state={state}
        getAmplitude={getLiveVoiceInputAmplitude}
        getOutputAmplitude={getLiveVoiceOutputAmplitude}
        muted={muted}
        onToggleMute={() => setLiveVoiceMuted(!muted)}
        outputMuted={outputMuted}
        onToggleOutputMute={() => setLiveVoiceOutputMuted(!outputMuted)}
        onEnd={endLiveVoiceSession}
        onNavigate={sessionConversationId ? handleNavigate : undefined}
        paint={paint}
        layout={variant === "row" ? "row" : "pill"}
      />
    );
  }

  if (content === null) {
    return null;
  }

  if (variant === "row") {
    // In flow above the thread header, so a live session pushes the page down
    // instead of covering any of it. The pill takes a small inset rather than
    // running into the screen edges: a shade tighter than the header's own
    // `px-4`, so the surface still reads as spanning the width. The failure
    // chip keeps the header's inset, plus the gap above that the pill gets
    // from the header's own top padding.
    return (
      <div className={showFailure ? "shrink-0 px-4 pt-2" : "shrink-0 px-2"}>
        {content}
      </div>
    );
  }

  if (variant === "standalone") {
    // Floats over the pop-out's content (which owns its own scrolling), so an
    // absolute corner anchor never disturbs layout. Both the pill and the error
    // chip carry their own fill, so the corner adds only a shadow to lift them
    // off the content.
    return (
      <div className="absolute right-4 top-4 z-30 rounded-full shadow-md">
        {content}
      </div>
    );
  }

  return content;
}
