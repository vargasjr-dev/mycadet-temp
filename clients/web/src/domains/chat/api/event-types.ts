/**
 * Chat-domain data models for messages, tool calls, and interaction responses.
 *
 * SSE event types live in `@/types/event-types` (cross-domain shared).
 * This file retains chat-specific data shapes consumed by the transcript,
 * composer, and interaction-handler modules within the chat domain.
 */

import type {
  ConversationMessageToolCall,
  QuestionEntry,
  QuestionRequestEvent,
} from "@mycadet/assistant-api";

export interface ChatMessageToolCall extends ConversationMessageToolCall {
  id: string;
  /**
   * Live, incremental tool output accumulated from `tool_output_chunk` events
   * while the call is running (e.g. foreground bash stdout/stderr). Web-local
   * and live-only: it is never part of the wire schema or re-ingested history,
   * is bounded to a tail (see `appendToolOutputChunk`), and is cleared once the
   * final `result` arrives via `applyToolResult`. The drawer renders it as a
   * streaming preview; the complete output still arrives once in `result`.
   */
  streamedOutput?: string;
}

// ---------------------------------------------------------------------------
// Interaction response types
// ---------------------------------------------------------------------------

export type QuestionResponseEntry =
  | { questionId: string; kind: "option"; optionId: string }
  | { questionId: string; kind: "free_text"; text: string }
  | { questionId: string; kind: "skip" };

export type QuestionSubmission =
  | { kind: "submit"; responses: QuestionResponseEntry[] }
  | { kind: "close" };

/**
 * Normalizes a `question_request` SSE event into the batched `QuestionEntry[]`
 * shape. Handles both the new batched format (daemon >= v0.9) and the legacy
 * single-question flat format from older daemons.
 */
export function normalizeQuestionRequest(
  event: QuestionRequestEvent,
): QuestionEntry[] {
  if (event.questions && event.questions.length > 0) {
    return event.questions.map((entry, i) => ({
      id:
        typeof entry.id === "string" && entry.id.trim() !== ""
          ? entry.id
          : `q${i + 1}`,
      question: entry.question ?? "",
      description: entry.description,
      options: Array.isArray(entry.options) ? entry.options : [],
      freeTextPlaceholder: entry.freeTextPlaceholder,
      ...(entry.presentation ? { presentation: entry.presentation } : {}),
    }));
  }
  const hasLegacyFields =
    event.question !== undefined ||
    event.options !== undefined ||
    event.description !== undefined ||
    event.freeTextPlaceholder !== undefined;
  if (hasLegacyFields) {
    return [
      {
        id: "q1",
        question: event.question ?? "",
        description: event.description,
        options: Array.isArray(event.options) ? event.options : [],
        freeTextPlaceholder: event.freeTextPlaceholder,
      },
    ];
  }
  return [];
}
