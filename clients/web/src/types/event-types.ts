import type { AssistantEvent as APIAssistantEvent } from "@mycadet/assistant-api";

// ---------------------------------------------------------------------------
// SSE event interfaces
// ---------------------------------------------------------------------------

/** Valid decisions accepted by the assistant runtime's POST /v1/confirm endpoint. */
export type ConfirmationDecision = "allow" | "deny";

export interface UnknownEvent {
  type: "unknown";
  rawType: string;
  data: Record<string, unknown>;
  conversationId?: string;
}

// ---------------------------------------------------------------------------
// AssistantEvent union
// ---------------------------------------------------------------------------

/**
 * Every event the chat SSE stream might emit. All wire events are
 * covered by `APIAssistantEvent` (the inferred union from
 * `@mycadet/assistant-api`); each new schema added there appears here
 * automatically. `UnknownEvent` is the client-only fallback for any
 * payload the canonical union doesn't recognise.
 */
export type AssistantEvent = APIAssistantEvent | UnknownEvent;
