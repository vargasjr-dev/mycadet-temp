import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import type { Command } from "commander";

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
  const { desktopAction } = await import("../../clients/actions.js");
  const entry = desktopAction(action);
  if (!entry) {
    throw new Error("Unknown action. See assistant clients exec --help.");
  }
  const fields = new Map(Object.entries(entry.schema.properties));
  fields.delete("include_screenshot");
  const options: Record<string, { type: "boolean" | "string" }> = {};
  for (const [key, field] of fields) {
    options[key.replaceAll("_", "-")] = {
      type: field.type === "boolean" ? "boolean" : "string",
    };
  }
  if (!["point-at", "clear-marks", "done", "respond"].includes(action)) {
    options.output = { type: "string" };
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
    .addHelpText("after", () => clientHelp(cmd.args[1]))
    .allowUnknownOption()
    .action(async (target: string, action: string, args: string[]) => {
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.once("SIGINT", interrupt);
      process.once("SIGTERM", interrupt);
      try {
        const input = await actionInput(
          action,
          args,
          process.argv.includes("--"),
        );
        const { output, ...argsForClient } = input;
        const capture = typeof output === "string";
        if (capture && (await Bun.file(output).exists())) {
          throw new Error("Choose a new file for --output.");
        }
        const { invokeClientExec } = await import("../../clients/exec.js");
        const result = await invokeClientExec(
          target,
          action,
          argsForClient,
          capture,
          controller.signal,
        );
        if (result.isError) {
          throw new Error(result.content);
        }
        if (capture) {
          if (!result.screenshot) {
            throw new Error("The client returned no screenshot.");
          }
          await writeFile(output, Buffer.from(result.screenshot, "base64"), {
            flag: "wx",
            mode: 0o600,
          });
        }
        if (shouldOutputJson(cmd)) {
          writeOutput(cmd, { output: result.content });
        } else {
          console.log(result.content);
        }
      } catch (error) {
        process.exitCode = 1;
        writeError(cmd, error instanceof Error ? error.message : String(error));
      } finally {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", interrupt);
      }
    });
}

const examples = new Map([
  ["bash", 'bash "pwd" | bash -- git log --oneline -5'],
  [
    "observe",
    "observe [--full-tree] [--capture-window-id ID] [--output file.jpg]\nWindow capture scopes only this observation.",
  ],
  [
    "click",
    "click (--element-id ID | --x X --y Y) [--click-type single|double|right]",
  ],
  ["type", 'type "Hello"'],
  ["key", 'key "cmd+c"'],
  ["wait", "wait --duration-ms 500"],
  [
    "scroll",
    "scroll --direction down [--amount 1] [--element-id ID | --x X --y Y]",
  ],
  [
    "drag",
    "drag --x X --y Y --to-x X --to-y Y  (or --element-id ID --to-element-id ID)",
  ],
  ["open-app", 'open-app "Calculator"'],
  ["run-applescript", 'run-applescript "get volume settings"'],
  [
    "sequence",
    `sequence --actions '[{"action":"key","key":"enter"}]' (1–10 steps)`,
  ],
  [
    "point-at",
    `point-at --marks '[{"target":"Save","caption":"Click Save"}]' (live screen share)`,
  ],
  ["clear-marks", "clear-marks"],
  ["done", "done [summary]"],
  ["respond", 'respond "answer"'],
]);
function clientHelp(action?: string) {
  const example = action && examples.get(action);
  if (!example) {
    return (
      "\nUse an ID from `assistant clients list`, `default` for the only eligible client, or `assistant-desktop`.\nActions: " +
      [...examples.keys()].join(", ") +
      "\nSee <action> --help."
    );
  }
  const notes = ["\nassistant clients exec <client> " + example];
  if (["click", "drag", "scroll"].includes(action)) {
    notes.push(
      "Prefer fresh element IDs. Scale screenshot pixels to screen points.",
    );
  }
  if (
    ["click", "drag", "scroll", "type", "key", "wait", "sequence"].includes(
      action,
    )
  ) {
    notes.push(
      "On assistant-desktop pass --observation-id from the latest observation.",
    );
  }
  if (
    !["bash", "point-at", "clear-marks", "done", "respond"].includes(action)
  ) {
    notes.push(
      "Save a screenshot with --output <new-file>. Read it with file_read.",
    );
  }
  return notes.join("\n");
}
