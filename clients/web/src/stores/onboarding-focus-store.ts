import { create } from "zustand";

import { createSelectors } from "@/utils/create-selectors";
import type { CharacterTraits } from "@/types/avatar";

interface OnboardingFocusState {
  /** When true, `ChatLayout` renders chrome-less with a Continue affordance. */
  focused: boolean;
  enterFocus: () => void;
  exitFocus: () => void;
  /**
   * Avatar traits chosen on the "Give me a face" picker, staged at handoff and
   * applied to the assistant once it's hatched (the avatar isn't part of the
   * pre-chat context, so it's a post-hatch call). Cleared after a successful
   * apply or when a new research-onboarding form mounts.
   */
  pendingAvatarTraits: CharacterTraits | null;
  setPendingAvatarTraits: (traits: CharacterTraits | null) => void;
  /**
   * The cloud voice belonging to that avatar, staged and applied alongside
   * it. The face and the voice are one pick, so they land together. Null when
   * the voice catalog never loaded, leaving the assistant on the cloud
   * default.
   */
  pendingAvatarVoice: string | null;
  setPendingAvatarVoice: (model: string | null) => void;
  /**
   * A follow-up message the focused results overlay wants sent into the same
   * conversation (e.g. the "deeper dive" research request). The overlay lives
   * outside `ActiveChatView`, which owns `sendMessage`; ActiveChatView watches
   * this and sends it through the real pipeline, then clears it. Null when
   * nothing is pending.
   */
  pendingFollowupMessage: string | null;
  requestFollowup: (message: string) => void;
  clearFollowup: () => void;
  checkinPending: boolean;
  checkinUserName: string | null;
  beginCheckin: (userName?: string) => void;
  endCheckin: () => void;
  sidebarCollapseRequested: boolean;
  requestSidebarCollapse: () => void;
  consumeSidebarCollapse: () => void;
}

const useOnboardingFocusStoreBase = create<OnboardingFocusState>((set) => ({
  focused: false,
  enterFocus: () => set({ focused: true }),
  exitFocus: () =>
    set({
      focused: false,
      pendingFollowupMessage: null,
      checkinPending: false,
      sidebarCollapseRequested: false,
    }),
  pendingAvatarTraits: null,
  setPendingAvatarTraits: (traits) => set({ pendingAvatarTraits: traits }),
  pendingAvatarVoice: null,
  setPendingAvatarVoice: (model) => set({ pendingAvatarVoice: model }),
  pendingFollowupMessage: null,
  requestFollowup: (message) => set({ pendingFollowupMessage: message }),
  clearFollowup: () => set({ pendingFollowupMessage: null }),
  checkinPending: false,
  checkinUserName: null,
  beginCheckin: (userName) =>
    set({ checkinPending: true, checkinUserName: userName ?? null }),
  endCheckin: () => set({ checkinPending: false }),
  sidebarCollapseRequested: false,
  requestSidebarCollapse: () => set({ sidebarCollapseRequested: true }),
  consumeSidebarCollapse: () => set({ sidebarCollapseRequested: false }),
}));

export const useOnboardingFocusStore = createSelectors(
  useOnboardingFocusStoreBase,
);
