import { escapeXmlContent } from "../util/xml.js";

// Live injections and reloaded history must describe the same harness output.
export function taggedHistoryText(
  type: "system_card" | "provider_error" | "deleted",
  text: string,
): string {
  return `<${type}>${escapeXmlContent(text)}</${type}>`;
}

// Keep the external_content fences around quoted messages and actor names.
export function taggedReaction(line: string): string {
  return `<reaction>${line.replace(/<\/?reaction\b/gi, (tag) => tag.replace("<", "&lt;"))}</reaction>`;
}
