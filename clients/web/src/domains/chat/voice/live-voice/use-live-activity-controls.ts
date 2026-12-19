import { useEffect } from "react";

import {
  endLiveVoiceSession,
  isLiveVoiceSessionActive,
  setLiveVoiceMuted,
  setLiveVoiceOutputMuted,
  useLiveVoiceStore,
} from "@/domains/chat/voice/live-voice/live-voice-store";
import { handleConfirmationSubmit } from "@/domains/chat/confirmation-actions";
import { useInteractionStore } from "@/domains/chat/interaction-store";
import {
  subscribeVoiceLiveActivityControl,
  type VoiceLiveActivityControlAction,
} from "@/runtime/native-live-activity";
import { subscribeVoiceActivityControl } from "@/runtime/desktop-voice-activity";
import type { ConfirmationDecision } from "@/types/event-types";

function answerFromIsland(
  decision: ConfirmationDecision,
  requestId: string | undefined,
): void {
  const pending = useInteractionStore.getState().pendingConfirmation;
  if (
    requestId === undefined ||
    pending === null ||
    pending.requestId !== requestId
  ) {
    return;
  }
  void handleConfirmationSubmit(decision);
}

export function applyLiveActivityControl(
  action: VoiceLiveActivityControlAction,
  requestId?: string,
): void {
  const session = useLiveVoiceStore.getState();
  // A press against a session that has already ended does nothing. The island
  // outlives the session by the moment it takes ActivityKit to dismiss it, and
  // an end landing in that window must not tear down a session the user has
  // since started, nor take back one still on its way: the companion's dial
  // is ended by its own command (`cancelVoiceStart`), never by a control
  // shared with a surface that can deliver a stale end.
  if (!isLiveVoiceSessionActive(session.state)) {
    return;
  }
  switch (action) {
    case "muteMicrophone":
      setLiveVoiceMuted(true);
      return;
    case "unmuteMicrophone":
      setLiveVoiceMuted(false);
      return;
    case "muteAssistantAudio":
      setLiveVoiceOutputMuted(true);
      return;
    case "unmuteAssistantAudio":
      setLiveVoiceOutputMuted(false);
      return;
    case "endSession":
      endLiveVoiceSession();
      return;
    case "approveRequest":
      answerFromIsland("allow", requestId);
      return;
    case "denyRequest":
      answerFromIsland("deny", requestId);
      return;
    default:
      // An action from a shell newer than this bundle. Ignoring it is the only
      // safe reading: these are commands against a live call, and guessing at
      // one is worse than dropping it.
      action satisfies never;
  }
}

export function useLiveActivityControls(): void {
  useEffect(() => {
    const apply = ({
      action,
      requestId,
    }: {
      action: VoiceLiveActivityControlAction;
      requestId?: string;
    }): void => {
      applyLiveActivityControl(action, requestId);
    };
    // Both surfaces, one set of semantics. Each subscription no-ops off its own
    // host, so at most one ever fires, but they are subscribed unconditionally
    // rather than behind a cloud branch, for the same reason the mirror
    // pushes to both sinks: the host test belongs in the runtime module, not
    // duplicated at every call site.
    const unsubscribeIsland = subscribeVoiceLiveActivityControl(apply);
    const unsubscribePanel = subscribeVoiceActivityControl(apply);
    return () => {
      unsubscribeIsland();
      unsubscribePanel();
    };
  }, []);
}
