// Pure types for the windowed transcript. This module must stay free of
// React / DOM imports so `buildTranscriptItems` and `partitionLatestTurn`
// can be unit-tested under `bun test` without a Node test runner.

import type {
  DisplayMessage,
  EphemeralMetaResult,
  Surface,
} from "@/domains/chat/types/types";
import type { RuntimeSubagentNotification } from "@/domains/chat/api/messages";
import type { BackgroundTaskEntry } from "@/domains/chat/background-task-store";
import type { MessagesGetResponse } from "@/generated/daemon/types.gen";

export type TranscriptItemKind =
  | "message"
  | "thinking"
  | "pendingDesktopHelp"
  | "pendingSecret"
  | "pendingConfirmation"
  | "pendingContactRequest"
  | "pendingContactRecordRequest"
  | "surface"
  | "ephemeralMeta"
  | "onboardingChoice";

export interface TranscriptItemBase {
  key: string;
  kind: TranscriptItemKind;
}

export interface MessageItem extends TranscriptItemBase {
  kind: "message";
  message: DisplayMessage;
  /** Frames saved before the utterance, or a standalone run hosted by its first frame. */
  cameraFrames?: DisplayMessage[];
}

export interface ThinkingItem extends TranscriptItemBase {
  kind: "thinking";
  /** Daemon-provided activity label (e.g. "Processing bash results").
   *  When absent, the render layer falls back to a generic default. */
  label?: string;
  active: boolean;
}

export interface PendingDesktopHelpItem extends TranscriptItemBase {
  kind: "pendingDesktopHelp";
  requestId: string;
}

export interface PendingSecretItem extends TranscriptItemBase {
  kind: "pendingSecret";
  requestId: string;
}

export interface PendingConfirmationItem extends TranscriptItemBase {
  kind: "pendingConfirmation";
  requestId: string;
}

export interface PendingContactRequestItem extends TranscriptItemBase {
  kind: "pendingContactRequest";
  requestId: string;
  /** Channel type hint from the daemon (e.g. "phone", "email"). */
  channel?: string;
  placeholder?: string;
  defaultValue?: string;
  label?: string;
  description?: string;
  role?: string;
}

/**
 * A proposed contact record write awaiting the guardian. The row reads the
 * form's contents from the interaction store, so only the id is carried here.
 */
export interface PendingContactRecordRequestItem extends TranscriptItemBase {
  kind: "pendingContactRecordRequest";
  requestId: string;
}

export interface SurfaceItem extends TranscriptItemBase {
  kind: "surface";
  surface: Surface;
}

export interface OnboardingChoiceItem extends TranscriptItemBase {
  kind: "onboardingChoice";
}

export interface EphemeralMetaItem extends TranscriptItemBase {
  kind: "ephemeralMeta";
  result: EphemeralMetaResult;
}

export type TranscriptItem =
  | MessageItem
  | ThinkingItem
  | PendingDesktopHelpItem
  | PendingSecretItem
  | PendingConfirmationItem
  | PendingContactRequestItem
  | PendingContactRecordRequestItem
  | SurfaceItem
  | EphemeralMetaItem
  | OnboardingChoiceItem;

/** Result of splitting the transcript into stable history and the
 *  currently-in-progress turn. `anchorMessage` is the most recent user
 *  message (the pivot); everything before it is stable history the
 *  scroll coordinator can pin, everything after is the actively
 *  rendering response. */
export interface LatestTurnPartition {
  historyItems: TranscriptItem[];
  anchorMessage: MessageItem | null;
  responseItems: TranscriptItem[];
}

export interface PaginatedHistoryResult
  extends
    Required<
      Pick<
        MessagesGetResponse,
        "hasMore" | "oldestTimestamp" | "oldestMessageId"
      >
    >,
    Pick<MessagesGetResponse, "seq" | "processing"> {
  messages: DisplayMessage[];
  /** Subagent notifications extracted from history messages for state reconstruction. */
  subagentNotifications?: RuntimeSubagentNotification[];
  /** Background-task completion records extracted from history messages, used to
   *  re-seed completed inline cards across daemon restarts. The paginated
   *  fetchers always populate it (an empty array when no row carried a
   *  completion); it is optional so other constructors (snapshot spreads, tests)
   *  need not restate it. */
  backgroundToolCompletions?: BackgroundTaskEntry[];
  /** Batched lifecycle descriptors for session ids represented by this page. */
  seqGeneration?: number;
}

/** Snapshot of the transcript pagination state held by the scroll
 *  coordinator. */
export interface TranscriptPaginationState {
  items: TranscriptItem[];
  hasMore: boolean;
  oldestTimestamp: number | null;
  isLoadingOlder: boolean;
}
