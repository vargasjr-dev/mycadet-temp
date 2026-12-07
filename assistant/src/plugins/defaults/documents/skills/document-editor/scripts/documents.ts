#!/usr/bin/env bun

/**
 * Document operations for the document-editor skill.
 *
 * Usage: bun documents.ts <operation> [flags] — see `--help` or SKILL.md.
 */

import {
  asRecord,
  flagArg,
  intArg,
  listField,
  ok,
  optionalArg,
  parseArgs,
  printError,
  printUsage,
  requireArg,
  requireConversationId,
} from "./lib/common.js";
import { daemonRequest } from "./lib/daemon.js";

const USAGE = `
documents.ts — create, read, edit, search, and delete documents

Operations:
  create    [--title "…"] [--content "…"]       Create (opens the editor panel)
  read      --surface-id <id>                    Print a document's full content
  update    [--surface-id <id>] --content "…"    Append (default) or replace content
            [--mode append|replace]
  list      [--query "…"]                        List documents (title substring filter)
  find      --surface-id <id> --query "…"        Find literal/regex matches
            [--regex] [--case-sensitive]
  replace-text --surface-id <id> --find "…" --replace "…"
            [--regex] [--case-sensitive] [--max-replacements N]
  delete    --surface-id <id>                    Delete a document
  open      --surface-id <id>                    Open a document in the editor panel
`.trim();

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const operation = process.argv[2];

  if (operation === undefined || operation === "--help") {
    printUsage(`${USAGE}\n`, args);
  }

  const conversationId = requireConversationId();

  switch (operation) {
    case "create": {
      const data = await daemonRequest("POST", "document-skill/create", {
        conversationId,
        title: optionalArg(args, "title"),
        initialContent: optionalArg(args, "content"),
      });
      ok(data);
      break;
    }

    case "read": {
      const doc = asRecord(
        await daemonRequest(
          "GET",
          `document-skill/${encodeURIComponent(requireArg(args, "surface-id"))}/read?conversationId=${encodeURIComponent(conversationId)}`,
        ),
      );
      if (doc == null) {
        printError("Document not found");
      }
      ok({
        surface_id: doc.surfaceId,
        title: doc.title,
        content: doc.content,
        word_count: doc.wordCount,
        updated_at: doc.updatedAt,
      });
      break;
    }

    case "update": {
      const data = await daemonRequest("POST", "document-skill/update", {
        conversationId,
        surfaceId: optionalArg(args, "surface-id"),
        content: requireArg(args, "content"),
        mode: optionalArg(args, "mode"),
      });
      ok(data);
      break;
    }

    case "list": {
      const query = optionalArg(args, "query");
      const response = asRecord(
        await daemonRequest(
          "GET",
          `document-skill/list?conversationId=${encodeURIComponent(conversationId)}${query ? `&query=${encodeURIComponent(query)}` : ""}`,
        ),
      );
      const documents =
        response == null ? [] : listField(response, "documents");
      ok({
        documents: documents.map((d) => ({
          surface_id: d.surfaceId,
          title: d.title,
          word_count: d.wordCount,
          created_at: d.createdAt,
          updated_at: d.updatedAt,
        })),
      });
      break;
    }

    case "find": {
      const data = await daemonRequest(
        "POST",
        `document-skill/${encodeURIComponent(requireArg(args, "surface-id"))}/find`,
        {
          conversationId,
          query: requireArg(args, "query"),
          regex: flagArg(args, "regex"),
          caseSensitive: flagArg(args, "case-sensitive"),
        },
      );
      ok(data);
      break;
    }

    case "replace-text": {
      const data = await daemonRequest(
        "POST",
        `document-skill/${encodeURIComponent(requireArg(args, "surface-id"))}/replace-text`,
        {
          conversationId,
          find: requireArg(args, "find"),
          replace: optionalArg(args, "replace") ?? "",
          regex: flagArg(args, "regex"),
          caseSensitive: flagArg(args, "case-sensitive"),
          maxReplacements: intArg(args, "max-replacements"),
        },
      );
      ok(data);
      break;
    }

    case "delete": {
      const data = await daemonRequest(
        "DELETE",
        `document-skill/${encodeURIComponent(requireArg(args, "surface-id"))}?conversationId=${encodeURIComponent(conversationId)}`,
      );
      ok(data);
      break;
    }

    case "open": {
      const data = await daemonRequest(
        "POST",
        `document-skill/${encodeURIComponent(requireArg(args, "surface-id"))}/open`,
        { conversationId },
      );
      ok(data);
      break;
    }

    default:
      printError(`Unknown operation: ${operation}\n\n${USAGE}`);
  }
}

main().catch((err) => {
  printError(err instanceof Error ? err.message : String(err));
});
