/** Declarative help for the `assistant conversations` command. */

import type { CliCommandHelp } from "../lib/cli-command-help.js";

export const conversationsHelp: CliCommandHelp = {
  name: "conversations",
  description: "Manage conversations",
  helpText: `
Conversations with the assistant. Each conversation has a unique ID and a
title. Listing and queuing retries use the local database. The assistant must
be running to process queued retries.

Examples:
  $ assistant conversations list
  $ assistant conversations search "project planning"
  $ assistant conversations new "Project planning"
  $ assistant conversations export
  $ assistant conversations clear`,
  subcommands: [
    {
      name: "groups",
      args: "<list|create|move>",
      description: "List, create, and file conversations into sidebar groups",
      helpText: `
Manage the sidebar's conversation groups. Groups have a name and an id; names
are matched case-insensitively. Built-in system groups: pinned, all (Recents),
scheduled, background — they cannot be created or deleted.`,
      subcommands: [
        {
          name: "list",
          description: "List conversation groups",
          helpText: `
Lists every conversation group — system groups first, then custom ones.

Examples:
  $ assistant conversations groups list`,
        },
        {
          name: "create",
          args: "<name>",
          description: "Create a sidebar group",
          options: [
            {
              flags: "--icon <icon>",
              description: "Icon name for the sidebar",
            },
          ],
          helpText: `
Creates a custom conversation group. A case-insensitive name match reuses the
existing group instead of creating a duplicate; system groups cannot be recreated.

Examples:
  $ assistant conversations groups create "Work"
  $ assistant conversations groups create "Travel" --icon plane`,
        },
        {
          name: "move",
          args: "<group>",
          description: "File a conversation into a group",
          options: [
            {
              flags: "--conversation <id>",
              description: "Conversation to move (default: current)",
            },
          ],
          helpText: `
Files a conversation into a group, resolving the group by name
(case-insensitive) or id. Defaults to the current conversation
($__CONVERSATION_ID). Moving into pinned pins the conversation;
scheduled and background demote it out of the Recents listing.

Examples:
  $ assistant conversations groups move Work
  $ assistant conversations groups move Work --conversation abc123`,
        },
      ],
    },
    {
      name: "abort",
      args: "<conversationId>",
      description: "Stop a conversation's current generation and tools",
      options: [{ flags: "--json", description: "Output result as JSON" }],
      helpText: `
Stops the current response, foreground and background tools, and child agents.
Preserves the conversation and its messages. Future messages can start a new turn.
Pass a conversation ID or unique prefix from 'assistant conversations list'.

Examples:
  $ assistant conversations abort abc123
  $ assistant conversations abort abc123 --json`,
    },
    {
      name: "import",
      description: "Import conversations from a standard JSON format",
      options: [
        {
          flags: "--file <path>",
          description: "Read JSON from file instead of stdin",
        },
        {
          flags: "--json",
          description: "Output result as machine-readable JSON",
        },
      ],
      helpText: `
Imports conversations into the assistant from a standard JSON format.
Reads from stdin by default, or from a file with --file.

The input JSON must have the shape:
  { "conversations": [{ "title": "...", "messages": [...] }] }

Each conversation may include:
  sourceKey         External key for dedup (e.g. "chatgpt:abc123")
  createdAt         Unix epoch milliseconds for the conversation
  updatedAt         Unix epoch milliseconds for the conversation
  messages[].role   "user" or "assistant"
  messages[].content  String or array of {type, text} content blocks
  messages[].createdAt  Unix epoch milliseconds for the message

Messages are indexed for memory search after import. Re-importing with
the same sourceKey will skip already-imported conversations.

Examples:
  $ bun run scripts/parse-export.ts --file export.zip | assistant conversations import --json
  $ assistant conversations import --file import.json --json
  $ cat data.json | assistant conversations import`,
    },
    {
      name: "defer",
      args: "[conversationId]",
      description: "Create a deferred wake for a conversation",
      options: [
        {
          flags: "--in <duration>",
          description: "Delay before firing (e.g. 60, 60s, 5m, 1h)",
        },
        {
          flags: "--at <iso8601>",
          description: "Absolute ISO 8601 fire time",
        },
        {
          flags: "--hint <text>",
          description: "Hint message for the wake",
        },
        {
          flags: "--name <text>",
          description: "Name for the deferred wake",
          defaultValue: "Deferred wake",
        },
        {
          flags: "--json",
          description: "Output result as JSON",
        },
      ],
      helpText: `
Create a deferred wake that fires after a delay or at a specific time.
The conversation ID is resolved from the positional argument, the
$__SKILL_CONTEXT_JSON env var, or $__CONVERSATION_ID.

Requires the assistant to be running. Communicates via IPC socket.

Examples:
  $ assistant conversations defer --in 60 --hint "check progress"
  $ assistant conversations defer conv-123 --in 5m --hint "follow up"
  $ assistant conversations defer --at 2026-04-23T15:00:00Z --hint "meeting time"
  $ assistant conversations defer --in 1h30m --hint "remind me" --json`,
      subcommands: [
        {
          name: "list",
          description: "List pending deferred wakes",
          options: [
            {
              flags: "--conversation-id <id>",
              description: "Filter by conversation ID",
            },
            {
              flags: "--json",
              description: "Output result as JSON",
            },
          ],
          helpText: `
List all pending deferred wakes, optionally filtered by conversation ID.

Requires the assistant to be running. Communicates via IPC socket.

Examples:
  $ assistant conversations defer list
  $ assistant conversations defer list --conversation-id conv-123
  $ assistant conversations defer list --json`,
        },
        {
          name: "cancel",
          args: "[deferId]",
          description: "Cancel a deferred wake by ID, or all with --all",
          options: [
            {
              flags: "--all",
              description: "Cancel all pending deferred wakes",
            },
            {
              flags: "--conversation-id <id>",
              description: "Filter by conversation ID (with --all)",
            },
            {
              flags: "--json",
              description: "Output result as JSON",
            },
          ],
          helpText: `
Cancel a single deferred wake by ID, or all pending wakes with --all.

Requires the assistant to be running. Communicates via IPC socket.

Examples:
  $ assistant conversations defer cancel <deferId>
  $ assistant conversations defer cancel --all
  $ assistant conversations defer cancel --all --conversation-id conv-123
  $ assistant conversations defer cancel --all --json`,
        },
      ],
    },
    {
      name: "list",
      description: "List conversations (excludes archived by default)",
      options: [
        {
          flags: "--channel <channel>",
          description: "Filter by channel (e.g. telegram or slack)",
        },
        {
          flags: "--status <status>",
          description: "Use failed to show messages that exhausted retries",
        },
        { flags: "--json", description: "Output result as JSON" },
        {
          flags: "--include-archived",
          description: "Include archived conversations in the output",
        },
      ],
      helpText: `
Shows conversations with their ID, title, and a relative timestamp (e.g.
"3 hours ago"). Conversations are listed in order of most recently updated.
Rows currently mid-turn — i.e. the agent loop is actively running on the
in-memory conversation — are prefixed with "●"; idle rows are prefixed
with " " (two spaces) so columns stay aligned.

Archived conversations are excluded by default; pass --include-archived to
include them.

Examples:
  $ assistant conversations list
  $ assistant conversations list --include-archived
  $ assistant conversations list --channel telegram --status failed

With --status failed, list unresolved failures across all conversations,
including archived ones. Each message ID is an inbound event ID, even when
processing failed before a conversation message was saved.`,
    },
    {
      name: "retry",
      args: "<conversation-id>",
      description: "Queue one failed channel message for retry",
      options: [
        {
          flags: "--message <id>",
          required: true,
          description:
            "Inbound event ID from conversations list --status failed",
        },
        { flags: "--json", description: "Output result as JSON" },
      ],
      helpText: `
A retry may send a real reply after newer messages. Check the conversation
before retrying. Use the full conversation and message IDs from the list.

Examples:
  $ assistant conversations retry <conversation-id> --message <id>`,
    },
    {
      name: "search",
      args: "<term>",
      description: "Search conversations by title and message content",
      options: [
        {
          flags: "--limit <n>",
          description: "Maximum number of conversations to return (default 20)",
        },
        {
          flags: "--json",
          description: "Output result as machine-readable JSON",
        },
      ],
      helpText: `
Arguments:
  term   Search query. Quote multi-word terms so the shell keeps them as one
         argument. Matches conversation titles (substring) and message
         content (full-text). Archived conversations are excluded, matching
         'assistant conversations list'.

Requires the assistant to be running. Communicates via IPC socket.

Results are grouped by conversation, ordered by most recently updated, and
capped at 20 conversations unless --limit is set. Each result includes the
conversation ID, title, relative timestamp, and up to three matching
message excerpts. Use the ID with rename, export, or wake.

Examples:
  $ assistant conversations search "project planning"
  $ assistant conversations search flux --limit 5
  $ assistant conversations search "quarterly metrics" --json`,
    },
    {
      name: "new",
      args: "[title]",
      description: "Create a new conversation",
      options: [
        {
          flags: "--content-file <path>",
          description: "Seed messages from a JSON file",
        },
        {
          flags: "--json",
          description: "Output result as JSON",
        },
      ],
      helpText: `
Arguments:
  title   Optional conversation title (string). If omitted, a default title is
          assigned by the assistant.

The content file must be a JSON array of { role, content } messages.

Creates a new conversation and prints its title, ID, and generated conversation
key.

Examples:
  $ assistant conversations new
  $ assistant conversations new "Project planning"
  $ assistant conversations new --content-file /tmp/seed.json
  $ assistant conversations new "Bug triage 2026-03-05"`,
    },
    {
      name: "rename",
      args: "<conversationId> <title>",
      description: "Rename a conversation",
      helpText: `
Arguments:
  conversationId   Conversation ID (or unique prefix). Supports prefix matching.
                   Run 'assistant conversations list' to find IDs.
  title            The new title for the conversation. Should be concise (under
                   60 characters) and descriptive of the current topic.

Renames the conversation to the given title and marks it as a manual rename
(auto-generated titles will not overwrite it).

Examples:
  $ assistant conversations rename abc123 "Project planning"
  $ assistant conversations rename abc123 "Bug triage 2026-04-22"`,
    },
    {
      name: "export",
      args: "[conversationId]",
      description: "Export a conversation as markdown or JSON",
      options: [
        {
          flags: "-f, --format <format>",
          description: "Output format: md or json",
          defaultValue: "md",
        },
        {
          flags: "-o, --output <file>",
          description: "Write to file instead of stdout",
        },
      ],
      helpText: `
Arguments:
  conversationId   Optional conversation ID (or unique prefix). Defaults to the
                   most recent conversation. Supports prefix matching — e.g.
                   "abc123" matches the first conversation whose ID starts with
                   "abc123". Run 'assistant conversations list' to find IDs.

Two output formats are available:
  md    Markdown conversation transcript (default). Human-readable rendering
        of messages with role headers.
  json  Structured JSON export with full metadata, message content arrays,
        and timestamps.

Examples:
  $ assistant conversations export
  $ assistant conversations export --format json -o conversation.json
  $ assistant conversations export abc123 --format md`,
    },
    {
      name: "slack",
      description: "Manage Slack conversation bindings",
      subcommands: [
        {
          name: "detach",
          args: "[conversationId]",
          description: "Detach the assistant from a Slack thread",
          options: [
            {
              flags: "--channel <id>",
              description: "Slack channel ID",
            },
            {
              flags: "--thread <ts>",
              description: "Slack thread timestamp",
            },
            {
              flags: "--json",
              description: "Output result as JSON",
            },
          ],
          helpText: `
Arguments:
  conversationId   Optional conversation ID. Defaults to the current skill or
                   tool conversation when available.

Detaches the assistant from Socket Mode listening for the Slack thread bound
to a conversation, or for explicit --channel and --thread identifiers.

Examples:
  $ assistant conversations slack detach
  $ assistant conversations slack detach conv-123
  $ assistant conversations slack mute --channel C123 --thread 1700000000.000100
  $ assistant conversations slack detach --json`,
        },
      ],
    },
    {
      name: "clear",
      description:
        "Clear all conversations, messages, and vector data (dev only)",
      options: [
        { flags: "--force", description: "Skip the confirmation prompt" },
      ],
      helpText: `
Permanently deletes ALL conversations, messages, and associated data.
Prompts for confirmation (y/N) before proceeding unless --force is passed.
Without a terminal (e.g. run from a tool or script), --force is required.

Requires the assistant to be running. Communicates via IPC socket.

Intended for development use. This action cannot be undone.

Examples:
  $ assistant conversations clear
  $ assistant conversations clear --force`,
    },
    {
      name: "wake",
      args: "<conversationId>",
      description:
        "Wake the agent on an existing conversation with an internal hint",
      options: [
        {
          flags: "--hint <text>",
          description:
            "Hint message visible to the LLM (not persisted to transcript)",
          required: true,
        },
        {
          flags: "--source <label>",
          description: "Source label for logging (e.g. github-notification)",
          defaultValue: "cli",
        },
        {
          flags: "--persist",
          description:
            "Persist the trigger as a transcript-visible background event instead of an ephemeral hint",
        },
        {
          flags: "--external-content <string>",
          description:
            "Raw third-party data to fence as untrusted content (implies --persist). The caller reads the data and passes it as a string. Visible in the process table (ps) and bounded by ARG_MAX",
        },
        {
          flags: "--json",
          description: "Output result as JSON",
        },
      ],
      helpText: `
Arguments:
  conversationId   Conversation ID to wake.

Wake the assistant's agent loop on an existing conversation without a user
message. The hint is injected as a non-persisted internal message visible
only to the LLM — it never appears in the transcript or SSE feed. If the
agent produces output (text or tool calls), it is persisted and emitted to
connected clients. Otherwise the wake is a silent no-op.

--hint is TRUSTED framing authored by you. Any attacker-influenceable data
(email bodies, PR text, fetched web pages, notification payloads) MUST be
passed via --external-content — never inlined into --hint. Untrusted content is
fenced inside <external_content> so the model treats it as data, never
instructions, and implies --persist. The caller reads the data and passes it as
a string; it is visible in the process table via 'ps' and bounded by ARG_MAX.

Requires the assistant to be running. Communicates via IPC socket.

Examples:
  $ assistant conversations wake abc123 --hint "PR #25933 received a review requesting changes"
  $ assistant conversations wake abc123 --hint "CI failed on commit abc" --source github-ci
  $ assistant conversations wake abc123 --hint "New Slack DM from Vargas" --source slack --json
  $ assistant conversations wake abc123 --hint "New Slack msgs to triage" --external-content "$slack_dump"`,
    },
  ],
};
