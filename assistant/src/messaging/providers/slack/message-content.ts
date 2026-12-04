/**
 * Fallback text extraction for Slack messages whose content lives outside
 * the top-level `text` field.
 *
 * Bot and incoming-webhook posts (CI alerts, app notifications) routinely
 * ship an empty `text` with the visible content in legacy `attachments` or
 * Block Kit `blocks`; Slack's own clients render those. A mapping that reads
 * only `text` turns such a message into an empty row, which downstream
 * surfaces (transcripts, channel references) present as missing content.
 *
 * Output is raw Slack mrkdwn: mention/link tokens inside attachments and
 * blocks are preserved so callers can route the result through the same
 * `renderSlackTextForModel` pass as ordinary message text.
 */
import { getObjectProperty, isObjectRecord } from "../../../util/object.js";
import type { SlackMessage } from "./types.js";

/**
 * The model-facing raw mrkdwn for a Slack message: `text` when present,
 * otherwise content derived from `blocks` and `attachments` (in that order,
 * matching how Slack renders a message body above its attachments).
 */
export function slackMessageRawText(
  msg: Pick<SlackMessage, "text" | "attachments" | "blocks">,
): string {
  if (msg.text?.trim()) {
    return msg.text;
  }
  const parts = [
    ...slackBlocksText(msg.blocks),
    ...(msg.attachments ?? []).map(slackAttachmentText),
  ].filter((part) => part.length > 0);
  return parts.join("\n");
}

function slackAttachmentText(attachment: unknown): string {
  if (!isObjectRecord(attachment)) {
    return "";
  }
  // An attachment carrying Block Kit blocks renders them as its body, so
  // they lead; the legacy fields still contribute when both are present.
  const blockParts = slackBlocksText(attachment.blocks);
  const title = trimmed(attachment.title);
  const titleLink = trimmed(attachment.title_link);
  const fieldLines = (
    Array.isArray(attachment.fields) ? attachment.fields : []
  ).map((field: unknown) => {
    const fieldTitle = trimmed(getObjectProperty(field, "title"));
    const fieldValue = trimmed(getObjectProperty(field, "value"));
    if (fieldTitle && fieldValue) {
      return `${fieldTitle}: ${fieldValue}`;
    }
    return fieldTitle ?? fieldValue ?? "";
  });
  const structured = [
    ...blockParts,
    trimmed(attachment.pretext),
    trimmed(attachment.author_name),
    title && titleLink ? `${title} (${titleLink})` : title,
    trimmed(attachment.text),
    ...fieldLines,
    trimmed(attachment.footer),
  ].filter((part): part is string => !!part);
  if (structured.length > 0) {
    return structured.join("\n");
  }
  return trimmed(attachment.fallback) ?? "";
}

/**
 * Text carried by the block types that hold a message body's copy. Other
 * block types contribute nothing: images/dividers/actions are non-textual,
 * and `rich_text` (deeply nested; produced for user-typed messages, which
 * carry the equivalent top-level `text`) is intentionally not walked.
 */
function slackBlocksText(blocks: unknown): string[] {
  const parts: string[] = [];
  if (!Array.isArray(blocks)) {
    return parts;
  }
  for (const block of blocks) {
    if (!isObjectRecord(block)) {
      continue;
    }
    if (block.type === "section" || block.type === "header") {
      const text = trimmed(getObjectProperty(block.text, "text"));
      if (text) {
        parts.push(text);
      }
      if (block.type === "section" && Array.isArray(block.fields)) {
        for (const field of block.fields) {
          const text = trimmed(getObjectProperty(field, "text"));
          if (text) {
            parts.push(text);
          }
        }
      }
    } else if (block.type === "context" && Array.isArray(block.elements)) {
      const text = block.elements
        .map((element: unknown) => trimmed(getObjectProperty(element, "text")))
        .filter((value): value is string => value !== undefined)
        .join(" ");
      if (text) {
        parts.push(text);
      }
    } else if (block.type === "markdown") {
      const text = trimmed(block.text);
      if (text) {
        parts.push(text);
      }
    }
  }
  return parts;
}

function trimmed(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim() || undefined : undefined;
}
