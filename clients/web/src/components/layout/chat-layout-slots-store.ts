import { create } from "zustand";
import type { ReactNode } from "react";

import { createSelectors } from "@/utils/create-selectors";
import type { Conversation } from "@/types/conversation-types";

export interface MobileTopBarSlot {
  leading: ReactNode;
  center: ReactNode;
  trailing: ReactNode;
}

export interface ChatHeaderSupplements {
  hasPersistedMessage: boolean;
  /** Human label for the originating external channel (e.g. a Slack
   *  channel name, a Telegram sender) shown alongside the conversation
   *  title, or null for native Cadet conversations. */
  channelHeaderLabel: string | null;
  /** Origin channel id (`"slack"`, `"telegram"`, …) backing
   *  {@link channelHeaderLabel}, used to pick the channel icon. Null for
   *  native conversations. */
  channelHeaderChannelId: string | null;
  /** Deep link back to the conversation's source thread/message in the
   *  external channel (same derivation as the top-bar source pill), or
   *  null when no link is available. */
  channelSourceLinkHref: string | null;
  onForkConversation: (() => void) | null;
  onOpenInNewWindow: ((conversation: Conversation) => void) | null;
  onInspect: ((conversation: Conversation) => void) | null;
  onCopyConversation: (() => void) | null;
  onRefresh: (() => void) | null;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface ChatLayoutSlotsState {
  topBarCenter: ReactNode;
  topBarRightSlot: ReactNode;
  mobileTopBar: MobileTopBarSlot | null;
  headerSupplements: ChatHeaderSupplements | null;
  documentHeader: { surfaceId: string } | null;
}

interface ChatLayoutSlotsActions {
  registerDocumentHeader: (surfaceId: string) => () => void;
  setTopBarCenter: (node: ReactNode) => void;
  setTopBarRightSlot: (node: ReactNode) => void;
  setMobileTopBar: (slot: MobileTopBarSlot | null) => void;
  setHeaderSupplements: (supplements: ChatHeaderSupplements | null) => void;
}

type ChatLayoutSlotsStore = ChatLayoutSlotsState & ChatLayoutSlotsActions;

const useChatLayoutSlotsStoreBase = create<ChatLayoutSlotsStore>(
  (set, get) => ({
    topBarCenter: null,
    topBarRightSlot: null,
    mobileTopBar: null,
    headerSupplements: null,
    documentHeader: null,
    registerDocumentHeader: (surfaceId) => {
      const documentHeader = { surfaceId };
      set({ documentHeader });
      return () => {
        if (get().documentHeader === documentHeader) {
          set({ documentHeader: null });
        }
      };
    },
    setTopBarCenter: (topBarCenter) => set({ topBarCenter }),
    setTopBarRightSlot: (topBarRightSlot) => set({ topBarRightSlot }),
    setMobileTopBar: (mobileTopBar) => set({ mobileTopBar }),
    setHeaderSupplements: (headerSupplements) => set({ headerSupplements }),
  }),
);

export const useChatLayoutSlotsStore = createSelectors(
  useChatLayoutSlotsStoreBase,
);
