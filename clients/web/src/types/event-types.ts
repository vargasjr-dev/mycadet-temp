/**
 * SSE event type definitions for the assistant event stream.
 *
 * Contains all SSE event interfaces, the discriminated `AssistantEvent` union,
 * and supporting types consumed by the event bus, event parser, and stream
 * handler modules. These are cross-domain shared types — the event bus store
 * and multiple domains subscribe to these events.
 *
 * Every wire event is covered by `APIAssistantEvent` (the inferred union
 * from `@mycadet/assistant-api`); each new schema added there appears in
 * `AssistantEvent` automatically. `UnknownEvent` is the client-only
 * fallback the parser emits for any payload the canonical union doesn't
 * recognise.
 */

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
