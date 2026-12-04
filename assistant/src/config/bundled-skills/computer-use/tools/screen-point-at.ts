/**
 * Point at things on the surface a call is being shown.
 *
 * The model-facing name matches the wire name: `surfaceProxyResolver` routes
 * the `computer_use_` prefix to the connected desktop client, and the client
 * answers this one in its own main process because the marks are drawn on a
 * window it owns.
 */

import { forwardComputerUseProxyTool } from "../../../../tools/computer-use/skill-proxy-bridge.js";
import type {
  ToolContext,
  ToolExecutionResult,
} from "../../../../tools/types.js";

export async function run(
  input: Record<string, unknown>,
  context: ToolContext,
): Promise<ToolExecutionResult> {
  return forwardComputerUseProxyTool("computer_use_point_at", input, context);
}
