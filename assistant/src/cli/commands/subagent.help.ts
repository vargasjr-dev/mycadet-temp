import type { CliCommandHelp } from "../lib/cli-command-help.js";

const json = { flags: "--json", description: "Print compact JSON" };
export const subagentHelp: CliCommandHelp = {
  name: "subagent",
  description: "Delegate work to native background agents in this conversation",
  helpText: `
Run from the assistant's foreground bash tool. Children run asynchronously.
Use a UUID or the most recent matching label in this conversation.
Completion is reported automatically. Do not poll.

  $ assistant subagent spawn --label audit --role researcher --objective "Review the diff"
  $ assistant subagent read audit --last-n 1`,
  subcommands: [
    {
      name: "spawn",
      description: "Start a child and return its ID immediately",
      options: [
        { flags: "--label <name>", description: "Short name (required)" },
        {
          flags: "--objective <task>",
          description: "Task to complete (required)",
        },
        {
          flags: "--role <role>",
          description:
            "researcher (read-only) or builder (default, can make changes)",
        },
        {
          flags: "--context <text>",
          description: "Additional context for an independent task",
        },
        {
          flags: "--fork",
          description: "Inherit parent conversation history and prompt",
        },
        {
          flags: "--send-result-to-user <boolean>",
          description:
            "Show the result to the user (default true, false for forks)",
        },
        {
          flags: "--inference-profile <key>",
          description: "Select a configured inference profile",
        },
        {
          flags: "--output-contract <contract>",
          description: "report, verdict (researcher), or artifact (builder)",
        },
        {
          flags: "--confirm-repeat",
          description: "Explicitly repeat a previously flagged objective",
        },
        json,
      ],
    },
    {
      name: "list",
      description: "List active and recent children",
      options: [json],
    },
    {
      name: "status",
      args: "<ref>",
      description: "Show status and usage",
      options: [json],
    },
    {
      name: "read",
      args: "<ref>",
      description: "Read the child's output and tool statistics",
      options: [
        {
          flags: "--last-n <count>",
          description: "Return only the last N assistant messages",
        },
        json,
      ],
    },
    {
      name: "message",
      args: "<ref> <text>",
      description: "Send follow-up guidance",
      options: [json],
    },
    {
      name: "abort",
      args: "<ref>",
      description: "Stop a running child",
      options: [json],
    },
  ],
};
