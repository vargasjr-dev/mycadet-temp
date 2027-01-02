import { randomUUID } from "node:crypto";

import type { ToolContext, ToolExecutionResult } from "../types.js";

// Only foreground conversation shells can delegate. Never reconstruct a
// parent, its permissions or billing context from CLI-supplied identifiers.
const calls = new Map<
  string,
  ToolContext & {
    desktopResult: Pick<
      ToolExecutionResult,
      "contentBlocks" | "computerUseToolName"
    >;
  }
>();

export function bindForegroundShell(context: ToolContext) {
  if (!context.subagentOperations?.size && !context.executeClientAction) {
    return;
  }
  const handle = randomUUID();
  const lifetime = new AbortController();
  const signal = context.signal
    ? AbortSignal.any([context.signal, lifetime.signal])
    : lifetime.signal;
  const desktopResult: Pick<
    ToolExecutionResult,
    "contentBlocks" | "computerUseToolName"
  > = {};
  calls.set(handle, { ...context, signal, desktopResult });
  return {
    handle,
    desktopResult,
    close() {
      calls.delete(handle);
      lifetime.abort();
    },
  };
}

export function resolveForegroundShell(handle: string) {
  const context = calls.get(handle);
  return context?.signal?.aborted ? undefined : context;
}
