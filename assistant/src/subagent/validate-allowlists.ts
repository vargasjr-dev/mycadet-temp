import { SUBAGENT_ROLE_REGISTRY } from "./types.js";

/** A role allowlist entry that has no matching registered tool. */
export interface UnknownAllowlistTool {
  role: string;
  tool: string;
}

/**
 * Pure core: given the set of registered tool names, return every allowlist
 * entry that has no matching registered tool. A role with no allowlist
 * (`allowedTools: undefined`) imposes no filter and contributes nothing.
 * Exported for direct unit testing without standing up the real tool registry.
 */
export function findUnknownAllowlistTools(
  registeredToolNames: ReadonlySet<string>,
): UnknownAllowlistTool[] {
  const unknown: UnknownAllowlistTool[] = [];
  for (const [role, config] of Object.entries(SUBAGENT_ROLE_REGISTRY)) {
    if (!config.allowedTools) {
      continue;
    }
    for (const tool of config.allowedTools) {
      if (!registeredToolNames.has(tool)) {
        unknown.push({ role, tool });
      }
    }
  }
  return unknown;
}
