/**
 * `standalone_image_persisted` SSE event.
 *
 * Emitted when a standalone image row lands in a conversation outside of
 * any turn: a photo taken mid-call (`photo`) or an ambient sight frame
 * (`sight_frame`). Both are persisted by the live-voice image pipeline
 * while no turn is running, so no turn machinery announces them.
 *
 * Deliberately NOT a `user_message_echo`. Standalone images are not turns:
 * they have no outbound text, no optimistic send, and no echo semantics.
 * A nonce-less echo would also retire the receiving client's most recent
 * optimistic user send — a photo or frame landing while that client is
 * typing would prematurely confirm a row that has not landed. The echo is
 * reserved for genuine user turns.
 *
 * The event carries no text and renders nothing by itself. Clients learn
 * the row from the refetch triggered by the `sync_changed` invalidation
 * that always accompanies this event from the same persist, and render
 * from the authoritative row (photos as their own turn, sight frames
 * folded into the following user message).
 *
 * This is also the push signal for non-transcript consumers of standalone
 * images. When these frames are reintroduced as agent-loop context, that
 * reads them from a dedicated store — not from the message stream — and
 * subscribes to this event to know when the store has something new.
 *
 * Canonical wire-contract source. Daemon code imports the type directly
 * from this file; external consumers import via `@mycadet/assistant-api`.
 */

import { z } from "zod";

export const StandaloneImagePersistedEventSchema = z
  .object({
    type: z.literal("standalone_image_persisted"),
    conversationId: z.string(),
    /** The persisted row's id. */
    messageId: z.string(),
    kind: z.enum(["photo", "sight_frame"]),
  })
  .strict();

export type StandaloneImagePersistedEvent = z.infer<
  typeof StandaloneImagePersistedEventSchema
>;
