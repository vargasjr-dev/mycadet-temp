import { ChatMarkdownMessage } from "@/domains/chat/components/chat-markdown-message";
import type { DisplayMessage } from "@/domains/chat/types/types";

export function SystemCardRow({
  message,
  text: supplied,
  assistantId,
}: {
  message?: DisplayMessage;
  text?: string;
  /**
   * Assistant that owns this transcript. Threaded to the markdown so a
   * workspace file the card names (a summary written to disk, a cleaned-up
   * path) resolves against the right workspace.
   */
  assistantId?: string | null;
}) {
  const blockText = (message?.contentBlocks ?? [])
    .flatMap((b) =>
      b.type === "text" || b.type === "system_card" ? [b.text] : [],
    )
    .join("\n")
    .trim();
  const text =
    supplied || blockText || (message?.textSegments ?? []).join("\n").trim();
  if (!text) {
    return null;
  }
  return (
    <div data-testid="system-card-row" className="flex justify-center">
      <div className="max-w-full rounded-[var(--radius-lg)] bg-[var(--surface-overlay)] px-4 py-3 text-body-small-default text-[var(--content-secondary)]">
        <ChatMarkdownMessage
          content={text}
          hardLineBreaks
          assistantId={assistantId}
        />
      </div>
    </div>
  );
}
