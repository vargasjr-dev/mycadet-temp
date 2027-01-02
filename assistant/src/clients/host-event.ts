import type {
  HostBashRequestEvent,
  HostCuCancelEvent,
  HostCuRequestEvent,
} from "../api/index.js";
import { findConversation } from "../daemon/conversation-registry.js";
import { HostCuProxy } from "../daemon/host-cu-proxy.js";
import { supportsVirtualDesktopComputerUse } from "../desktop/virtual-desktop-feature.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import type { AssistantEventPublishOptions } from "../runtime/assistant-event-publish-options.js";
import { pendingHostReply } from "../runtime/pending-replies.js";
import { getLogger } from "../util/logger.js";
import { dispatchDesktopAction } from "./desktop.js";
import { POINT_AT_PROXY_TOOL } from "./target.js";

// The event already contains the complete command. Only the local virtual
// desktop consumes it here, since its one-use observation lease is in-process.
export function prepareHostEvent(
  message: HostBashRequestEvent | HostCuRequestEvent | HostCuCancelEvent,
  options?: AssistantEventPublishOptions,
) {
  const request = pendingHostReply(message.requestId);
  if (!request) {
    if (message.targetClientId === "assistant-desktop") {
      throw new Error("Missing desktop request.");
    }
    return false;
  }
  const conv = findConversation(message.conversationId);
  if (
    !conv ||
    conv.getTurnTrust()?.trustClass !== "guardian" ||
    !conv.abortController ||
    conv.hasNoClient ||
    conv.isSubagent ||
    conv.subagentDenySideEffects ||
    !conv.allowedToolNames?.has("bash") ||
    conv.toolsDisabledDepth > 0 ||
    conv.diskPressureCleanupModeActive
  ) {
    throw new Error("Client execution requires an active guardian turn.");
  }
  const signal = conv.abortController.signal;
  signal.throwIfAborted();
  if (
    request.conversationId !== message.conversationId ||
    request.targetClientId !== message.targetClientId ||
    options?.targetClientId !== message.targetClientId ||
    (message.type === "host_cu_cancel"
      ? request.kind !== "host_cu"
      : message.type !== request.kind + "_request")
  ) {
    throw new Error("Mismatched host request.");
  }
  if (!request.targetConnectionId) {
    if (
      message.type !== "host_cu_request" ||
      !supportsVirtualDesktopComputerUse(message.toolName)
    ) {
      throw new Error("Unsupported local desktop action.");
    }
    void dispatchDesktopAction(
      conv,
      message.toolName,
      { ...message.input, target: "assistant-desktop" },
      signal,
    )
      .then(
        (result) => {
          const image = result.contentBlocks?.find((b) => b.type === "image");
          request.finish({
            content: result.content,
            isError: result.isError,
            screenshot:
              request.capture && image?.source.type === "base64"
                ? image.source.data
                : undefined,
          });
        },
        (err: unknown) =>
          request.finish({
            content:
              err instanceof Error ? err.message : "Desktop action failed.",
            isError: true,
          }),
      )
      .catch((err) =>
        getLogger("virtual-desktop").warn(
          { err },
          "Failed to deliver desktop reply",
        ),
      );
    return true;
  }
  if (
    request.targetActorPrincipalId !== conv.getTurnActorPrincipalId() ||
    options?.targetActorPrincipalId !== request.targetActorPrincipalId ||
    !assistantEventHub.hasActiveClientConnection(
      request.targetConnectionId,
      request.targetClientId,
    )
  ) {
    throw new Error("The selected client is no longer connected to this user.");
  }
  if (message.type === "host_cu_cancel") {
    conv.hostCuProxy?.reset();
  }
  if (
    message.type === "host_cu_request" &&
    message.toolName !== POINT_AT_PROXY_TOOL
  ) {
    const proxy = conv.hostCuProxy ?? new HostCuProxy();
    if (!conv.hostCuProxy) {
      conv.setHostCuProxy(proxy);
    }
    if (proxy.stepCount >= proxy.maxSteps) {
      throw new Error(
        "Step limit exceeded. Run assistant clients exec <client> done to finish.",
      );
    }
    proxy.recordAction(message.toolName, message.input, message.reasoning);
    message.stepNumber = proxy.stepCount;
  }
  return false;
}
