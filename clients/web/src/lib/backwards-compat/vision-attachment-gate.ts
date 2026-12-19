import { useAssistantSupports } from "@/lib/backwards-compat/utils";

const MIN_VERSION = "0.10.0-dev.202606211252.5cf8576";

/**
 * Returns `true` when the web client should filter image attachments
 * for non-vision models. Active for assistants older than 0.10.0;
 * inactive for 0.10.0+ (including dev pre-releases).
 */
export function useVisionAttachmentGate(): boolean {
  return !useAssistantSupports(MIN_VERSION);
}
