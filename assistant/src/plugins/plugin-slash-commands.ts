/**
 * Slash commands contributed by plugins.
 *
 * A plugin ships a command as `commands/<name>.md`: an optional frontmatter
 * block (`description`, shown by `/commands`) and a prompt body. Typing
 * `/<name> <args>` expands the body into the user message the model receives,
 * with every `$ARGUMENTS` replaced by `<args>`; a body without the
 * placeholder gets non-empty arguments appended after a blank line. So a
 * command is a reusable prompt, not code: it adds no tool, hook, or job.
 *
 * Built-in commands always win. A plugin command named like a built-in (or a
 * client-handled command such as `/btw`) is skipped, and when two plugins
 * declare the same name the first plugin in name order keeps it. Both cases
 * are logged.
 *
 * Only plugins this daemon has activated and that are not disabled
 * contribute, the same gate the schedule reconciler applies, so a directory
 * dropped into the plugins root does nothing until it has been brought up.
 * Files are read on each lookup, which only happens for a message that
 * starts with `/`, so an edited command applies to the next message.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { parseFrontmatterFields } from "../skills/frontmatter.js";
import { getLogger } from "../util/logger.js";
import { isPluginDisabled } from "./disabled-state.js";
import {
  isInsidePluginRoot,
  listInstalledPluginDirs,
} from "./installed-plugin-dirs.js";
import { isPluginDirActivated } from "./mtime-cache.js";

const log = getLogger("plugin-slash-commands");

/** Command names a plugin may declare: lowercase letters, digits, dashes. */
const COMMAND_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** The placeholder a command body uses for the text typed after the name. */
export const ARGUMENTS_PLACEHOLDER = "$ARGUMENTS";

/**
 * Names the assistant or its clients already handle. A plugin command with
 * one of these names is never reachable, so it is skipped rather than
 * silently shadowed.
 */
const RESERVED_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "btw",
  "clean",
  "commands",
  "compact",
  "context",
  "fork",
  "model",
  "models",
  "status",
  // Removed model shortcuts, still answered with a removal notice.
  "opus",
  "sonnet",
  "haiku",
  "grok-beta",
  "grok-multi",
]);

export interface PluginSlashCommand {
  name: string;
  pluginName: string;
  description: string | null;
  body: string;
}

function readCommandFile(
  path: string,
  name: string,
  pluginName: string,
): PluginSlashCommand | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    log.warn(
      { err, pluginName, command: name },
      "Could not read plugin command",
    );
    return null;
  }
  const parsed = parseFrontmatterFields(text);
  const body = (parsed ? parsed.body : text).trim();
  if (!body) {
    log.warn(
      { pluginName, command: name },
      "Plugin command has an empty body; skipped",
    );
    return null;
  }
  const rawDescription = parsed?.fields.description;
  const description =
    typeof rawDescription === "string" && rawDescription.trim()
      ? rawDescription.trim()
      : null;
  return { name, pluginName, description, body };
}

/**
 * Every plugin slash command available now, sorted by name. The first plugin
 * in name order wins a name two plugins both declare.
 */
export function listPluginSlashCommands(): PluginSlashCommand[] {
  const plugins = listInstalledPluginDirs()
    .filter(
      ({ name, dir }) => !isPluginDisabled(name) && isPluginDirActivated(dir),
    )
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const byName = new Map<string, PluginSlashCommand>();
  for (const { name: pluginName, dir } of plugins) {
    const commandsDir = join(dir, "commands");
    let entries: string[];
    try {
      entries = readdirSync(commandsDir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".md")) {
        continue;
      }
      const name = entry.slice(0, -".md".length);
      if (!COMMAND_NAME_PATTERN.test(name)) {
        log.warn(
          { pluginName, file: entry },
          "Plugin command name must be lowercase letters, digits, and dashes; skipped",
        );
        continue;
      }
      if (RESERVED_COMMAND_NAMES.has(name)) {
        log.warn(
          { pluginName, command: name },
          "Plugin command uses a built-in command name; skipped",
        );
        continue;
      }
      const owner = byName.get(name);
      if (owner) {
        log.warn(
          { pluginName, command: name, keptFrom: owner.pluginName },
          "Plugin command name already declared by another plugin; skipped",
        );
        continue;
      }
      const path = join(commandsDir, entry);
      if (!isInsidePluginRoot(path, dir) || !statSync(path).isFile()) {
        continue;
      }
      const command = readCommandFile(path, name, pluginName);
      if (command) {
        byName.set(name, command);
      }
    }
  }
  return [...byName.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

/** Fill a command body with the text typed after the command name. */
export function expandPluginSlashCommand(body: string, args: string): string {
  if (body.includes(ARGUMENTS_PLACEHOLDER)) {
    return body.split(ARGUMENTS_PLACEHOLDER).join(args);
  }
  return args ? `${body}\n\n${args}` : body;
}

const INVOCATION_PATTERN = /^\/([a-z0-9][a-z0-9-]*)(?:\s+([\s\S]*))?$/;

/**
 * Expand `content` when it invokes a plugin command, or return null when it
 * does not (not a slash command, or no plugin declares the name).
 */
export function resolvePluginSlashCommand(content: string): string | null {
  const trimmed = content.trim();
  const match = trimmed.match(INVOCATION_PATTERN);
  if (!match) {
    return null;
  }
  const name = match[1]!;
  if (RESERVED_COMMAND_NAMES.has(name)) {
    return null;
  }
  const command = listPluginSlashCommands().find((c) => c.name === name);
  if (!command) {
    return null;
  }
  return expandPluginSlashCommand(command.body, (match[2] ?? "").trim());
}
