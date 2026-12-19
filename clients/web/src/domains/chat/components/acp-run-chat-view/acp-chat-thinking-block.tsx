import { Brain, ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";

import { ChatMarkdownMessage } from "@/domains/chat/components/chat-markdown-message";
import { ThreeDotIndicator } from "@/domains/chat/components/tool-progress-card/three-dot-indicator";

export interface AcpChatThinkingBlockProps {
  /** Markdown body of the reasoning trace. */
  content: string;
  /** When false the block is still streaming; auto-expands and shows an indicator. */
  isComplete: boolean;
  /**
   * Assistant that owns the run's parent conversation. Lets workspace file
   * references in the reasoning resolve against its workspace instead of
   * degrading to an inert file card.
   */
  assistantId?: string | null;
}

export function AcpChatThinkingBlock({
  content,
  isComplete,
  assistantId,
}: AcpChatThinkingBlockProps) {
  const [override, setOverride] = useState<boolean | null>(null);
  const expanded = override ?? !isComplete;
  const hasContent = content.trim().length > 0;

  const label = isComplete ? "Thought process" : "Thinking";
  // While live, the pulsing progress dots stand in for the Brain glyph and lead
  // the label; once complete the static Brain returns. (Brain + a trailing
  // indicator at the same time read as redundant.)
  const leadingGlyph = isComplete ? (
    <Brain aria-hidden className="h-3.5 w-3.5 shrink-0" />
  ) : (
    <ThreeDotIndicator
      dotSize={5}
      className="shrink-0"
      data-testid="acp-chat-thinking-streaming"
    />
  );

  // No reasoning text: a static indicator, not an expandable accordion.
  if (!hasContent) {
    return (
      <div data-testid="acp-chat-thinking-block" className="w-full">
        <div className="flex w-full items-center gap-1.5 text-body-small-default text-[var(--content-tertiary)]">
          {leadingGlyph}
          <span>{label}</span>
        </div>
      </div>
    );
  }

  return (
    <div data-testid="acp-chat-thinking-block" className="w-full">
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setOverride(!expanded)}
        data-testid="acp-chat-thinking-toggle"
        className="flex w-full items-center gap-1.5 text-body-small-default text-[var(--content-tertiary)] transition-colors hover:text-[var(--content-secondary)]"
      >
        {expanded ? (
          <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0" />
        )}
        {leadingGlyph}
        <span>{label}</span>
      </button>

      {expanded && (
        <div
          data-testid="acp-chat-thinking-body"
          className="mt-1.5 border-l-2 border-[var(--border-base)] pl-3 text-body-small-default text-[var(--content-tertiary)]"
        >
          <ChatMarkdownMessage content={content} assistantId={assistantId} />
        </div>
      )}
    </div>
  );
}
