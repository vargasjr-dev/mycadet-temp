import type { AssistantOutboundAttachment } from "@mycadet/assistant-api";
import type { DisplayAttachment } from "@/types/attachment-types";
import { deriveDisplayUrls } from "@/utils/attachment-urls";

export function toDisplayAttachments(
  attachments: AssistantOutboundAttachment[] | undefined,
): DisplayAttachment[] | undefined {
  if (!attachments || attachments.length === 0) {
    return undefined;
  }
  return attachments.map((att) => {
    const { previewUrl, thumbnailUrl } = deriveDisplayUrls(
      att.mimeType,
      att.data,
      att.thumbnailData,
      att.id != null,
    );
    return {
      id: att.id ?? att.filename,
      filename: att.filename,
      mimeType: att.mimeType,
      sizeBytes:
        att.sizeBytes ?? (att.data ? Math.floor((att.data.length * 3) / 4) : 0),
      previewUrl,
      thumbnailUrl,
      ...(att.computerUseScreenshot !== undefined
        ? { computerUseScreenshot: att.computerUseScreenshot }
        : {}),
    };
  });
}
