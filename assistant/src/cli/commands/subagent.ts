import type { Command } from "commander";
import { z } from "zod";

import { invokeSubagentCommand } from "../../ipc/subagent-client.js";
import { applyCommandHelp, subcommand } from "../lib/cli-command-help.js";
import { registerCommand } from "../lib/register-command.js";
import { shouldOutputJson, writeError, writeOutput } from "../output.js";
import { subagentHelp } from "./subagent.help.js";

function fail(cmd: Command, message: string) {
  process.exitCode = 1;
  writeError(cmd, message);
}

async function run(cmd: Command, input: Record<string, unknown>) {
  const action = cmd.name() === "list" ? "status" : cmd.name();
  const result = await invokeSubagentCommand(action, input);
  if (result.isError) {
    return fail(cmd, result.content);
  }
  if (action === "read") {
    if (shouldOutputJson(cmd)) {
      writeOutput(cmd, { output: result.content });
    } else {
      console.log(result.content);
    }
    return;
  }
  // The repeat guard and cancellation return guidance instead of a child ID.
  if (action === "spawn" && !result.content.startsWith("{")) {
    return fail(cmd, result.content);
  }
  writeOutput(cmd, JSON.parse(result.content));
}

function child(ref: string) {
  return z.uuid().safeParse(ref).success
    ? { subagent_id: ref }
    : { label: ref };
}

export function registerSubagentCommand(program: Command): void {
  registerCommand(program, {
    name: subagentHelp.name,
    transport: "ipc",
    description: subagentHelp.description,
    build(group) {
      applyCommandHelp(group, subagentHelp);
      subcommand(group, "spawn").action(
        (
          opts: {
            label?: string;
            objective?: string;
            role?: string;
            context?: string;
            fork?: boolean;
            sendResultToUser?: string;
            inferenceProfile?: string;
            outputContract?: string;
            confirmRepeat?: boolean;
          },
          cmd: Command,
        ) => {
          if (!opts.label?.trim() || !opts.objective?.trim()) {
            return fail(cmd, "--label and --objective are required");
          }
          const send = opts.sendResultToUser;
          if (send !== undefined && send !== "true" && send !== "false") {
            return fail(cmd, "--send-result-to-user expects true or false");
          }
          return run(cmd, {
            label: opts.label.trim(),
            objective: opts.objective,
            role: opts.role,
            context: opts.context,
            fork: opts.fork,
            send_result_to_user:
              send === undefined ? undefined : send === "true",
            inference_profile: opts.inferenceProfile,
            output_contract: opts.outputContract,
            confirm_repeat: opts.confirmRepeat,
          });
        },
      );
      subcommand(group, "list").action((_opts, cmd: Command) => run(cmd, {}));
      for (const name of ["status", "abort"]) {
        subcommand(group, name).action((ref: string, _opts, cmd: Command) =>
          run(cmd, child(ref)),
        );
      }
      subcommand(group, "message").action(
        (ref: string, content: string, _opts, cmd: Command) =>
          run(cmd, { ...child(ref), content }),
      );
      subcommand(group, "read").action(
        (ref: string, opts: { lastN?: string }, cmd: Command) => {
          const count =
            opts.lastN === undefined ? undefined : Number(opts.lastN);
          if (
            count !== undefined &&
            (!Number.isSafeInteger(count) || count < 1)
          ) {
            return fail(cmd, "--last-n expects a positive integer");
          }
          return run(cmd, { ...child(ref), last_n: count });
        },
      );
    },
  });
}
