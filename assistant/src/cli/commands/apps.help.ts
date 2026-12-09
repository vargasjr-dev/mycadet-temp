/** Declarative help for the `assistant apps` command. */

import type { CliCommandHelp } from "../lib/cli-command-help.js";

export const appsHelp: CliCommandHelp = {
  name: "apps",
  description: "Manage apps: create, inspect, compile, open, and delete",
  helpText: `
Apps are mini-applications the assistant can surface. Each has a name and a
source directory holding its HTML/TSX definition, pages, and records.

Apps come from two places, distinguished by their source path:
  workspace   User-created apps under the workspace apps directory.
  plugin      Apps bundled by an installed plugin, each a directory under
              the plugin's apps/ folder. Stray directories without a plugin
              package.json, and disabled plugins, contribute nothing.

create/update/icon/delete talk to the running assistant so open surfaces
refresh and the change broadcasts. create scaffolds a multi-file TSX app
(src/index.html + src/main.tsx + src/App.tsx) and compiles it; pass source
files with repeatable --file flags or a --source-files JSON record.

list and inspect read the workspace directly (the assistant does not need to
be running). refresh compiles an app once you are done editing it. File edits
do not compile on their own.

Examples:
  $ assistant apps list
  $ assistant apps inspect Budget
  $ assistant apps refresh Budget
  $ assistant apps create Notes --description "Quick scratch notes"
  $ assistant apps update Notes --file ./App.tsx
  $ assistant apps open Notes
  $ assistant apps delete Notes --force`,
  subcommands: [
    {
      name: "create",
      args: "<name>",
      description:
        "Create a workspace app, compile it, and refresh open surfaces",
      options: [
        {
          flags: "--description <text>",
          description: "What the app is for",
        },
        {
          flags: "--icon <icon>",
          description: "Icon name from the app icon registry, or an emoji",
        },
        {
          flags: "--schema-json <json>",
          description: "App schema definition as JSON",
        },
        {
          flags: "--file <path>",
          description:
            "Repeatable: include a local file as app source (path or local=app/path)",
        },
        {
          flags: "--source-files <json>",
          description: "Source files as a JSON record of path → content",
        },
        {
          flags: "--conversation <id>",
          description: "Associate the app with a conversation",
        },
        {
          flags: "--json",
          description: "Machine-readable JSON output",
        },
      ],
      helpText: `
Arguments:
  name   Display name for the new app.

Scaffolds src/index.html and src/main.tsx unless your --file/--source-files
input provides them, compiles, and broadcasts so open surfaces pick the app
up. Background icon generation is seeded from the name and description
unless an --icon is given.

Examples:
  $ assistant apps create Notes --description "Quick scratch notes"
  $ assistant apps create Timer --file ./src/App.tsx --json`,
    },
    {
      name: "update",
      args: "<app_name>",
      description: "Write app source/metadata and recompile",
      options: [
        { flags: "--name <name>", description: "Rename the app" },
        {
          flags: "--description <text>",
          description: "Update the description",
        },
        {
          flags: "--schema-json <json>",
          description: "Replace the schema definition",
        },
        {
          flags: "--file <path>",
          description:
            "Repeatable: include a local file as app source (path or local=app/path)",
        },
        {
          flags: "--json",
          description: "Machine-readable JSON output",
        },
      ],
      helpText: `
Arguments:
  app_name   App display name, directory slug, or id.

Writes the given source files and metadata, recompiles, and refreshes open
surfaces. Equivalent to editing the app's directory and running refresh,
in one step.

Examples:
  $ assistant apps update Notes --file ./src/App.tsx
  $ assistant apps update Budget --name "Budget 2027"`,
    },
    {
      name: "icon",
      args: "<app_name>",
      description: "Generate a new app icon from the app's name and purpose",
      options: [
        {
          flags: "--description <text>",
          description: "Steer the generation with a hint",
        },
        {
          flags: "--json",
          description: "Machine-readable JSON output",
        },
      ],
      helpText: `
Arguments:
  app_name   App display name, directory slug, or id.

Generates an icon image for the app and swaps it in only on success.

Examples:
  $ assistant apps icon Timer --description "A countdown hourglass"`,
    },
    {
      name: "open",
      args: "<app_name>",
      description: "Compile (if needed) and render an app",
      options: [
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  app_name   App display name, directory slug, or id.

Returns the app's compiled HTML; the assistant surfaces it on open surfaces.

Examples:
  $ assistant apps open Notes`,
    },
    {
      name: "list",
      description: "List apps with their name and source path",
      options: [
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Lists every app with its name and the absolute path to its source directory.
The path itself shows whether the app is a workspace app or bundled by a
plugin. Workspace apps are listed first, then plugin-bundled apps; both are
sorted by name.

Pass --json for machine-readable output.

Examples:
  $ assistant apps list
  $ assistant apps list --json`,
    },
    {
      name: "inspect",
      args: "<app_name>",
      description:
        "Show whether an app's source has changed since the last compile",
      options: [
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  app_name   App display name, directory slug, or id. Run 'assistant apps list'
             to see available apps.

Compares the on-disk source against the fingerprint recorded in dist/ at the
last successful compile. Reports clean (no changes), stale (source drifted),
never compiled, or unknown baseline (compiled before fingerprints existed).

Does not compile. Use 'assistant apps refresh <app_name>' after inspect when
source has changed.

Examples:
  $ assistant apps inspect Budget
  $ assistant apps inspect Budget --json`,
    },
    {
      name: "refresh",
      args: "<app_name>",
      description:
        "Compile an app and refresh open surfaces. Requires a running assistant",
      options: [
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  app_name   App display name, directory slug, or id. Run 'assistant apps list'
             to see available apps.

Compiles src/ into dist/ inside the running assistant, then refreshes any
open surfaces and published deployments. Call this once after a batch of
edits, not after every file write. Workspace and plugin apps are both
accepted so local plugin source changes can be compiled without waiting
for the plugin watcher.

The assistant must be running.

Examples:
  $ assistant apps refresh Budget
  $ assistant apps refresh Budget --json`,
    },
    {
      name: "delete",
      args: "<app_name>",
      description: "Delete a workspace app",
      options: [
        { flags: "--force", description: "Skip the confirmation prompt" },
        { flags: "--json", description: "Machine-readable JSON output" },
      ],
      helpText: `
Arguments:
  app_name   App display name, directory slug, or id.

Permanently removes a workspace app and its data. Plugin apps cannot be
deleted this way; they leave with their plugin.

Examples:
  $ assistant apps delete Notes --force`,
    },
  ],
};
