import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { AssistantEvent } from "../api/index.js";
import { supportsVirtualDesktopComputerUse } from "../desktop/virtual-desktop-feature.js";
import { cliIpcCall } from "../ipc/cli-client.js";
import { forwardEventPublishToDaemon } from "../ipc/events-publish-client.js";
import {
  hostShellTimeoutSeconds,
  reserveReply,
} from "../runtime/pending-replies.js";
import type { HostProxyCapability } from "../types/host-capabilities.js";
import { clickWireName, desktopAction } from "./actions.js";
import { POINT_AT_PROXY_TOOL } from "./target.js";

const clients = z.object({
  clients: z.array(
    z.object({
      clientId: z.string().min(1),
      interfaceId: z.string(),
      capabilities: z.array(z.string()),
      actorPrincipalId: z.string().min(1),
      connectionId: z.string().min(1),
    }),
  ),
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

function commandFor(input: unknown, windows: boolean) {
  const parsed = bashInput.parse(input);
  if ("command" in parsed) {
    return parsed.command;
  }
  if (windows) {
    return (
      "& " +
      parsed.argv
        .map((s) => "'" + s.replace(/['‘’‚‛]/gu, "$&$&") + "'")
        .join(" ")
    );
  }
  return parsed.argv
    .map((s) => "'" + s.replaceAll("'", "'\\''") + "'")
    .join(" ");
}

// The marks schema uses required-only oneOf branches. Zod's JSON Schema
// converter needs explicit object shapes to distinguish those branches.
function desktopInput(schema: Record<string, unknown>) {
  return z.fromJSONSchema({ ...schema, additionalProperties: false });
}
const caption = z.string().max(80).optional();
const marks = z.strictObject({
  marks: z
    .array(
      z.union([
        z.strictObject({ target: z.string().min(1).max(120), caption }),
        z.strictObject({
          x: z.number(),
          y: z.number(),
          width: z.number(),
          height: z.number(),
          caption,
        }),
      ]),
    )
    .max(4),
});

async function selectClient(
  target: string,
  capability: HostProxyCapability,
  platforms: readonly string[],
) {
  const response = await cliIpcCall("list_clients", {
    queryParams: { capability },
  });
  if (!response.ok) {
    throw new Error(response.error ?? "Cannot list clients.");
  }
  const matches = clients
    .parse(response.result)
    .clients.filter(
      (c) =>
        (target === "default" || target === c.clientId) &&
        (!platforms.length || platforms.includes(c.interfaceId)) &&
        c.capabilities.includes(capability) &&
        (capability === "host_bash" || c.capabilities.includes("host_cu")),
    );
  if (matches.length !== 1) {
    throw new Error(
      (matches.length ? "Multiple eligible clients." : "No eligible client.") +
        " Choose an ID from assistant clients list --capability " +
        capability,
    );
  }
  return matches[0];
}

export async function invokeClientExec(
  target: string,
  action: string,
  raw: unknown,
  capture = false,
  signal?: AbortSignal,
): Promise<z.infer<typeof resultSchema>> {
  const conversationId = process.env.__CONVERSATION_ID;
  const nonce = process.env.__REVEAL_NONCE;
  if (!conversationId || !nonce) {
    throw new Error("Run clients exec from an active assistant conversation.");
  }
  const entry = desktopAction(action);
  if (!entry && action !== "bash") {
    throw new Error("Unknown client action.");
  }
  const schema = entry
    ? action === "point-at"
      ? marks
      : desktopInput(entry.schema)
    : bashInput;
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return { isError: true, content: parsed.error.message };
  }
  const input = z.record(z.string(), z.unknown()).parse(parsed.data);
  const virtual = target === "assistant-desktop";
  if (
    virtual &&
    (!entry || !supportsVirtualDesktopComputerUse(entry.wireName))
  ) {
    throw new Error("Action unavailable on assistant-desktop.");
  }
  if (!virtual && input.observation_id !== undefined) {
    throw new Error("Observation IDs only apply to assistant-desktop.");
  }
  const capability: HostProxyCapability =
    action === "bash"
      ? "host_bash"
      : action === "point-at" || action === "clear-marks"
        ? "host_cu_annotate"
        : action === "sequence"
          ? "host_cu_sequence"
          : input.capture_window_id !== undefined
            ? "host_cu_window_capture"
            : "host_cu";
  const client = virtual
    ? undefined
    : await selectClient(target, capability, entry?.platforms ?? []);
  const targetClientId = client?.clientId ?? "assistant-desktop";
  const options = {
    targetClientId,
    targetCapability: capability,
    targetActorPrincipalId: client?.actorPrincipalId,
  };
  // Only the message needs conversationId. A live command must not enter
  // the conversation replay buffer and execute again on reconnect.
  const publish = (message: AssistantEvent) =>
    forwardEventPublishToDaemon(
      { id: randomUUID(), emittedAt: new Date().toISOString(), message },
      options,
      { required: true },
    );
  const cancel = (requestId: string) =>
    publish({
      type: action === "bash" ? "host_bash_cancel" : "host_cu_cancel",
      conversationId,
      requestId,
      targetClientId,
    });
  signal?.throwIfAborted();
  const pending = reserveReply(
    conversationId,
    action === "bash" ? "host_bash" : "host_cu",
    nonce,
    client
      ? {
          targetClientId,
          targetActorPrincipalId: client.actorPrincipalId,
          targetConnectionId: client.connectionId,
          windowId:
            typeof input.capture_window_id === "number"
              ? input.capture_window_id
              : undefined,
          capture,
        }
      : { targetClientId: "assistant-desktop", capture },
  );
  const address = {
    conversationId,
    targetClientId,
    requestId: pending.requestId,
  };
  if (!virtual && (action === "done" || action === "respond")) {
    // The native helper restores the pointer on a cancellation with a fresh id.
    try {
      await cancel(pending.requestId);
    } finally {
      pending.close();
    }
    return { content: String(input.summary ?? input.answer), isError: false };
  }
  let sent = false;
  try {
    if (entry) {
      const toolName =
        action === "click"
          ? clickWireName(input.click_type)
          : action === "clear-marks"
            ? POINT_AT_PROXY_TOOL
            : entry.wireName;
      delete input.include_screenshot;
      if (action === "clear-marks") {
        input.marks = [];
      }
      if (
        action === "observe" &&
        !capture &&
        !virtual &&
        input.capture_window_id === undefined
      ) {
        input.includeScreenshot = false;
      }
      await publish({
        type: "host_cu_request",
        ...address,
        toolName,
        input,
        stepNumber: 1,
        reasoning:
          typeof input.reasoning === "string" ? input.reasoning : undefined,
      });
    } else {
      await publish({
        type: "host_bash_request",
        ...address,
        command: commandFor(input, client?.interfaceId === "windows"),
        timeout_seconds: hostShellTimeoutSeconds,
      });
    }
    sent = true;
    const result = resultSchema.parse(await pending.wait(signal));
    if (!capture) {
      delete result.screenshot;
    }
    return result;
  } catch (error) {
    pending.close();
    if (sent && !virtual) {
      await cancel(pending.requestId).catch(() => {});
    }
    throw error;
  }
}
