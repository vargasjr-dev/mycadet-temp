import type { Conversation } from "../daemon/conversation.js";
import { HostCuProxy } from "../daemon/host-cu-proxy.js";
import { resolveHostCuTarget } from "../daemon/host-cu-target.js";
import { turnActorPrincipalId } from "../daemon/turn-actor.js";
import { virtualDesktopContext } from "../daemon/virtual-desktop-context.js";
import { executeDesktopComputerUse } from "../desktop/desktop-computer-use.js";
import { canUseVirtualDesktop } from "../desktop/virtual-desktop-feature.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { formatDesktopAppRequired } from "../tools/capability-offer.js";
import type { ToolExecutionResult } from "../tools/types.js";
import { computerUseTarget, POINT_AT_PROXY_TOOL } from "./target.js";
/**
 * Explain why a `computer_use_*` call cannot be dispatched, after
 * {@link ensureHostCuProxy} has already failed to attach one.
 *
 * "No desktop client connected" is only one of the reasons, and stating it
 * unconditionally contradicts `assistant clients list` whenever a desktop is
 * plainly connected. Only counts are reported — never client ids or actor
 * principals — since this string reaches the model and the transcript.
 */
function describeComputerUseUnavailable(ctx: Conversation): string {
  const capable = assistantEventHub.listClientsByCapability("host_cu");
  if (capable.length === 0) {
    return formatDesktopAppRequired("screen");
  }
  return `Computer use is not available for this conversation — ${capable.length} desktop client(s) advertise host_cu, but none of them can be driven from this conversation's interface (${ctx.transportInterface ?? "unknown"}) as its current user.`;
}

/**
 * Return the conversation's CU proxy, attaching one first when the
 * conversation has none.
 *
 * Host-proxy attachment is decided at turn boundaries — message create and
 * queue drain — and a `computer_use_*` call can arrive well after that
 * decision was made. A conversation whose gate failed at turn start (the
 * desktop had not connected yet, or the actor principal was not yet
 * resolvable) therefore stayed permanently without a CU proxy for the rest
 * of the turn, and every computer-use call reported "no desktop client
 * connected" while `assistant clients list` showed the desktop connected and
 * usable.
 *
 * Re-running the same gate here — `Conversation.ensureHostProxiesForTurn`,
 * the very function both turn-boundary paths call — makes the decision track
 * the live state instead of a stale snapshot. It grants nothing on its own:
 * the gate is unchanged, and every dispatch below still binds to the calling
 * actor through the same-actor checks.
 */
function ensureHostCuProxy(ctx: Conversation): HostCuProxy | undefined {
  if (ctx.hostCuProxy) {
    return ctx.hostCuProxy;
  }
  ctx.ensureHostProxiesForTurn?.(ctx.transportInterface);
  return ctx.hostCuProxy;
}

export async function dispatchDesktopAction(
  ctx: Conversation,
  toolName: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ToolExecutionResult> {
  const desktopContext = virtualDesktopContext(ctx, signal);
  if (
    toolName !== POINT_AT_PROXY_TOOL &&
    computerUseTarget(input, desktopContext) === "assistant-desktop"
  ) {
    if (!canUseVirtualDesktop(desktopContext)) {
      return {
        content:
          "The assistant desktop requires an identified guardian and an enabled cloud-hosted assistant.",
        isError: true,
      };
    }
    if (!ctx.hostCuProxy) {
      ctx.setHostCuProxy(new HostCuProxy());
    }
    return executeDesktopComputerUse(
      toolName,
      input,
      desktopContext,
      ctx.hostCuProxy!,
    );
  }
  const hostCuProxy = ensureHostCuProxy(ctx);
  if (!hostCuProxy || !hostCuProxy.isAvailable()) {
    return {
      content: describeComputerUseUnavailable(ctx),
      isError: true,
    };
  }

  // Terminal tools resolve immediately without a client round-trip
  if (toolName === "computer_use_done" || toolName === "computer_use_respond") {
    const summary =
      typeof input.summary === "string"
        ? input.summary
        : typeof input.answer === "string"
          ? input.answer
          : "Task complete";
    hostCuProxy.endTask(ctx.conversationId);
    return { content: summary, isError: false };
  }

  // Record the action and proxy to the connected desktop client
  const reasoning =
    typeof input.reasoning === "string" ? input.reasoning : undefined;
  let targetClientId: string | undefined =
    typeof input.target_client_id === "string" && input.target_client_id !== ""
      ? input.target_client_id
      : undefined;

  // Validate targetClientId existence, capability, and same-user binding
  // before recordAction so an invalid or cross-user ID does not burn a
  // step or pollute action history. HostBashProxy / HostFileProxy
  // validate at the tool-resolution layer for the same reason. The proxy
  // re-checks same-user (single authoritative gate); using the shared
  // helper keeps log payload and error wording identical at both layers.
  const sourceActorPrincipalId = turnActorPrincipalId(ctx);
  const target = resolveHostCuTarget({
    toolName,
    targetClientId,
    sourceActorPrincipalId,
  });
  if (target.kind === "error") {
    return target.result;
  }
  targetClientId = target.targetClientId;

  // Pointing at the screen is not a computer-use step. It drives nothing
  // and the user does the acting, so counting it against
  // `maxStepsPerSession` would let a long walkthrough exhaust a budget
  // meant for actions and be told to call `computer_use_done`, which has
  // nothing to do with what it was doing.
  if (toolName !== POINT_AT_PROXY_TOOL) {
    hostCuProxy.recordAction(toolName, input, reasoning);
  }
  return hostCuProxy.request(
    toolName,
    input,
    ctx.conversationId,
    hostCuProxy.stepCount,
    reasoning,
    signal,
    targetClientId,
    sourceActorPrincipalId,
  );
}
