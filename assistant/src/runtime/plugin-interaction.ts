import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import { tryResolveConversationId } from "../cli/utils/conversation-id.js";

const action = z.strictObject({ label: z.string().trim().min(1).max(64) });
export const interactionSchema = z
  .strictObject({
    title: z.string().trim().min(1).max(240),
    fields: z.tuple([
      z.strictObject({
        type: z.literal("textarea"),
        name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
        value: z.string().trim().min(1).max(4096),
      }),
    ]),
    accept: action,
    dismiss: action,
  })
  .refine(
    (input) => input.accept.label !== input.dismiss.label,
    "Use distinct action labels",
  );

export type InteractionRequest = z.input<typeof interactionSchema>;
export type InteractionResult =
  | { accepted: true; values: Record<string, string> }
  | { accepted: false };

/** The request belongs to the conversation that invoked the plugin. */
export async function requestInteraction(
  request: InteractionRequest,
  options: {
    conversationId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<InteractionResult> {
  const input = interactionSchema.parse(request);
  if (options.signal?.aborted) {
    return { accepted: false };
  }
  const conversationId = tryResolveConversationId() ?? options.conversationId;
  if (!conversationId) {
    throw new Error("requestInteraction requires a conversation");
  }
  const timeout = z
    .number()
    .int()
    .positive()
    .max(1800000)
    .parse(options.timeoutMs ?? 120000);
  const { register } = await import("./pending-interactions.js");
  const { readPluginAnswer, forgetPending } =
    await import("./pending-store.js");
  const requestId = crypto.randomUUID();
  const expiresAt = Date.now() + timeout;
  register(requestId, {
    conversationId,
    kind: "plugin",
    pluginDetails: { request: input, expiresAt },
  });
  try {
    while (!options.signal?.aborted) {
      const row = readPluginAnswer(requestId);
      if (!row) {
        break;
      }
      if (row.answer !== null) {
        const text = z
          .string()
          .trim()
          .min(1)
          .max(4096)
          .nullable()
          .parse(JSON.parse(row.answer));
        if (text === null) {
          break;
        }
        return { accepted: true, values: { [input.fields[0].name]: text } };
      }
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) {
        break;
      }
      await delay(Math.min(remaining, 150));
    }
    return { accepted: false };
  } finally {
    forgetPending(requestId);
  }
}
