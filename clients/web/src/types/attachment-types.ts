import type {
  AttachmentsByIdGetResponse,
  AttachmentsGetResponse,
} from "@/generated/daemon/types.gen";

export type AttachmentMetadata = Pick<
  AttachmentsByIdGetResponse,
  "id" | "filename" | "mimeType" | "sizeBytes"
>;

/**
 * One row of the daemon's conversation attachment listing: the metadata every
 * attachment linked to a conversation carries, camera-frame tag included.
 * Bytes are never in it; a reader fetches those from the content endpoint.
 */
export type ConversationAttachmentSummary =
  AttachmentsGetResponse["attachments"][number];

/** Display metadata for a file attachment (user-uploaded or assistant-generated),
 *  used to render the chip inside a message bubble. For live sessions, populated
 *  from SSE event data via `toDisplayAttachments` (`utils/display-attachments.ts`). For
 *  history reload, populated from the daemon's structured attachment metadata
 *  (real UUIDs that resolve against the content endpoint) or, as a fallback,
 *  reverse-parsed from `[File attachment] …` summary lines in the message text. */
export interface DisplayAttachment extends AttachmentMetadata {
  /** True when the assistant automatically linked this computer-use screenshot. */
  computerUseScreenshot?: boolean;
  previewUrl: string | null;
  /** Client-only URL for a JPEG thumbnail (from daemon `thumbnailData`),
   *  used as a poster image for video attachments. Null/undefined when no
   *  thumbnail is available. Distinct from `previewUrl` so the preview modal
   *  can fetch the real video bytes while still showing a poster frame. */
  thumbnailUrl?: string | null;
}
