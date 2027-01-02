import { z } from "zod";

import { validateInputAgainstSchema } from "../skills/validate-input.js";
import { desktopAction } from "./actions.js";

export const hostRequestSchema = z.strictObject({
  target: z.string().min(1),
  action: z.string(),
  input: z.record(z.string(), z.unknown()),
  capture: z.boolean(),
});
const resultSchema = z.object({
  content: z.string(),
  isError: z.boolean(),
  screenshot: z.string().optional(),
});
const bashInput = z.union([
  z.strictObject({ command: z.string().min(1) }),
  z.strictObject({ argv: z.array(z.string()).min(1) }),
]);

export async function invokeClientExec(
  target: string,
  action: string,
  input: Record<string, unknown>,
  capture = false,
) {
  const conversationId = process.env.__CONVERSATION_ID;
  const nonce = process.env.__REVEAL_NONCE;
  if (!conversationId || !nonce) {
    throw new Error("Run clients exec from an active assistant conversation.");
  }
  const failure = (content: string) => ({
    content,
    isError: true,
    screenshot: undefined,
  });
  if ("target" in input || "target_client_id" in input) {
    return failure("Specify the client only once.");
  }
  if (action === "bash") {
    const parsed = bashInput.safeParse(input);
    if (!parsed.success) {
      return failure("Expected a host command.");
    }
    if ("argv" in parsed.data) {
      const { argv } = parsed.data;
      input = {
        command: argv
          .map((s) => "'" + s.replaceAll("'", "'\\''") + "'")
          .join(" "),
        windowsCommand:
          "& " +
          argv.map((s) => "'" + s.replace(/['‘’‚‛]/gu, "$&$&") + "'").join(" "),
      };
    }
  } else {
    const entry = desktopAction(action);
    if (!entry) {
      return failure("Unknown client action.");
    }
    if (action === "observe") {
      input = { ...input, include_screenshot: capture };
    }
    const check = validateInputAgainstSchema(action, input, entry.schema);
    if (!check.ok) {
      return failure(check.errors.join("; "));
    }
  }
  const { reserveReply, pendingReplyTag } =
    await import("../runtime/pending-replies.js");
  const { forwardEventPublishToDaemon } =
    await import("../ipc/events-publish-client.js");
  const pending = reserveReply(
    conversationId,
    action === "bash" ? "host_bash" : "host_cu",
    nonce,
    { target, action, input, capture },
  );
  try {
    await forwardEventPublishToDaemon(
      {
        id: pending.requestId,
        emittedAt: new Date().toISOString(),
        message: { type: "sync_changed", tags: [pendingReplyTag] },
      },
      { processOnly: true },
      { required: true },
    );
  } catch (error) {
    pending.close();
    throw error;
  }
  return resultSchema.parse(await pending.wait());
}
