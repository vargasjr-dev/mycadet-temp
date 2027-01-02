import { validateInputAgainstSchema } from "../../skills/validate-input.js";
import { RiskLevel } from "../tool-types.js";
import type { Tool } from "../types.js";
import definitions from "./actions.json" with { type: "json" };
import { run as click } from "./computer-use-click.js";
import { run as clear } from "./screen-clear-marks.js";
import { run as pointAt } from "./screen-point-at.js";
import { forwardComputerUseProxyTool } from "./skill-proxy-bridge.js";
import { computerUseExecutionTarget } from "./target.js";

// Looked up by the permission checker and executor, never enumerated as
// model tools. Only the client command dispatcher grants these names.
const actions = new Map<string, Tool>();
for (const entry of definitions.tools) {
  const { name, input_schema } = entry;
  actions.set(name, {
    name,
    input_schema,
    description: entry.description,
    category: entry.category,
    defaultRiskLevel: entry.risk === "low" ? RiskLevel.Low : RiskLevel.Medium,
    executionTarget: "host",
    getExecutionTarget: computerUseExecutionTarget,
    supportedClientOs: entry.supported_client_os?.filter(
      (os) => os === "macos" || os === "windows" || os === "linux",
    ),
    async execute(input, context) {
      const check = validateInputAgainstSchema(name, input, input_schema);
      if (!check.ok) {
        return { content: check.errors.join("; "), isError: true };
      }
      if (name === "computer_use_point_at") {
        return pointAt(input, context);
      }
      if (name === "computer_use_click") {
        return click(input, context);
      }
      if (name === "computer_use_clear_marks") {
        return clear(input, context);
      }
      return forwardComputerUseProxyTool(name, input, context);
    },
  });
}

export const computerActions: ReadonlyMap<string, Tool> = actions;
