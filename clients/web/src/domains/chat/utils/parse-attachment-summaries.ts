import type { DisplayAttachment } from "@/types/attachment-types";

const ATTACHMENT_LINE_RE =
  /^\[File attachment\] (.+?), type=([^,\n]+?)(?:, size=([^\n]+))?$/;

const SIZE_RE = /^([\d.]+)\s*(B|KB|MB|GB)$/;

function parseHumanReadableSize(s: string): number {
  const m = SIZE_RE.exec(s.trim());
  if (!m) {
    return 0;
  }
  const value = Number.parseFloat(m[1]!);
  if (!Number.isFinite(value)) {
    return 0;
  }
  switch (m[2]) {
    case "B":
      return Math.round(value);
    case "KB":
      return Math.round(value * 1024);
    case "MB":
      return Math.round(value * 1024 * 1024);
    case "GB":
      return Math.round(value * 1024 * 1024 * 1024);
    default:
      return 0;
  }
}

export function parseAttachmentSummariesFromContent(content: string): {
  cleanedContent: string;
  attachments: DisplayAttachment[] | undefined;
} {
  const marker = "[File attachment] ";
  const idx = content.indexOf(marker);
  if (idx < 0) {
    return { cleanedContent: content, attachments: undefined };
  }

  const startsAtLineStart = idx === 0 || content[idx - 1] === "\n";
  if (!startsAtLineStart) {
    return { cleanedContent: content, attachments: undefined };
  }

  const cleanedContent =
    idx > 0 && content[idx - 1] === "\n"
      ? content.slice(0, idx - 1)
      : content.slice(0, idx);

  const attachments: DisplayAttachment[] = [];
  for (const line of content.slice(idx).split("\n")) {
    const match = ATTACHMENT_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    const [, filename, mimeType, sizeStr] = match;
    attachments.push({
      id: `rehydrated:${attachments.length}`,
      filename: filename!,
      mimeType: mimeType!,
      sizeBytes: sizeStr ? parseHumanReadableSize(sizeStr) : 0,
      previewUrl: null,
      thumbnailUrl: null,
    });
  }

  return {
    cleanedContent,
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}
