import { z } from "zod";

import type { RouteHandlerArgs } from "../../runtime/routes/types.js";
import { executeSubagentAbort } from "../../tools/subagent/abort.js";
import { executeSubagentMessage } from "../../tools/subagent/message.js";
import { executeSubagentRead } from "../../tools/subagent/read.js";
import { executeSubagentSpawn } from "../../tools/subagent/spawn.js";
import { executeSubagentStatus } from "../../tools/subagent/status.js";
import { resolveForegroundShell } from "../../tools/terminal/cli-context.js";
import { SUBAGENT_COMMAND_METHOD } from "../subagent-client.js";

const actions = {
  spawn: executeSubagentSpawn,
  status: executeSubagentStatus,
  read: executeSubagentRead,
  message: executeSubagentMessage,
  abort: executeSubagentAbort,
};

const request = z.strictObject({
  handle: z.string(),
  action: z.enum(["spawn", "status", "read", "message", "abort"]),
  input: z.record(z.string(), z.unknown()),
});

export const SUBAGENT_IPC_METHODS = {
  async [SUBAGENT_COMMAND_METHOD]({ body, abortSignal }: RouteHandlerArgs) {
    const { handle, action, input } = request.parse(body);
    const context = resolveForegroundShell(handle);
    if (!context?.subagentOperations?.has(action)) {
      return {
        isError: true,
        content: "Subagent operation unavailable for this turn.",
      };
    }
    const signal =
      abortSignal && context.signal
        ? AbortSignal.any([context.signal, abortSignal])
        : context.signal;
    signal?.throwIfAborted();
    return actions[action](input, { ...context, signal });
  },
};
