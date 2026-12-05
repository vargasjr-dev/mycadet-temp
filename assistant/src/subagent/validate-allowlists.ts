/**
 * A role allowlist (`SUBAGENT_ROLE_REGISTRY[role].allowedTools` in ./types.ts)
 * is a list of plain tool-name strings matched against the live tool set by
 * string equality, so a tool renamed in the registry without updating the
 * allowlist silently loses access. The pure finder here lets a test surface
 * that drift.
 */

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
