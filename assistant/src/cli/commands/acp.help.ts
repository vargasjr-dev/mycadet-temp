/** Declarative help for the `assistant acp` command. */

import type { CliCommandHelp } from "../lib/cli-command-help.js";

export const acpHelp: CliCommandHelp = {
  name: "acp",
  description: "Manage ACP coding-agent sessions",
  helpText: `
ACP (Agent Communication Protocol) sessions run external coding agents —
Claude Code, Codex, and any other configured adapter — as subprocesses of
the assistant.

This namespace exposes full lifecycle control over those sessions: spawn a
new agent run, steer an active one with follow-up instructions, cancel or
close it, and inspect or clean up session history.

Spawning requires guardian approval for high-risk operations, matching the
in-assistant acp_spawn tool; a refused model falls back to the agent's own
model with a warning.

Examples:
  $ assistant acp agents
  $ assistant acp spawn claude-code "Fix the failing test in src/foo.ts"
  $ assistant acp sessions --limit 10
  $ assistant acp steer <session-id> "Also update the README"
  $ assistant acp cancel <session-id>
  $ assistant acp clear --completed`,
  subcommands: [
    {
      name: "spawn",
      args: "<agent> <task>",
      description: "Start a new ACP session running an agent on a task",
      options: [
        {
          flags: "--conversation <id>",
          description: "Parent conversation to attach the session to",
        },
        {
          flags: "--cwd <path>",
          description: "Working directory for the agent (defaults to here)",
        },
        {
          flags: "--model <id>",
          description: "Model id or alias to request for the session",
        },
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "sessions",
      description: "List ACP sessions, newest first",
      options: [
        {
          flags: "--limit <n>",
          description:
            "Maximum number of sessions to return (default 50, max 500)",
        },
        {
          flags: "--conversation <id>",
          description: "Filter to sessions attached to this conversation",
        },
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "agents",
      description: "List the ACP agents available to spawn",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "steer",
      args: "<id> <instruction...>",
      description: "Send a steering instruction to an ACP session",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "cancel",
      args: "<id>",
      description: "Cancel an active ACP session",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "close",
      args: "<id>",
      description: "Close a completed ACP session",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "delete",
      args: "<id>",
      description: "Delete a session from history",
      options: [
        {
          flags: "--force",
          description: "Skip the confirmation prompt",
        },
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
    {
      name: "clear",
      description: "Bulk-delete terminal sessions from history",
      options: [
        {
          flags: "--completed",
          description:
            "Required; clears every terminal row (completed/failed/cancelled)",
        },
        {
          flags: "--force",
          description: "Skip the confirmation prompt",
        },
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
    },
  ],
};
