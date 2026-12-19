/**
 * `interaction_resolved` SSE event.
 *
 * Broadcast when a pending interaction (confirmation, secret, question,
 * host-proxy request) transitions to a resolved state. Clients use this
 * to drop attention / processing indicators without polling.
 *
 * `state` is the lifecycle outcome:
 *  - `approved` / `rejected` — user-facing confirmation outcome
 *  - `answered` — question / secret responded to
 *  - `cancelled` — runtime-side termination (timeout, abort, dispose,
 *    prompter shutdown)
 *  - `superseded` — invalidated by a newer event (auto-deny on enqueue,
 *    fresh user message arriving while a confirmation was outstanding).
 *
 * `kind` is the interaction category (`"confirmation"`, `"secret"`,
 * `"question"`, `"host_bash"`, …) — kept loose (`string`) on the wire
 * because the daemon emits it directly from the pending-interaction
 * map without enum narrowing. Web-side narrowing happens at the
 * attention-tracking allowlist boundary.
 *
 * Canonical wire-contract source. Daemon code imports the type directly
 * from this file; external consumers import via `@mycadet/assistant-api`.
 */

import { z } from "zod";

/**
 * Interaction kinds that are a prompt posed to the user. The `host_*` kinds
 * are in-flight tool executions proxied to a client, which are the loop
 * waiting on a machine rather than on a person.
 */
const promptKinds = [
  "plugin",
  "confirmation",
  "acp_confirmation",
  "question",
  "secret",
] as const;

export type UserPromptInteractionKind = (typeof promptKinds)[number];
export const USER_PROMPT_INTERACTION_KINDS: ReadonlySet<string> = new Set(
  promptKinds,
);

export const InteractionResolutionStateSchema = z.enum([
  "approved",
  "rejected",
  "answered",
  "cancelled",
  "superseded",
]);

export type InteractionResolutionState = z.infer<
  typeof InteractionResolutionStateSchema
>;

export const InteractionResolvedEventSchema = z.object({
  type: z.literal("interaction_resolved"),
  requestId: z.string(),
  conversationId: z.string(),
  state: InteractionResolutionStateSchema,
  kind: z.string(),
});

export type InteractionResolvedEvent = z.infer<
  typeof InteractionResolvedEventSchema
>;
