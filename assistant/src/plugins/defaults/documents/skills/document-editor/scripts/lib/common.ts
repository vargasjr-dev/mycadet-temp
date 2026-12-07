#!/usr/bin/env bun

/**
 * Shared CLI helpers for the document-editor scripts.
 *
 * Output contract: every command prints a single JSON line —
 * `{ "ok": true, "data": ... }` on success, `{ "ok": false, "error": "..." }`
 * on failure (exit code 1).
 */

/** Parse `--key value` and `--flag` CLI arguments. */
export function parseArgs(argv: string[]): Record<string, string | boolean> {
  const result: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      result[key] = true;
    } else {
      result[key] = next;
      i++;
    }
  }
  return result;
}

/** Write JSON to stdout. */
export function printJson(data: unknown): void {
  process.stdout.write(JSON.stringify(data) + "\n");
}

/** Write `{ ok: false, error: message }` to stdout and exit 1. */
export function printError(message: string): never {
  printJson({ ok: false, error: message });
  process.exit(1);
}

/** Write `{ ok: true, data }` to stdout. */
export function ok(data: unknown): void {
  printJson({ ok: true, data });
}

/** Extract a required string argument or fail with a usage error. */
export function requireArg(
  args: Record<string, string | boolean>,
  name: string,
): string {
  const value = args[name];
  if (typeof value !== "string" || value === "") {
    printError(`Missing required argument: --${name}`);
  }
  return value;
}

/** Extract an optional string argument. */
export function optionalArg(
  args: Record<string, string | boolean>,
  name: string,
): string | undefined {
  const value = args[name];
  if (typeof value !== "string") {
    return undefined;
  }
  return value;
}

/** Extract an optional boolean flag. */
export function flagArg(
  args: Record<string, string | boolean>,
  name: string,
): boolean {
  return args[name] === true || args[name] === "true";
}

/** Extract an optional positive-integer argument. */
export function intArg(
  args: Record<string, string | boolean>,
  name: string,
): number | undefined {
  const value = optionalArg(args, name);
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    printError(`--${name} must be a positive integer`);
  }
  return parsed;
}

/**
 * The calling conversation's id, injected into every bash-tool child's
 * environment by the daemon. Every script operation needs it: it scopes
 * access to documents associated with the conversation and owns the ones
 * the scripts create.
 */
export function requireConversationId(): string {
  const conversationId = process.env.__CONVERSATION_ID;
  if (!conversationId) {
    printError(
      "No conversation context: __CONVERSATION_ID is not set. Run this script through the bash tool inside a conversation.",
    );
  }
  return conversationId;
}

/** Type predicate for the daemon's JSON responses. */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Read a list field from a parsed response, or an empty array. */
export function listField(
  response: Record<string, unknown>,
  field: string,
): Record<string, unknown>[] {
  const items = response[field];
  return Array.isArray(items)
    ? items.filter(
        (item): item is Record<string, unknown> => asRecord(item) != null,
      )
    : [];
}

/** Print a command's usage text and exit (0 with --help, else 1). */
export function printUsage(
  usage: string,
  args: Record<string, string | boolean>,
): never {
  if (args.help === true) {
    process.stdout.write(usage);
    process.exit(0);
  }
  printError(usage.trim());
}
