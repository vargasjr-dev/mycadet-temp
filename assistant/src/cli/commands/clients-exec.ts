import { parseArgs } from "node:util";

import type { Command } from "commander";

import { clientActionName, invokeClientExec } from "../../ipc/client-exec.js";
import { shouldOutputJson, writeError, writeOutput } from "../output.js";

const positionals = new Map([
  ["type", "text"],
  ["key", "key"],
  ["open-app", "app_name"],
  ["run-applescript", "script"],
  ["done", "summary"],
  ["respond", "answer"],
]);

export async function actionInput(
  action: string,
  args: string[],
  literalArgv = false,
): Promise<Record<string, unknown>> {
  if (action === "bash") {
    if (!args.length) {
      throw new Error('Expected bash "command" or bash -- program arg ...');
    }
    return literalArgv || args.length > 1
      ? { argv: args }
      : { command: args[0] };
  }
  const { default: definitions } = await import(
    "../../tools/computer-use/actions.json",
    { with: { type: "json" } }
  );
  const entry = definitions.tools.find(
    (t) => t.name === clientActionName(action),
  );
  if (!entry) {
    throw new Error("Unknown action. See assistant clients exec --help.");
  }
  // Parse only the selected action's fields. Routing belongs to the outer command.
  const fields = new Map(
    Object.entries(entry.input_schema.properties).filter(
      ([key]) => key !== "target" && key !== "target_client_id",
    ),
  );
  const options: Record<string, { type: "boolean" | "string" }> = {};
  for (const [key, field] of fields) {
    options[key.replaceAll("_", "-")] = {
      type: field.type === "boolean" ? "boolean" : "string",
    };
  }
  const parsed = parseArgs({ args, options, allowPositionals: true });
  const input: Record<string, unknown> = {};
  for (const [flag, value] of Object.entries(parsed.values)) {
    const key = flag.replaceAll("-", "_");
    const type = fields.get(key)?.type;
    if (type === "integer" || type === "number") {
      const n = Number(value);
      if (!String(value).trim() || !Number.isFinite(n)) {
        throw new Error("Invalid --" + flag);
      }
      input[key] = n;
    } else if (type === "array") {
      input[key] = JSON.parse(String(value));
    } else {
      input[key] = value;
    }
  }
  const key = positionals.get(action);
  if (parsed.positionals.length) {
    if (!key || parsed.positionals.length !== 1 || key in input) {
      throw new Error("Unexpected action arguments.");
    }
    input[key] = parsed.positionals[0];
  }
  if (action === "done") {
    input.summary ??= "Task complete";
  }
  if (action === "scroll") {
    input.amount ??= 1;
  }
  if (fields.has("reasoning")) {
    input.reasoning ??= "Desktop action: " + action;
  }
  return input;
}

export function registerClientExec(cmd: Command) {
  cmd
    .allowUnknownOption()
    .action(async (target: string, action: string, args: string[]) => {
      try {
        const input = await actionInput(
          action,
          args,
          process.argv.includes("--"),
        );
        const result = await invokeClientExec(target, action, input);
        if (result.isError) {
          throw new Error(result.content);
        }
        if (shouldOutputJson(cmd)) {
          writeOutput(cmd, { output: result.content });
        } else {
          console.log(result.content);
        }
      } catch (error) {
        process.exitCode = 1;
        writeError(cmd, error instanceof Error ? error.message : String(error));
      }
    });
}
