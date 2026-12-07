#!/usr/bin/env bun

/**
 * Comment operations for the document-editor skill.
 *
 * Usage: bun comments.ts <operation> [flags] — see `--help` or SKILL.md.
 */

import {
  asRecord,
  listField,
  ok,
  parseArgs,
  printError,
  printUsage,
  requireArg,
  requireConversationId,
} from "./lib/common.js";
import { daemonRequest } from "./lib/daemon.js";

const USAGE = `
comments.ts — read and reply to a document's comments

Operations:
  list     --surface-id <id>                       List open comments
  reply    --surface-id <id> --comment-id <id>     Reply to a comment as the assistant
           --content "…"
  resolve  --surface-id <id> --comment-id <id>     Resolve a comment
`.trim();

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const operation = process.argv[2];

  if (operation === undefined || operation === "--help") {
    printUsage(`${USAGE}\n`, args);
  }

  const conversationId = requireConversationId();
  const surfaceId = requireArg(args, "surface-id");

  switch (operation) {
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
      break;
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
      break;
    }

    case "resolve": {
      const commentId = requireArg(args, "comment-id");
      await daemonRequest(
        "PATCH",
        `documents/${encodeURIComponent(surfaceId)}/comments/${encodeURIComponent(commentId)}`,
        { status: "resolved", resolvedBy: "assistant" },
      );
      ok({ success: true, comment_id: commentId, message: "Comment resolved" });
      break;
    }

    default:
      printError(`Unknown operation: ${operation}\n\n${USAGE}`);
  }
}

main().catch((err) => {
  printError(err instanceof Error ? err.message : String(err));
});
