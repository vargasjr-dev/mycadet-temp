import { z } from "zod";

import { resolveTurnClientOs } from "../daemon/conversation-client-surface.js";
import { findConversation } from "../daemon/conversation-registry.js";
import { supportsVirtualDesktopComputerUse } from "../desktop/virtual-desktop-feature.js";
import { assistantEventHub } from "../runtime/assistant-event-hub.js";
import { validateInputAgainstSchema } from "../skills/validate-input.js";
import { getToolOwner } from "../tools/registry.js";
import { clickWireName, desktopAction } from "./actions.js";
import { dispatchDesktopAction } from "./desktop.js";
import { hostRequestSchema } from "./exec.js";
import { POINT_AT_PROXY_TOOL } from "./target.js";

const failure = (content: string) => ({ content, isError: true });

export async function dispatchHostRequest(
  conversationId: string,
  kind: string,
  payload: unknown,
  abortSignal: AbortSignal,
) {
  const { target, action, input, capture } = hostRequestSchema.parse(payload);
  if (kind !== (action === "bash" ? "host_bash" : "host_cu")) {
    return failure("Mismatched request kind.");
  }
  const conversation = findConversation(conversationId);
  if (
    !conversation ||
    conversation.hasNoClient ||
    (conversation.currentTurnIsNonInteractive ?? conversation.headlessLock) ||
    conversation.getTurnTrust()?.trustClass !== "guardian" ||
    conversation.subagentDenySideEffects ||
    conversation.isSubagent ||
    !conversation.allowedToolNames?.has("bash") ||
    conversation.toolsDisabledDepth > 0 ||
    conversation.diskPressureCleanupModeActive ||
    !conversation.abortController
  ) {
    return failure(
      "Client execution requires an active interactive guardian turn.",
    );
  }
  const actor = conversation.getTurnActorPrincipalId();
  const clientContext = resolveTurnClientOs(conversation);
  if (
    !actor ||
    !clientContext.transportInterface ||
    clientContext.transportInterface === "chrome-extension"
  ) {
    return failure("Client execution unavailable for this actor.");
  }
  const turnSignal = conversation.abortController.signal;
  const signal = AbortSignal.any([turnSignal, abortSignal]);
  signal.throwIfAborted();
  const entry = desktopAction(action);
  if (!entry && action !== "bash") {
    return failure("Unknown client action.");
  }
  if ("target" in input || "target_client_id" in input) {
    return failure("Specify the client only once.");
  }
  if (action === "observe") {
    input.include_screenshot = capture;
  }
  if (entry) {
    const check = validateInputAgainstSchema(action, input, entry.schema);
    if (!check.ok) {
      return failure(check.errors.join("; "));
    }
  }
  const annotation = action === "point-at" || action === "clear-marks";
  const capability =
    action === "bash"
      ? "host_bash"
      : annotation
        ? "host_cu_annotate"
        : "host_cu";
  const args = { ...input };
  if (target === "assistant-desktop") {
    if (!entry || !supportsVirtualDesktopComputerUse(entry.wireName)) {
      return failure("Action unavailable on assistant-desktop.");
    }
    args.target = target;
  } else {
    const matches = assistantEventHub
      .listClientsByCapability(capability)
      .filter(
        (c) =>
          c.clientId &&
          c.actorPrincipalId === actor &&
          (target === "default" || target === c.clientId) &&
          (!entry?.platforms.length ||
            entry.platforms.some((os) => os === c.interfaceId)) &&
          (action !== "sequence" ||
            c.capabilities.includes("host_cu_sequence")) &&
          (input.capture_window_id === undefined ||
            c.capabilities.includes("host_cu_window_capture")),
      );
    const client = matches[0];
    if (!client || matches.length !== 1) {
      return failure(
        (client ? "Multiple eligible clients." : "No eligible client.") +
          " Choose an ID from assistant clients list --capability " +
          capability,
      );
    }
    if (action === "bash") {
      // Keep the existing host-shell approval policy until host_bash is retired.
      if (
        !conversation.allowedToolNames.has("host_bash") ||
        getToolOwner("host_bash")?.kind !== "default"
      ) {
        return failure("Host shell unavailable.");
      }
      const { command, windowsCommand } = z
        .strictObject({
          command: z.string().min(1),
          windowsCommand: z.string().min(1).optional(),
        })
        .parse(input);
      const hostCommand =
        client.interfaceId === "windows"
          ? (windowsCommand ?? command)
          : command;
      const { ToolExecutor } = await import("../tools/executor.js");
      signal.throwIfAborted();
      const result = await new ToolExecutor(conversation.prompter).execute(
        "host_bash",
        { command: hostCommand, target_client_id: client.clientId },
        {
          ...clientContext,
          conversationId,
          signal,
          sourceActorPrincipalId: actor,
          workingDir: conversation.workingDir,
          requestId: conversation.currentRequestId,
          trustClass: "guardian",
          isInteractive: true,
          allowedToolNames: conversation.allowedToolNames,
          forcePromptSideEffects: conversation.forcePromptSideEffects,
          taskRunId: conversation.taskRunId,
        },
      );
      return { content: result.content, isError: result.isError };
    }
    args.target_client_id = client.clientId;
    if (!annotation) {
      args.target = "connected-computer";
    }
  }
  if (!entry) {
    return failure("Unknown desktop action.");
  }
  let name = entry.wireName;
  if (action === "click") {
    name = clickWireName(input.click_type);
  }
  if (action === "clear-marks") {
    name = POINT_AT_PROXY_TOOL;
    args.marks = [];
  }
  const result = await dispatchDesktopAction(conversation, name, args, signal);
  const image = capture
    ? result.contentBlocks?.find((b) => b.type === "image")
    : undefined;
  return {
    content: result.content,
    isError: result.isError,
    screenshot: image?.source.type === "base64" ? image.source.data : undefined,
  };
}
