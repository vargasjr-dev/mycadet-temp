import { z } from "zod";

import {
  canUseVirtualDesktop,
  supportsVirtualDesktopComputerUse,
} from "../../desktop/virtual-desktop-feature.js";
import { assistantEventHub } from "../../runtime/assistant-event-hub.js";
import type { RouteHandlerArgs } from "../../runtime/routes/types.js";
import { validateInputAgainstSchema } from "../../skills/validate-input.js";
import { computerActions } from "../../tools/computer-use/actions.js";
import { resolveForegroundShell } from "../../tools/terminal/cli-context.js";
import { CLIENT_EXEC_METHOD, clientActionName } from "../client-exec.js";

const request = z.strictObject({
  handle: z.string(),
  target: z.string().min(1),
  action: z.string(),
  input: z.record(z.string(), z.unknown()),
});
const failure = (content: string) => ({ content, isError: true });

function shellCommand(args: string[], windows: boolean) {
  // Preserve argv boundaries across the second shell, including quotes.
  if (windows) {
    return (
      "& " + args.map((s) => "'" + s.replaceAll("'", "''") + "'").join(" ")
    );
  }
  return args.map((s) => "'" + s.replaceAll("'", "'\\''") + "'").join(" ");
}

const bashInput = z.union([
  z.strictObject({ command: z.string().min(1) }),
  z.strictObject({ argv: z.array(z.string()).min(1) }),
]);

export const CLIENT_EXEC_METHODS = {
  async [CLIENT_EXEC_METHOD]({ body, abortSignal }: RouteHandlerArgs) {
    const { handle, target, action, input } = request.parse(body);
    const context = resolveForegroundShell(handle);
    if (
      !context?.executeClientAction ||
      !context.sourceActorPrincipalId ||
      !context.signal
    ) {
      return failure("Client execution unavailable for this turn.");
    }
    const signal = abortSignal
      ? AbortSignal.any([context.signal, abortSignal])
      : context.signal;
    const name = clientActionName(action);
    const tool = computerActions.get(name);
    if (!tool && name !== "host_bash") {
      return failure("Unknown client action");
    }
    if ("target" in input || "target_client_id" in input) {
      return failure(
        "Supply the client only as the first positional argument.",
      );
    }
    const virtual = target === "assistant-desktop";
    const annotation =
      name === "computer_use_point_at" || name === "computer_use_clear_marks";
    const capability =
      name === "host_bash"
        ? "host_bash"
        : annotation
          ? "host_cu_annotate"
          : "host_cu";
    const args = { ...input };
    if (virtual) {
      if (
        !canUseVirtualDesktop(context) ||
        !supportsVirtualDesktopComputerUse(name)
      ) {
        return failure("Action unavailable on assistant-desktop.");
      }
      args.target = target;
    } else {
      const matches = assistantEventHub
        .listClientsByCapability(capability)
        .filter(
          (c) =>
            c.clientId.length > 0 &&
            c.actorPrincipalId === context.sourceActorPrincipalId &&
            (target === "default" || target === c.clientId) &&
            (!tool?.supportedClientOs ||
              tool.supportedClientOs.some((os) => os === c.interfaceId)) &&
            (name !== "computer_use_sequence" ||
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
      if (name === "host_bash") {
        const parsed = bashInput.parse(input);
        const command =
          "command" in parsed
            ? parsed.command
            : shellCommand(parsed.argv, client.interfaceId === "windows");
        delete args.argv;
        args.command = command;
      }
      if (name !== "computer_use_done" && name !== "computer_use_respond") {
        args.target_client_id = client.clientId;
      }
      if (tool && !annotation) {
        args.target = "connected-computer";
      }
    }
    if (tool) {
      const validated = validateInputAgainstSchema(name, args, {
        ...tool.input_schema,
      });
      if (!validated.ok) {
        return failure(validated.errors.join("; "));
      }
    }
    signal.throwIfAborted();
    const result = await context.executeClientAction(name, args, signal);
    signal.throwIfAborted();
    // Images follow the originating Bash tool result, never stdout or argv.
    if (tool && result.contentBlocks?.length) {
      context.desktopResult.contentBlocks = result.contentBlocks;
      context.desktopResult.computerUseToolName = name;
    }
    return { content: result.content, isError: result.isError };
  },
};
