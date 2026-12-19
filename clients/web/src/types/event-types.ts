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

export type UserFacingInteractionKind =
  | "plugin"
  | "confirmation"
  | "secret"
  | "question"
  | "acp_confirmation";
/**
 * Allowlist of interaction kinds that signal the daemon has handed control
 * back to a person (vs intermediate host-proxy tool steps). Attention
 * tracking uses this to decide whether to clear processing/attention state
 * on `interaction_resolved`.
 */
export const USER_FACING_INTERACTION_KINDS: ReadonlySet<string> =
  new Set<UserFacingInteractionKind>([
    "plugin",
    "confirmation",
    "secret",
    "question",
    "acp_confirmation",
  ]);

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
