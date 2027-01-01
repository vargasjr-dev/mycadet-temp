import { randomUUID } from "node:crypto";

import type { ToolContext } from "../tools/types.js";

// Only foreground conversation shells can delegate. Never reconstruct a
// parent, its permissions or billing context from CLI-supplied identifiers.
const calls = new Map<string, ToolContext>();

export function bindSubagentShell(context: ToolContext) {
  if (!context.subagentOperations?.size) {
    return;
  }
  const handle = randomUUID();
  const lifetime = new AbortController();
  const signal = context.signal
    ? AbortSignal.any([context.signal, lifetime.signal])
    : lifetime.signal;
  calls.set(handle, { ...context, signal });
  return {
    handle,
    close() {
      calls.delete(handle);
      lifetime.abort();
    },
  };
}

export function resolveSubagentShell(handle: string) {
  const context = calls.get(handle);
  return context?.signal?.aborted ? undefined : context;
}
