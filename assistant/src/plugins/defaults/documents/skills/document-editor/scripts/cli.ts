#!/usr/bin/env bun

/**
 * The document-editor skill's single entry point.
 *
 * Every operation the skill offers is a subcommand here: `bun cli.ts
 * <group> <operation> [flags]` — documents on one side, comments on the
 * other. The daemon knows no document-skill routes; these commands compose
 * the same document and document-comment CRUD routes the web editor uses,
 * over the daemon's host-only loopback port, presenting the daemon's own
 * service identity — the scripts run inside that trust boundary as the
 * daemon's children, which is the same posture that lets the gateway's
 * forwarded-identity headers through unverified.
 */

const RUNTIME_PORT = process.env.RUNTIME_HTTP_PORT || "7821";
const BASE_URL = `http://127.0.0.1:${RUNTIME_PORT}`;

/** The daemon's own service identity — the loopback trust boundary is the gate. */
const IDENTITY: Record<string, string> = {
  "x-cadet-subject": "svc:daemon:self",
  "x-cadet-principal-type": "svc_daemon",
  "x-cadet-scope-profile": "gateway_service_v1",
};

// ---------------------------------------------------------------------------
// Output contract and argument parsing
// ---------------------------------------------------------------------------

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

function printJson(data: unknown): void {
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
  return typeof value === "string" ? value : undefined;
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
 * environment by the daemon. Every operation needs it: it scopes the
 * documents the scripts list and owns the ones they create.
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

/** Print a group's usage text and exit (0 with --help, else 1). */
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

// ---------------------------------------------------------------------------
// The daemon's document routes
// ---------------------------------------------------------------------------

class DaemonError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function errorMessage(text: string, parsed: unknown, status: number): string {
  const body = asRecord(parsed);
  const error = body == null ? null : asRecord(body.error);
  if (error != null && typeof error.message === "string") {
    return error.message;
  }
  return text || `HTTP ${status}`;
}

/** Issue a JSON request against the daemon's document routes. */
export async function daemonRequest(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<unknown> {
  const response = await fetch(`${BASE_URL}/v1/${path}`, {
    method,
    headers: { "content-type": "application/json", ...IDENTITY },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const parsed: unknown = text === "" ? null : JSON.parse(text);
  if (!response.ok) {
    throw new DaemonError(
      response.status,
      errorMessage(text, parsed, response.status),
    );
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// Text operations, run client-side over a fetched document's content
// ---------------------------------------------------------------------------

/** Words in a markdown body — the count the `word_count` column stores. */
export function countWords(content: string): number {
  return content.split(/\s+/).filter((word) => word.length > 0).length;
}

const MAX_FIND_MATCHES = 50;

export interface FindMatch {
  lineNumber: number;
  lineContent: string;
  matchStart: number;
  matchEnd: number;
  matchText: string;
}

export interface FindResult {
  totalMatches: number;
  matches: FindMatch[];
}

/** Line-oriented literal/regex search over a document's content. */ export function findMatches(
  content: string,
  query: string,
  options: { regex?: boolean; caseSensitive?: boolean } = {},
): FindResult {
  const lines = content.split("\n");
  const matches: FindMatch[] = [];
  let uncappedTotal = 0;

  if (options.regex) {
    const re = new RegExp(query, options.caseSensitive ? "g" : "gi");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) {
        uncappedTotal++;
        if (matches.length < MAX_FIND_MATCHES) {
          matches.push({
            lineNumber: i + 1,
            lineContent: line,
            matchStart: m.index,
            matchEnd: m.index + m[0].length,
            matchText: m[0],
          });
        }
        if (m[0].length === 0) {
          re.lastIndex++;
        }
      }
    }
  } else {
    const needle = options.caseSensitive ? query : query.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const haystack = options.caseSensitive ? line : line.toLowerCase();
      let startPos = 0;
      while (startPos <= haystack.length) {
        const idx = haystack.indexOf(needle, startPos);
        if (idx === -1) {
          break;
        }
        uncappedTotal++;
        if (matches.length < MAX_FIND_MATCHES) {
          matches.push({
            lineNumber: i + 1,
            lineContent: line,
            matchStart: idx,
            matchEnd: idx + needle.length,
            matchText: line.slice(idx, idx + needle.length),
          });
        }
        startPos = idx + Math.max(needle.length, 1);
      }
    }
  }

  return { totalMatches: uncappedTotal, matches };
}

export interface ReplaceTextOptions {
  regex?: boolean;
  caseSensitive?: boolean;
  maxReplacements?: number;
}

export interface ReplaceTextResult {
  content: string;
  replacementsMade: number;
}

/** Find-and-replace over a document's content, backreferences included. */
export function replaceTextContent(
  content: string,
  find: string,
  replace: string,
  options: ReplaceTextOptions = {},
): ReplaceTextResult {
  const flags = "g" + (options.caseSensitive === true ? "" : "i");
  const pattern = options.regex
    ? new RegExp(find, flags)
    : new RegExp(RegExp.escape(find), flags);

  const totalMatches = [...content.matchAll(pattern)].length;
  if (
    totalMatches === 0 ||
    (options.maxReplacements != null && options.maxReplacements <= 0)
  ) {
    return { content, replacementsMade: 0 };
  }

  if (
    options.maxReplacements == null ||
    options.maxReplacements >= totalMatches
  ) {
    return {
      content: content.replace(pattern, replace),
      replacementsMade: totalMatches,
    };
  }

  // Iterative replacement up to maxReplacements using a manual exec loop
  // so backreferences in the replacement string work correctly.
  const limit = options.maxReplacements;
  let count = 0;
  let result = "";
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(content)) !== null) {
    if (count >= limit) {
      break;
    }
    result += content.slice(lastIndex, m.index);
    const singleMatchPattern = new RegExp(
      pattern.source,
      pattern.flags.replace("g", ""),
    );
    result += m[0].replace(singleMatchPattern, replace);
    lastIndex = m.index + m[0].length;
    count++;
    if (m[0].length === 0) {
      pattern.lastIndex++;
    }
  }
  result += content.slice(lastIndex);
  return { content: result, replacementsMade: count };
}

/** A blank-line-delimited block of markdown, located in its source string. */
interface MarkdownBlock {
  /** Whitespace-trimmed block text, the unit duplicate detection compares. */
  text: string;
  /** Offset of the block's first character in the source string. */
  start: number;
}

/**
 * Split markdown into blank-line-delimited blocks, dropping empty ones but
 * keeping each surviving block's offset so a suffix of the source can be
 * recovered verbatim.
 */
function splitIntoBlocks(content: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  const separator = /\n[^\S\n]*\n/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  const push = (start: number, end: number): void => {
    const text = content.slice(start, end).trim();
    if (text.length > 0) {
      blocks.push({ text, start });
    }
  };
  while ((match = separator.exec(content)) !== null) {
    push(cursor, match.index);
    cursor = match.index + match[0].length;
  }
  push(cursor, content.length);
  return blocks;
}

/**
 * An append has to repeat at least this many characters of the document's tail
 * before the repetition is treated as an accident.
 *
 * The floor is what keeps legitimate repetition intact. A document can honestly
 * repeat a heading, a refrain, a table row, or a bare "TODO" back to back, and
 * those are all short. Only a substantial restatement (an opening paragraph
 * passed to both `create` and the first `update`) clears the bar.
 */
const MIN_DUPLICATE_APPEND_CHARS = 40;

/**
 * Drop a leading run of blocks from `markdown` that exactly repeats the tail of
 * `existing`, so an update that restates content already committed does not
 * write it a second time.
 *
 * The guard is deliberately narrow: the repeated run must be an exact,
 * block-aligned match, it must sit at the very start of the update and the
 * very end of the document, and it must be at least
 * {@link MIN_DUPLICATE_APPEND_CHARS} long. Anything else, including the same
 * text reappearing further down the update, is passed through untouched.
 */
export function stripDuplicateLeadingBlocks(
  existing: string,
  markdown: string,
): string {
  const existingBlocks = splitIntoBlocks(existing);
  const incomingBlocks = splitIntoBlocks(markdown);
  const maxOverlap = Math.min(existingBlocks.length, incomingBlocks.length);

  let overlap = 0;
  for (let candidate = maxOverlap; candidate >= 1; candidate--) {
    const offset = existingBlocks.length - candidate;
    let matches = true;
    for (let i = 0; i < candidate; i++) {
      if (existingBlocks[offset + i].text !== incomingBlocks[i].text) {
        matches = false;
        break;
      }
    }
    if (matches) {
      overlap = candidate;
      break;
    }
  }
  if (overlap === 0) {
    return markdown;
  }

  const duplicatedChars = incomingBlocks
    .slice(0, overlap)
    .reduce((total, block) => total + block.text.length, 0);
  if (duplicatedChars < MIN_DUPLICATE_APPEND_CHARS) {
    return markdown;
  }

  if (overlap === incomingBlocks.length) {
    return "";
  }
  return markdown
    .slice(incomingBlocks[overlap].start)
    .replace(/^(?:[^\S\n]*\n)+/, "");
}

/** The friendly error for an un-usable regex pattern, or null when it compiles. */
export function regexValidationError(pattern: string): string | null {
  try {
    new RegExp(pattern);
    return null;
  } catch (err) {
    return `Invalid regex: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/**
 * Append `markdown` to `existing` the way the skill's update does: strip a
 * leading run that exactly repeats the document's tail, then join with a blank
 * line. Returns the new content and the markdown that actually landed.
 */
export function appendMarkdown(
  existing: string,
  markdown: string,
): { content: string; applied: string } {
  const applied = stripDuplicateLeadingBlocks(existing, markdown);
  const sep = existing.length > 0 && applied.length > 0 ? "\n\n" : "";
  return { content: existing + sep + applied, applied };
}

// ---------------------------------------------------------------------------
// Document selection over the list route's summaries
// ---------------------------------------------------------------------------

/** The fields the list route returns for one document. */
export interface DocumentSummaryView {
  surfaceId: string;
  title: string;
  wordCount: number;
  createdAt: number;
  updatedAt: number;
  revision?: number;
}

/**
 * The default update target: the conversation's most recently updated
 * document — the one being streamed into. Lets an update stream chunks with
 * only `content` instead of threading the opaque id back through every call.
 */
export function resolveDefaultSurface(
  documents: DocumentSummaryView[],
): string {
  const mostRecent = documents[0];
  if (!mostRecent) {
    throw new Error(
      "surfaceId is required: no document is open in this conversation. Create one first.",
    );
  }
  return mostRecent.surfaceId;
}

/**
 * The most recent empty document with the supplied title, created within the
 * last `withinMs` milliseconds — the reuse candidate when a model that
 * couldn't recover a malformed update retries by creating a second same-title
 * document. Returns `null` when no candidate exists.
 */
export function pickReusableEmptyDraft(
  documents: DocumentSummaryView[],
  title: string,
  now: number,
  withinMs: number,
): string | null {
  const threshold = now - withinMs;
  const candidate = documents
    .filter(
      (doc) =>
        doc.title === title &&
        doc.wordCount === 0 &&
        doc.createdAt >= threshold,
    )
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  return candidate?.surfaceId ?? null;
}

// ---------------------------------------------------------------------------
// Save with the optimistic-concurrency loop the store's write paths used
// ---------------------------------------------------------------------------

const MAX_SAVE_ATTEMPTS = 3;

const EMPTY_DOCUMENT_DEDUPE_WINDOW_MS = 5 * 60 * 1000;

interface StoredDocument {
  surfaceId: string;
  title: string;
  content: string;
  wordCount: number;
  revision?: number;
}

function asStoredDocument(value: unknown): StoredDocument {
  const doc = asRecord(value);
  if (doc == null) {
    printError("Document not found");
  }
  return {
    surfaceId: String(doc.surfaceId),
    title: String(doc.title),
    content: typeof doc.content === "string" ? doc.content : "",
    wordCount: typeof doc.wordCount === "number" ? doc.wordCount : 0,
    revision: typeof doc.revision === "number" ? doc.revision : undefined,
  };
}

// ---------------------------------------------------------------------------
// documents
// ---------------------------------------------------------------------------

const DOCUMENTS_USAGE = `
documents — create, read, edit, search, and delete documents

Operations:
  create       [--title "…"] [--content "…"]     Create (and open the editor)
  read         --surface-id <id>                 Print a document's full content
  update       [--surface-id <id>] --content "…" Append (default) or replace content
               [--mode append|replace]
  list         [--query "…"]                     List documents (title substring filter)
  find         --surface-id <id> --query "…"     Find literal/regex matches
               [--regex] [--case-sensitive]
  replace-text --surface-id <id> --find "…" --replace "…"
               [--regex] [--case-sensitive] [--max-replacements N]
  delete       --surface-id <id>                 Delete a document
`.trim();

async function documentsCommand(
  operation: string | undefined,
  args: Record<string, string | boolean>,
): Promise<void> {
  const conversationId = requireConversationId();

  switch (operation) {
    case undefined:
    case "--help": {
      printUsage(`${DOCUMENTS_USAGE}\n`, args);
    }

    case "create": {
      const title = optionalArg(args, "title");
      const initialContent = optionalArg(args, "content") ?? "";
      const effectiveTitle =
        title && title.trim() !== "" ? title : "Untitled Document";

      if (initialContent.length > 0) {
        for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
          const response = asRecord(
            await daemonRequest(
              "GET",
              `documents?conversationId=${encodeURIComponent(conversationId)}`,
            ),
          );
          const summaries: DocumentSummaryView[] = (
            response == null ? [] : listField(response, "documents")
          ).map((d) => ({
            surfaceId: String(d.surfaceId),
            title: String(d.title),
            wordCount: typeof d.wordCount === "number" ? d.wordCount : 0,
            createdAt: typeof d.createdAt === "number" ? d.createdAt : 0,
            updatedAt: typeof d.updatedAt === "number" ? d.updatedAt : 0,
            revision: typeof d.revision === "number" ? d.revision : undefined,
          }));
          const reusedId = pickReusableEmptyDraft(
            summaries,
            effectiveTitle,
            Date.now(),
            EMPTY_DOCUMENT_DEDUPE_WINDOW_MS,
          );
          if (reusedId != null) {
            const draft = summaries.find((d) => d.surfaceId === reusedId)!;
            const result = asRecord(
              await daemonRequest("POST", "documents", {
                surfaceId: reusedId,
                conversationId,
                title: draft.title,
                content: initialContent,
                wordCount: countWords(initialContent),
                baseRevision: draft.revision,
                author: "assistant",
              }),
            );
            if (result?.success === true) {
              ok({ surface_id: reusedId, title: draft.title, reused: true });
              return;
            }
            continue;
          }

          const created = asStoredDocument(
            await daemonRequest("POST", "documents/create", {
              conversationId,
              title,
            }),
          );
          const result = asRecord(
            await daemonRequest("POST", "documents", {
              surfaceId: created.surfaceId,
              conversationId,
              title: created.title,
              content: initialContent,
              wordCount: countWords(initialContent),
              baseRevision: created.revision,
              author: "assistant",
            }),
          );
          if (result?.success === true) {
            ok({ surface_id: created.surfaceId, title: created.title });
            return;
          }
        }
        printError("Document kept changing during the write; try again");
      }

      const created = asStoredDocument(
        await daemonRequest("POST", "documents/create", {
          conversationId,
          title,
        }),
      );
      ok({ surface_id: created.surfaceId, title: created.title });
      return;
    }

    case "read": {
      const surfaceId = requireArg(args, "surface-id");
      const doc = asStoredDocument(
        await daemonRequest(
          "GET",
          `documents/${encodeURIComponent(surfaceId)}`,
        ),
      );
      ok({
        surface_id: doc.surfaceId,
        title: doc.title,
        content: doc.content,
        word_count: doc.wordCount,
        revision: doc.revision,
      });
      return;
    }

    case "update": {
      const content = requireArg(args, "content");
      const mode =
        optionalArg(args, "mode") === "replace" ? "replace" : "append";
      const explicitSurfaceId = optionalArg(args, "surface-id");

      for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
        const response = asRecord(
          await daemonRequest(
            "GET",
            `documents?conversationId=${encodeURIComponent(conversationId)}`,
          ),
        );
        const summaries: DocumentSummaryView[] = (
          response == null ? [] : listField(response, "documents")
        ).map((d) => ({
          surfaceId: String(d.surfaceId),
          title: String(d.title),
          wordCount: typeof d.wordCount === "number" ? d.wordCount : 0,
          createdAt: typeof d.createdAt === "number" ? d.createdAt : 0,
          updatedAt: typeof d.updatedAt === "number" ? d.updatedAt : 0,
          revision: typeof d.revision === "number" ? d.revision : undefined,
        }));
        const surfaceId = explicitSurfaceId ?? resolveDefaultSurface(summaries);
        const doc = asStoredDocument(
          await daemonRequest(
            "GET",
            `documents/${encodeURIComponent(surfaceId)}`,
          ),
        );
        if (mode === "replace" && content === doc.content) {
          ok({
            surface_id: doc.surfaceId,
            mode,
            duplicate_leading_content_skipped: false,
          });
          return;
        }
        const appended =
          mode === "append"
            ? appendMarkdown(doc.content, content)
            : { content, applied: content };
        const newContent = appended.content;
        const applied = appended.applied;
        if (applied === "") {
          ok({
            surface_id: doc.surfaceId,
            mode,
            duplicate_leading_content_skipped: true,
          });
          return;
        }
        const result = asRecord(
          await daemonRequest("POST", "documents", {
            surfaceId: doc.surfaceId,
            conversationId,
            title: doc.title,
            content: newContent,
            wordCount: countWords(newContent),
            baseRevision: doc.revision,
            author: "assistant",
          }),
        );
        if (result?.success === true) {
          ok({
            surface_id: doc.surfaceId,
            mode,
            duplicate_leading_content_skipped:
              mode === "append" && applied !== content,
          });
          return;
        }
      }
      printError("Document kept changing during the write; try again");
      return;
    }

    case "list": {
      const query = optionalArg(args, "query");
      const response = asRecord(
        await daemonRequest(
          "GET",
          `documents?conversationId=${encodeURIComponent(conversationId)}`,
        ),
      );
      const documents =
        response == null ? [] : listField(response, "documents");
      const filtered = query
        ? documents.filter((d) =>
            String(d.title).toLowerCase().includes(query.toLowerCase()),
          )
        : documents;
      ok({
        documents: filtered.map((d) => ({
          surface_id: d.surfaceId,
          title: d.title,
          word_count: d.wordCount,
          created_at: d.createdAt,
          updated_at: d.updatedAt,
        })),
      });
      return;
    }

    case "find": {
      const surfaceId = requireArg(args, "surface-id");
      const query = requireArg(args, "query");
      const regex = flagArg(args, "regex");
      if (regex) {
        validateRegexPattern(query);
      }
      const doc = asStoredDocument(
        await daemonRequest(
          "GET",
          `documents/${encodeURIComponent(surfaceId)}`,
        ),
      );
      const result = findMatches(doc.content, query, {
        regex,
        caseSensitive: flagArg(args, "case-sensitive"),
      });
      ok({
        surface_id: doc.surfaceId,
        total_matches: result.totalMatches,
        matches: result.matches.map((m) => ({
          line_number: m.lineNumber,
          line_content: m.lineContent,
          match_start: m.matchStart,
          match_end: m.matchEnd,
          match_text: m.matchText,
        })),
      });
      return;
    }

    case "replace-text": {
      const surfaceId = requireArg(args, "surface-id");
      const find = requireArg(args, "find");
      const replace = optionalArg(args, "replace") ?? "";
      const regex = flagArg(args, "regex");
      if (regex) {
        validateRegexPattern(find);
      }
      const options = {
        regex,
        caseSensitive: flagArg(args, "case-sensitive"),
        maxReplacements: intArg(args, "max-replacements"),
      };

      for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt++) {
        const doc = asStoredDocument(
          await daemonRequest(
            "GET",
            `documents/${encodeURIComponent(surfaceId)}`,
          ),
        );
        const replaced = replaceTextContent(
          doc.content,
          find,
          replace,
          options,
        );
        if (replaced.replacementsMade === 0) {
          ok({
            surface_id: doc.surfaceId,
            replacements_made: 0,
            content_changed: false,
          });
          return;
        }
        const result = asRecord(
          await daemonRequest("POST", "documents", {
            surfaceId: doc.surfaceId,
            conversationId,
            title: doc.title,
            content: replaced.content,
            wordCount: countWords(replaced.content),
            baseRevision: doc.revision,
            author: "assistant",
          }),
        );
        if (result?.success === true) {
          ok({
            surface_id: doc.surfaceId,
            replacements_made: replaced.replacementsMade,
            content_changed: true,
          });
          return;
        }
      }
      printError("Document kept changing during the write; try again");
      return;
    }

    case "delete": {
      const surfaceId = requireArg(args, "surface-id");
      await daemonRequest(
        "DELETE",
        `documents/${encodeURIComponent(surfaceId)}`,
      );
      ok({ surface_id: surfaceId });
      return;
    }

    default:
      printError(`Unknown operation: ${operation}\n\n${DOCUMENTS_USAGE}`);
  }
}

function validateRegexPattern(pattern: string): void {
  const error = regexValidationError(pattern);
  if (error != null) {
    printError(error);
  }
}

// ---------------------------------------------------------------------------
// comments
// ---------------------------------------------------------------------------

const COMMENTS_USAGE = `
comments — read and reply to a document's comments

Operations:
  list     --surface-id <id>                       List open comments
  reply    --surface-id <id> --comment-id <id>     Reply to a comment as the assistant
           --content "…"
  resolve  --surface-id <id> --comment-id <id>     Resolve a comment
`.trim();

async function commentsCommand(
  operation: string | undefined,
  args: Record<string, string | boolean>,
): Promise<void> {
  const conversationId = requireConversationId();
  const surfaceId = requireArg(args, "surface-id");

  switch (operation) {
    case undefined:
    case "--help": {
      printUsage(`${COMMENTS_USAGE}\n`, args);
    }

    case "list": {
      const response = asRecord(
        await daemonRequest(
          "GET",
          `documents/${encodeURIComponent(surfaceId)}/comments?status=open`,
        ),
      );
      const comments = response == null ? [] : listField(response, "comments");
      ok({
        surface_id: surfaceId,
        comments: comments.map((c) => ({
          id: c.id,
          author: c.author,
          content: c.content,
          anchor_start: c.anchorStart,
          anchor_end: c.anchorEnd,
          anchor_text: c.anchorText,
          parent_comment_id: c.parentCommentId,
          status: c.status,
          created_at: c.createdAt,
          updated_at: c.updatedAt,
        })),
      });
      return;
    }

    case "reply": {
      const commentId = requireArg(args, "comment-id");
      const parent = asRecord(
        await daemonRequest(
          "GET",
          `documents/${encodeURIComponent(surfaceId)}/comments?status=all`,
        ),
      );
      const comments = parent == null ? [] : listField(parent, "comments");
      if (!comments.some((c) => c.id === commentId)) {
        printError("Parent comment not found on this document");
      }
      const reply = asRecord(
        await daemonRequest(
          "POST",
          `documents/${encodeURIComponent(surfaceId)}/comments`,
          {
            conversationId,
            content: requireArg(args, "content"),
            author: "assistant",
            parentCommentId: commentId,
          },
        ),
      );
      if (reply == null) {
        printError("Comment could not be created");
      }
      ok({
        comment: {
          id: reply.id,
          surface_id: surfaceId,
          author: reply.author,
          content: reply.content,
          parent_comment_id: reply.parentCommentId,
          status: reply.status,
          created_at: reply.createdAt,
          updated_at: reply.updatedAt,
        },
      });
      return;
    }

    case "resolve": {
      const commentId = requireArg(args, "comment-id");
      await daemonRequest(
        "PATCH",
        `documents/${encodeURIComponent(surfaceId)}/comments/${encodeURIComponent(commentId)}`,
        { status: "resolved", resolvedBy: "assistant" },
      );
      ok({ success: true, comment_id: commentId, message: "Comment resolved" });
      return;
    }

    default:
      printError(`Unknown operation: ${operation}\n\n${COMMENTS_USAGE}`);
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

const USAGE = `
cli.ts — the document-editor skill's entry point

Usage: bun cli.ts <group> <operation> [flags]

Groups:
  documents   create, read, edit, search, and delete documents
  comments    read and reply to a document's comments

Run "bun cli.ts <group> --help" for a group's operations.
`.trim();

export async function main(
  argv: string[] = process.argv.slice(2),
): Promise<void> {
  const args = parseArgs(argv);
  const group = argv[0];

  if (group === undefined || group === "--help") {
    printUsage(`${USAGE}\n`, args);
  }

  switch (group) {
    case "documents":
      await documentsCommand(argv[1], args);
      return;
    case "comments":
      await commentsCommand(argv[1], args);
      return;
    default:
      printError(`Unknown group: ${group}\n\n${USAGE}`);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    printError(err instanceof Error ? err.message : String(err));
  });
}
