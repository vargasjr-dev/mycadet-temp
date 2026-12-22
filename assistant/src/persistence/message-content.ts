import type { ContentBlock } from "../providers/types.js";
import { escapeXmlAttr } from "../util/xml.js";
import { resolveMessageContentBlocks } from "./message-content-file.js";

export function extractTextFromStoredMessageContent(
  raw: string | ContentBlock[],
): string {
  try {
    const blocks =
      typeof raw === "string" ? resolveMessageContentBlocks(raw) : raw;
    const lines: string[] = [];
    for (const block of blocks) {
      switch (block.type) {
        case "deleted":
          lines.push("[deleted]");
          break;
        case "no_response":
        case "reaction":
          break;
        case "system_card":
        case "provider_error":
        case "text":
          lines.push(block.text);
          break;
        case "tool_use":
          lines.push(`Tool use (${block.name}): ${stableJson(block.input)}`);
          break;
        case "tool_result":
          lines.push(
            `Tool result${block.is_error ? " <error />" : ""}: ${block.content}`,
          );
          break;
        case "thinking":
          lines.push(block.thinking);
          break;
        case "redacted_thinking":
          lines.push("<redacted_thinking />");
          break;
        case "image":
          lines.push(
            `<image type="${escapeXmlAttr(block.source.media_type)}" />`,
          );
          break;
        case "file": {
          const filename = block.source.filename ?? "";
          if (block.extracted_text) {
            lines.push(`File (${filename}): ${block.extracted_text}`);
          } else {
            lines.push(
              `<file name="${escapeXmlAttr(
                filename,
              )}" type="${escapeXmlAttr(block.source.media_type)}" />`,
            );
          }
          break;
        }
        case "server_tool_use": {
          const query =
            typeof block.input?.query === "string"
              ? block.input.query
              : block.name;
          lines.push(`[web search: ${query}]`);
          break;
        }
        case "web_search_tool_result":
          lines.push("[web search results]");
          break;
        default:
          lines.push("<unknown_content_block />");
      }
    }
    return lines.join("\n").trim();
  } catch {
    return Array.isArray(raw) ? "" : raw;
  }
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "<unserializable />";
  }
}

/**
 * Coerce stored message content into a single human-readable text string,
 * dropping non-text blocks (images, tool calls, tool results, thinking,
 * …). Used by call sites that want only the spoken text — sweep-model
 * context, RAG backfill, bookmark previews. For richer renderings that
 * include tool metadata, use {@link extractTextFromStoredMessageContent}
 * instead.
 *
 * Handles the two on-disk shapes:
 *   - Modern rows: JSON-serialized `ContentBlock[]`
 *   - Legacy rows: plain string
 *
 * Parse failures fall back to returning the raw input trimmed (the
 * legacy-string path).
 */
export function stringifyMessageContent(
  stored: string | ContentBlock[],
): string {
  const parsed: ContentBlock[] =
    typeof stored === "string" ? resolveMessageContentBlocks(stored) : stored;
  return parsed
    .flatMap((block) =>
      block.type === "text" ||
      block.type === "system_card" ||
      block.type === "provider_error"
        ? [block.text]
        : [],
    )
    .join("\n")
    .trim();
}
