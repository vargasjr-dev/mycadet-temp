/**
 * Trust context resolved during inbound message processing.
 *
 * Extracted from conversation-runtime-assembly.ts to break circular
 * imports (memory/conversation-crud → daemon/conversation-runtime-assembly).
 */

import { TrustClass } from "@mycadet/gateway-client";

import { canSeePersonalMemory } from "../runtime/effective-capabilities.js";
import type { TrustContext } from "./trust-context-types.js";

/**
 * Trust context used by internal background jobs (memory consolidation,
 * scheduled tasks) when invoking the agent loop without
 * an inbound actor identity. The assistant is the guardian over its own
 * internal state, so self-maintenance flows clear the side-effect
 * approval gate. Inbound message conversations derive trust per-actor from
 * the gateway-stamped verdict (`trustContextFromVerdict()`) and must not
 * use this constant.
 */
export const INTERNAL_GUARDIAN_TRUST_CONTEXT = {
  sourceChannel: "cadet",
  trustClass: "guardian",
} as const satisfies TrustContext;

/**
 * Synthetic fallback trust context used when a pipeline fires before the
 * per-turn trust snapshot has been captured (e.g. fresh conversations before
 * the trust resolver runs, heartbeat turns that never bind an actor, or
 * non-turn invocations like `Conversation.forceCompact`). We bias to
 * `unknown` rather than `guardian` so a missing snapshot cannot accidentally
 * grant elevated trust to a custom plugin reading `ctx.trust`.
 */
export const FALLBACK_TURN_TRUST: TrustContext = {
  sourceChannel: "cadet",
  trustClass: "unknown",
};

/**
 * Resolve the effective trust class for an actor.
 */
export function resolveTrustClass(
  trustContext: TrustContext | undefined,
): TrustClass {
  return trustContext?.trustClass ?? "unknown";
}

/**
 * Whether personal-memory content may be surfaced for the actor described by
 * `trustContext`: the gate admits guardian-class actors and internal/local
 * flows (including turns with no trust context), and blocks remote untrusted
 * actors.
 *
 * This is THE personal-memory trust gate. Every surface that exposes private
 * user content — the v2 dynamic/static `<memory>` layers, PKB context, NOW.md,
 * memory-v3 sections/pointer, and the `loadFromDb` rehydration of persisted
 * memory blocks — must call this one helper so the exposure rule cannot drift
 * between copies.
 *
 * The trust-context binding lives here; the policy itself is
 * {@link canSeePersonalMemory}, alongside the other capability-plus-context
 * compositions.
 */
export function isPersonalMemoryAllowed(
  trustContext: TrustContext | undefined,
): boolean {
  return canSeePersonalMemory({
    trustClass: resolveTrustClass(trustContext),
  });
}
