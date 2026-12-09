/** Declarative help for the `assistant calls` command. */

import type { CliCommandHelp } from "../lib/cli-command-help.js";

export const callsHelp: CliCommandHelp = {
  name: "calls",
  description: "Start and track outbound phone calls",
  helpText: `
Outbound AI voice calls. A call is a session: the assistant places a call to
a phone number, works the given task conversationally, and reports back.
Call setup is asynchronous — start returns once the dial begins, not when
the conversation ends.

Calls must be enabled in configuration (calls.enabled). Starting a call
requires a conversation id to associate the session with.

Examples:
  $ assistant calls start +15551234567 --task "Confirm tomorrow's reservation" --conversation <id>
  $ assistant calls status <call-session-id>
  $ assistant calls cancel <call-session-id> --reason "Wrong number"`,
  subcommands: [
    {
      name: "start",
      args: "<phone_number>",
      description:
        "Place an outbound call. Setup is asynchronous; dial begins immediately",
      options: [
        {
          flags: "--task <text>",
          description: "What the call should accomplish",
        },
        {
          flags: "--context <text>",
          description: "Additional context for the call",
        },
        {
          flags: "--from <mode>",
          description: "Caller identity: assistant_number or user_number",
        },
        {
          flags: "--conversation <id>",
          description: "Conversation to associate the call with",
        },
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  phone_number   Destination number (E.164 or anything parseable).

Setup runs asynchronously and rechecks before dialing, so a stopped command
never places the call. The call session lands in the given conversation.

Examples:
  $ assistant calls start +15551234567 --task "Confirm the reservation" --conversation <id>
  $ assistant calls start +15551234567 --task "Check the order" --from user_number --json`,
    },
    {
      name: "status",
      args: "<call_session_id>",
      description: "Show a call session's status and details",
      options: [
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  call_session_id   The call session id printed by 'assistant calls start'.

Shows status, participants, duration, task, the last error if any, and any
pending question the caller is waiting on.

Examples:
  $ assistant calls status call-abc123
  $ assistant calls status call-abc123 --json`,
    },
    {
      name: "cancel",
      args: "<call_session_id>",
      description: "Cancel an active or pending call",
      options: [
        { flags: "--reason <text>", description: "Why the call is cancelled" },
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  call_session_id   The call session id printed by 'assistant calls start'.

Examples:
  $ assistant calls cancel call-abc123 --reason "Wrong number"
  $ assistant calls cancel call-abc123 --json`,
    },
  ],
};
