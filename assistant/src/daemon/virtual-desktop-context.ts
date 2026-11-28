import type { ToolContext } from "../tools/types.js";
import type { Conversation } from "./conversation.js";
import {
  resolveTurnClientOs,
  type TurnClientOsSource,
} from "./conversation-client-surface.js";
import { FALLBACK_TURN_TRUST, resolveTrustClass } from "./trust-context.js";
import { turnActorPrincipalId, type TurnActorSource } from "./turn-actor.js";

export type VirtualDesktopSource = TurnClientOsSource &
  TurnActorSource &
  Pick<Conversation, "workingDir" | "conversationId"> &
  Partial<Pick<Conversation, "getTurnOrRestingTrust">>;

export function virtualDesktopContext(
  ctx: VirtualDesktopSource,
  signal?: AbortSignal,
): ToolContext {
  return {
    workingDir: ctx.workingDir,
    conversationId: ctx.conversationId,
    trustClass: resolveTrustClass(
      ctx.getTurnOrRestingTrust?.() ?? FALLBACK_TURN_TRUST,
    ),
    ...resolveTurnClientOs(ctx),
    sourceActorPrincipalId: turnActorPrincipalId(ctx),
    signal,
  };
}
