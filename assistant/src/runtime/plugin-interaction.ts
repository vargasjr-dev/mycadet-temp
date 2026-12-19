import { realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { z } from "zod";

import { tryResolveConversationId } from "../cli/utils/conversation-id.js";
import { isPluginDisabled } from "../plugins/disabled-state.js";
import {
  isInsidePluginRoot,
  listInstalledPluginDirs,
} from "../plugins/installed-plugin-dirs.js";
import { getCurrentPluginName } from "../plugins/plugin-execution-context.js";
import { getWorkspacePluginsDir } from "../util/layout.js";
import { readPluginManifest } from "../util/plugin-manifest.js";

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

// argv only. The executable is a basename in the issuing plugin's bin/.
const command = z
  .tuple([
    z
      .string()
      .max(128)
      .regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/),
  ])
  .rest(
    z
      .string()
      .max(4096)
      .refine((arg) => !arg.includes("\0")),
  );
const requestSchema = interactionSchema.safeExtend({
  // The host supplies the owner. Default the resource ID to the request ID.
  resource: z
    .strictObject({
      type: z.string().trim().min(1).max(128),
      id: z.string().trim().min(1).max(256).optional(),
    })
    .optional(),
  accept: action.extend({ command }),
  dismiss: action.extend({ command: command.optional() }),
});

// Earlier development builds persisted hook names. Allow those drafts to
// be dismissed without ever interpreting an old action name as a command.
const legacyAction = action
  .extend({ action: z.string().optional() })
  .transform(({ label }) => ({ label, command: undefined }));
export const storedInteractionSchema = z.object({
  plugin: z.string().min(1),
  // Absent on outstanding requests from before transcript support.
  responseMessageId: z.string().uuid().optional(),
  request: z.union([
    requestSchema,
    interactionSchema.safeExtend({
      resource: z.undefined().optional(),
      accept: legacyAction,
      dismiss: legacyAction,
    }),
  ]),
});
export type StoredInteraction = z.infer<typeof storedInteractionSchema>;
export type InteractionRequest = z.input<typeof requestSchema>;
export type InteractionResult = { requestId: string };
export type InteractionResponseContext = {
  /** Reserved ID of the transcript response, stable across retries. */
  messageId: string;
  requestId: string;
  conversationId: string;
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
    pluginDetails: {
      plugin,
      request: input,
      responseMessageId: crypto.randomUUID(),
    },
  });
  return { requestId };
}

export async function dispatchInteractionResponse(
  requestId: string,
  conversationId: string,
  { plugin, request, responseMessageId }: StoredInteraction,
  text: string | null,
) {
  const argv = text === null ? request.dismiss.command : request.accept.command;
  if (!argv) {
    if (text !== null) {
      throw new Error(
        "This draft predates CLI callbacks. Dismiss and propose it again.",
      );
    }
    return;
  }
  const { resolveConversationPluginScope } =
    await import("../daemon/conversation-plugin-scope.js");
  const scope = resolveConversationPluginScope(conversationId);
  const owner = listInstalledPluginDirs().find(({ name }) => name === plugin);
  if (!owner || isPluginDisabled(plugin) || (scope && !scope.has(plugin))) {
    throw new Error("Interaction plugin unavailable");
  }
  readPluginManifest(owner.dir);
  const bin = join(owner.dir, "bin");
  const [name, ...args] = argv;
  const executable = realpathSync(join(bin, name));
  if (
    !isInsidePluginRoot(bin, owner.dir) ||
    !isInsidePluginRoot(executable, bin) ||
    !statSync(executable).isFile()
  ) {
    throw new Error("Invalid interaction command");
  }

  const messageId = responseMessageId ?? requestId;
  const input: InteractionResponseContext =
    text === null
      ? { requestId, conversationId, messageId, accepted: false }
      : {
          requestId,
          messageId,
          conversationId,
          accepted: true,
          values: { [request.fields[0].name]: text },
        };
  const { buildSanitizedEnv } = await import("../tools/terminal/safe-env.js");
  const child = Bun.spawn([executable, ...args], {
    cwd: owner.dir,
    env: { ...buildSanitizedEnv(), __CONVERSATION_ID: conversationId },
    stdin: Buffer.from(JSON.stringify(input) + "\n"),
    stdout: "ignore",
    stderr: "ignore",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    if ((await child.exited) !== 0) {
      throw new Error("Interaction command failed");
    }
  } finally {
    clearTimeout(timer);
  }
}
