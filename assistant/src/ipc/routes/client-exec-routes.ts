import { z } from "zod";

import { clickWireName, desktopAction } from "../../clients/actions.js";
import { dispatchDesktopAction } from "../../clients/desktop.js";
import { POINT_AT_PROXY_TOOL } from "../../clients/target.js";
import { resolveTurnClientOs } from "../../daemon/conversation-client-surface.js";
import { findConversation } from "../../daemon/conversation-registry.js";
import { supportsVirtualDesktopComputerUse } from "../../desktop/virtual-desktop-feature.js";
import { assistantEventHub } from "../../runtime/assistant-event-hub.js";
import { conversationRevealNonce } from "../../runtime/reveal-nonce.js";
import type { RouteHandlerArgs } from "../../runtime/routes/types.js";
import { validateInputAgainstSchema } from "../../skills/validate-input.js";
import { getToolOwner } from "../../tools/registry.js";
import { CLIENT_EXEC_METHOD } from "../client-exec.js";

const request = z.strictObject({
  conversationId: z.string().min(1),
  nonce: z.string().min(1),
  target: z.string().min(1),
  action: z.string(),
  input: z.record(z.string(), z.unknown()),
  capture: z.boolean(),
});
const failure = (content: string) => ({ content, isError: true });

function shellCommand(args: string[], windows: boolean) {
  // Preserve argv boundaries across the second shell, including quotes.
  if (windows) {
    return (
      "& " +
      args.map((s) => "'" + s.replace(/['‘’‚‛]/gu, "$&$&") + "'").join(" ")
    );
  }
  return args.map((s) => "'" + s.replaceAll("'", "'\\''") + "'").join(" ");
}

const bashInput = z.union([
  z.strictObject({ command: z.string().min(1) }),
  z.strictObject({ argv: z.array(z.string()).min(1) }),
]);

// Only the daemon owns the live proxies and the callbacks for host results.
// Let the proxies publish, correlate replies and cancel outstanding requests.
export const CLIENT_EXEC_METHODS = {
  async [CLIENT_EXEC_METHOD]({ body, abortSignal }: RouteHandlerArgs) {
    const { conversationId, nonce, target, action, input, capture } =
      request.parse(body);
    const conversation = findConversation(conversationId);
    if (
      !conversation ||
      conversationRevealNonce(conversationId) !== nonce ||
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
    const signal = abortSignal
      ? AbortSignal.any([turnSignal, abortSignal])
      : turnSignal;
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
        const parsed = bashInput.safeParse(input);
        if (!parsed.success) {
          return failure("Expected a host command.");
        }
        const command =
          "command" in parsed.data
            ? parsed.data.command
            : shellCommand(parsed.data.argv, client.interfaceId === "windows");
        const { ToolExecutor } = await import("../../tools/executor.js");
        signal.throwIfAborted();
        const result = await new ToolExecutor(conversation.prompter).execute(
          "host_bash",
          { command, target_client_id: client.clientId },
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
    const result = await dispatchDesktopAction(
      conversation,
      name,
      args,
      signal,
    );
    const image = capture
      ? result.contentBlocks?.find((b) => b.type === "image")
      : undefined;
    return {
      content: result.content,
      isError: result.isError,
      screenshot:
        image?.source.type === "base64" ? image.source.data : undefined,
    };
  },
};
