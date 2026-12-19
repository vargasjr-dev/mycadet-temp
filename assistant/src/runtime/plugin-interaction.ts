import { relative, sep } from "node:path";

import { z } from "zod";

import { tryResolveConversationId } from "../cli/utils/conversation-id.js";
import { HOOKS } from "../plugin-api/constants.js";
import {
  getCurrentPluginName,
  runInPluginContext,
} from "../plugins/plugin-execution-context.js";
import { getWorkspacePluginsDir } from "../util/layout.js";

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

const actionName = z.string().trim().min(1).max(128);
const requestSchema = interactionSchema.safeExtend({
  accept: action.extend({ action: actionName }),
  dismiss: action.extend({ action: actionName.optional() }),
});

export const storedInteractionSchema = z.object({
  plugin: z.string().min(1),
  request: requestSchema,
});
export type InteractionRequest = z.input<typeof requestSchema>;
export type InteractionResult = { requestId: string };
export type InteractionResponseContext = {
  requestId: string;
  conversationId: string;
  action: string;
} & ({ accepted: true; values: Record<string, string> } | { accepted: false });

// Hooks, tools and routes have an execution context. For standalone binaries
// use the entry point under workspace/plugins/<owner>/bin, never caller input.
function interactionOwner() {
  const current = getCurrentPluginName();
  if (current) {
    return current;
  }
  const [owner, dir, file] = relative(getWorkspacePluginsDir(), Bun.main).split(
    sep,
  );
  if (!owner || owner === ".." || dir !== "bin" || !file) {
    throw new Error(
      "requestInteraction requires a plugin context or plugin binary",
    );
  }
  return owner;
}

/** Queue the draft and return immediately. Only the owner receives the decision. */
export async function requestInteraction(
  request: InteractionRequest,
  options: { conversationId?: string } = {},
): Promise<InteractionResult> {
  const input = requestSchema.parse(request);
  const conversationId = tryResolveConversationId() ?? options.conversationId;
  if (!conversationId) {
    throw new Error("requestInteraction requires a conversation");
  }
  const plugin = interactionOwner();
  const { register } = await import("./pending-interactions.js");
  const requestId = crypto.randomUUID();
  register(requestId, {
    conversationId,
    kind: "plugin",
    pluginDetails: { plugin, request: input },
  });
  return { requestId };
}

export async function dispatchInteractionResponse(
  requestId: string,
  conversationId: string,
  { plugin, request }: z.infer<typeof storedInteractionSchema>,
  text: string | null,
) {
  const action = text === null ? request.dismiss.action : request.accept.action;
  if (!action) {
    return;
  }
  const { getHookEntriesFor } = await import("../hooks/registry.js");
  const entries = await getHookEntriesFor<InteractionResponseContext>(
    HOOKS.INTERACTION_RESPONSE,
    { conversationId },
  );
  const handler = entries.find(
    ({ owner }) => owner.kind === "plugin" && owner.id === plugin,
  );
  if (!handler) {
    throw new Error("Interaction response handler unavailable");
  }
  const context: InteractionResponseContext =
    text === null
      ? { requestId, conversationId, action, accepted: false }
      : {
          requestId,
          conversationId,
          action,
          accepted: true,
          values: { [request.fields[0].name]: text },
        };
  await runInPluginContext(plugin, () => handler.fn(context));
}
