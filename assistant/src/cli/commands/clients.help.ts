/** Declarative help for the `assistant clients` command. */

import {
  HOST_PROXY_CAPABILITIES,
  HOST_PROXY_SUPPORT,
  hostProxyCapabilities,
} from "../../types/host-capabilities.js";
import type { CliCommandHelp } from "../lib/cli-command-help.js";

const CLIENT_LABELS: Record<keyof typeof HOST_PROXY_SUPPORT, string> = {
  macos: "macOS desktop",
  windows: "Windows desktop",
  linux: "Linux desktop",
  "chrome-extension": "Chrome extension",
};

/**
 * Render `HOST_PROXY_SUPPORT` as help text so the matrix the assistant reads
 * cannot drift from the one that actually routes host tools.
 */
function hostCapabilityMatrix(): string {
  const labels = Object.entries(CLIENT_LABELS);
  const labelWidth = Math.max(...labels.map(([, label]) => label.length));
  return labels
    .map(
      ([id, label]) =>
        `  ${label.padEnd(labelWidth)}  ${hostProxyCapabilities(id).join(", ")}`,
    )
    .join("\n");
}

export const clientsHelp: CliCommandHelp = {
  name: "clients",
  description: "Discover clients and run shell or desktop actions",
  helpText: `
Clients are the applications currently connected to the assistant -
macOS, Windows or Linux desktop, iOS, Android, web, Chrome extension,
or CLI. Each client has a set of capabilities (e.g. host_bash,
host_file) that determine which tools the assistant can route through
it.

Which client provides which host capability:

${hostCapabilityMatrix()}

Any client not listed above (web, iOS, Android, CLI) provides no host
capabilities, so never offer a mobile app to unblock one.

When a task needs a host capability and no connected client provides
it, say so and share the download page for a client that does, without
waiting to be asked: https://mycadet.ai/downloads
The Chrome extension installs from the Chrome Web Store instead: https://chromewebstore.google.com/detail/mycadet-browser/hphbdmpffeigpcdjkckleobjmhhokpne

Examples:
  $ assistant clients list                             List all connected clients
  $ assistant clients list --json                      Machine-readable JSON output
  $ assistant clients list --capability host_bash      Show only clients that can run host commands
  $ assistant clients exec default observe             Inspect the only eligible connected desktop
  $ assistant clients history                          Recent connection sessions and flaps
  $ assistant clients disconnect <clientId>            Force-disconnect a client`,
  subcommands: [
    {
      name: "exec",
      args: "<client> <action> [args...]",
      description:
        "Run a command or control a desktop in a foreground assistant Bash call",
      options: [
        { flags: "--json", description: "Print the text result as JSON" },
      ],
      helpText: `
Use a client ID from assistant clients list, default for the only eligible
connected client, or assistant-desktop for the virtual desktop. A target is
required. Actions cannot override it. Use --reasoning <text> to explain a step.

  bash "command" | bash -- program arg ...       Run on a connected host
  observe [--include-screenshot] [--full-tree] [--capture-window-id ID]
  click (--element-id ID | --x X --y Y) [--click-type single|double|right]
  type "text" | key "cmd+c" | wait --duration-ms N
  scroll --direction down [--amount 1] [--element-id ID | --x X --y Y]
  drag --x X --y Y --to-x X --to-y Y            Or use element IDs
  open-app "name" | run-applescript "script"
  sequence --actions '[{"action":"key","key":"enter"}]'
  point-at --marks '[{"target":"Save","caption":"Click Save"}]' | clear-marks
  done [summary] | respond "answer"

Observe first. Prefer fresh element IDs. Coordinates are screen points, so
apply the screenshot scale before acting. A window capture scopes only that
observation. On assistant-desktop supply --observation-id from the latest
observation for input actions. Use sequence only for independent steps.
The latest screenshot returns with the Bash result. Pointing requires a live
share. Run done to end a session. Use an explicit ID to stay on one machine.

  $ assistant clients exec default observe
  $ assistant clients exec default click --element-id 42
  $ assistant clients exec default bash -- git log --oneline -5`,
    },
    {
      name: "list",
      description: "List all currently connected clients",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
        {
          flags: "--capability <name>",
          description: `Filter to clients supporting this capability (${HOST_PROXY_CAPABILITIES.join(", ")})`,
        },
      ],
      helpText: `
Options:
  --json                Output as compact JSON instead of a table.
  --capability <name>   Only show clients that support the named capability.
                        Valid values: ${HOST_PROXY_CAPABILITIES.join(", ")}.

The table shows each client's ID, interface type, capabilities,
connection timestamps, and host environment (when available).
Clients are sorted by most recently connected first.

Examples:
  $ assistant clients list
  $ assistant clients list --capability host_bash
  $ assistant clients list --json | jq '.clients[0].capabilities'`,
    },
    {
      name: "history",
      description: "Show persisted client connection sessions",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
        {
          flags: "--client-id <id>",
          description: "Restrict history to one client UUID",
        },
        {
          flags: "--interface-id <id>",
          description:
            "Restrict history to one interface (e.g. chrome-extension)",
        },
        {
          flags: "--since <when>",
          description:
            "ISO-8601 or epoch-ms lower bound. Sessions already open at this time are included.",
        },
        {
          flags: "--limit <n>",
          description: "Max coalesced sessions to return (1-500, default 50)",
        },
      ],
      helpText: `
Options:
  --json                 Output as compact JSON instead of a table.
  --client-id <id>       Only show history for this client UUID.
  --interface-id <id>    Only show history for this interface.
  --since <when>         Lower bound as ISO-8601 or epoch milliseconds.
                         Sessions already open at this time are included.
  --limit <n>            Max sessions after flap coalescing. Default 50.

Reconnects shorter than 60 seconds are flaps on the same session, not
separate outages. History starts when this assistant version first
records connections. It does not backfill earlier uptime.

Examples:
  $ assistant clients history
  $ assistant clients history --interface-id chrome-extension
  $ assistant clients history --client-id client-123 --since 2026-09-01 --json`,
    },
    {
      name: "disconnect",
      args: "<clientId>",
      description: "Force-disconnect a client by its ID",
      options: [
        {
          flags: "--json",
          description: "Machine-readable compact JSON output",
        },
      ],
      helpText: `
Arguments:
clientId   The UUID of the client to disconnect (from \`clients list\`).

Force-disposes all hub subscribers for the given client, closing their
SSE streams. The client will observe a broken connection and may
reconnect automatically depending on its implementation.

Examples:
$ assistant clients disconnect a1a30bde-6679-406c-bc32-d5a0d2a7a99e
$ assistant clients disconnect a1a30bde-6679-406c-bc32-d5a0d2a7a99e --json`,
    },
  ],
};
