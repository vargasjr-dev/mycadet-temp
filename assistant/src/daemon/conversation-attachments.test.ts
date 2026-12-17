import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { setConfig } from "../__tests__/helpers/set-config.js";
import { collectImageManifest } from "../context/compactor.js";
import * as checker from "../permissions/checker.js";
import type { PermissionPrompter } from "../permissions/prompter.js";
import {
  createInlineAttachment,
  getAttachmentsForMessage,
  getFilePathForAttachment,
  linkAttachmentToMessage,
} from "../persistence/attachments-store.js";
import {
  addMessage,
  createConversation,
  getMessageById,
  parseMessageMetadata,
} from "../persistence/conversation-crud.js";
import { getConversationDirPath } from "../persistence/conversation-directories.js";
import { syncMessageToDisk } from "../persistence/conversation-disk-view.js";
import { computerUseScreenshotAttachmentIdsFromMetadata } from "../persistence/conversation-types.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import { rawGet } from "../persistence/raw-query.js";
import type { ImageContent } from "../providers/types.js";
import { getLogger } from "../util/logger.js";
import { recoverConversationsFromDiskViewMigration } from "../workspace/migrations/028-recover-conversations-from-disk-view.js";
import type { AssistantAttachmentDraft } from "./assistant-attachments.js";
import * as attachmentHelpers from "./assistant-attachments.js";
import {
  approveHostAttachmentRead,
  resolveAssistantAttachments,
} from "./conversation-attachments.js";
import { settleTurnContent } from "./conversation-turn-finalize.js";
type AssistantAttachmentsStubs = Pick<
  typeof attachmentHelpers,
  | "resolveDirectives"
  | "contentBlocksToDrafts"
  | "deduplicateDrafts"
  | "validateDrafts"
>;

function stubAttachments(stubs: AssistantAttachmentsStubs) {
  spyOn(attachmentHelpers, "resolveDirectives").mockImplementation(
    stubs.resolveDirectives,
  );
  spyOn(attachmentHelpers, "contentBlocksToDrafts").mockImplementation(
    stubs.contentBlocksToDrafts,
  );
  spyOn(attachmentHelpers, "deduplicateDrafts").mockImplementation(
    stubs.deduplicateDrafts,
  );
  spyOn(attachmentHelpers, "validateDrafts").mockImplementation(
    stubs.validateDrafts,
  );
}
await initializeDb();

function resetTables() {
  const db = getDb();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

/**
 * Create a base64 string of approximately `bytes` decoded size.
 */
function makeBase64(bytes: number): string {
  const buf = Buffer.alloc(bytes, 0x41); // fill with 'A'
  return buf.toString("base64");
}

// ---------------------------------------------------------------------------
// resolveAssistantAttachments — all attachments are now file-backed
// ---------------------------------------------------------------------------

describe("resolveAssistantAttachments", () => {
  afterEach(() => {
    mock.restore();
  });
  beforeEach(() => {
    resetTables();
  });

  test("small attachments are stored on disk via uploadAttachment", async () => {
    const conv = createConversation("test-conv");
    const msg = await addMessage(conv.id, "assistant", "hello");

    const smallSize = 2 * 1024 * 1024; // 2 MB
    const dataBase64 = makeBase64(smallSize);

    const draft: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "small-image.png",
      mimeType: "image/png",
      dataBase64,
      sizeBytes: smallSize,
      kind: "image",
    };

    stubAttachments({
      resolveDirectives: () =>
        Promise.resolve({ drafts: [draft], warnings: [] }),
      contentBlocksToDrafts: () => [],
      deduplicateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => d,
      validateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => ({
        accepted: d,
        warnings: [],
      }),
    });

    const result = await resolveAssistantAttachments(
      [
        {
          source: "sandbox" as const,
          path: "/fake",
          filename: "small-image.png",
          mimeType: "image/png",
        },
      ],
      [],
      [],
      "/tmp",
      async () => true,
      msg.id,
    );

    expect(result.emittedAttachments.length).toBe(1);
    const emitted = result.emittedAttachments[0];
    expect(emitted.id).toBeDefined();
    expect(result.linkedAttachmentIds).toEqual([emitted.id!]);

    // All attachments are file-backed and have a file on disk
    const filePath = getFilePathForAttachment(emitted.id!);
    expect(filePath).not.toBeNull();
    expect(existsSync(filePath!)).toBe(true);

    // fileBacked flag is always true now
    expect(emitted.fileBacked).toBe(true);
  });

  test("large attachments are stored on disk with file path", async () => {
    const conv = createConversation("test-conv-large");
    const msg = await addMessage(conv.id, "assistant", "hello");

    const largeSize = 10 * 1024 * 1024; // 10 MB
    const dataBase64 = makeBase64(largeSize);

    const draft: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "big-video.mov",
      mimeType: "video/quicktime",
      dataBase64,
      sizeBytes: largeSize,
      kind: "video",
    };

    stubAttachments({
      resolveDirectives: () =>
        Promise.resolve({ drafts: [draft], warnings: [] }),
      contentBlocksToDrafts: () => [],
      deduplicateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => d,
      validateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => ({
        accepted: d,
        warnings: [],
      }),
    });

    const result = await resolveAssistantAttachments(
      [
        {
          source: "sandbox" as const,
          path: "/fake",
          filename: "big-video.mov",
          mimeType: "video/quicktime",
        },
      ],
      [],
      [],
      "/tmp",
      async () => true,
      msg.id,
    );

    expect(result.emittedAttachments.length).toBe(1);
    const emitted = result.emittedAttachments[0];
    expect(emitted.id).toBeDefined();

    // Verify the file exists on disk at the expected path
    const filePath = getFilePathForAttachment(emitted.id!);
    expect(filePath).not.toBeNull();
    expect(filePath!).toContain("attachments");
    expect(filePath!).toContain("big-video.mov");
    expect(existsSync(filePath!)).toBe(true);

    // fileBacked flag is always true now
    expect(emitted.fileBacked).toBe(true);
  });

  test("persistedFiles carries only directives that resolved and persisted", async () => {
    const conv = createConversation("test-conv-persisted");
    const msg = await addMessage(conv.id, "assistant", "hello");

    const accepted: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "plan.md",
      mimeType: "text/markdown",
      dataBase64: makeBase64(64),
      sizeBytes: 64,
      kind: "document",
      sourcePath: "notes/plan.md",
    };
    const oversized: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "huge.bin",
      mimeType: "application/octet-stream",
      dataBase64: makeBase64(64),
      sizeBytes: 64,
      kind: "document",
      sourcePath: "notes/huge.bin",
    };
    const toolBlock: AssistantAttachmentDraft = {
      sourceType: "tool_block",
      filename: "tool-output.png",
      mimeType: "image/png",
      dataBase64: makeBase64(64),
      sizeBytes: 64,
      kind: "image",
    };

    stubAttachments({
      // The missing file's directive produces a warning and no draft.
      resolveDirectives: () =>
        Promise.resolve({
          drafts: [accepted, oversized],
          warnings: [
            'Skipped sandbox attachment "notes/missing.md": file not found.',
          ],
        }),
      contentBlocksToDrafts: () => [toolBlock],
      deduplicateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => d,
      validateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => ({
        accepted: d.filter((draft) => draft.filename !== "huge.bin"),
        warnings: ['Skipped attachment "huge.bin": too large.'],
      }),
    });

    const result = await resolveAssistantAttachments(
      [
        {
          source: "sandbox" as const,
          path: "notes/plan.md",
          filename: "plan.md",
          mimeType: "text/markdown",
        },
        {
          source: "sandbox" as const,
          path: "notes/missing.md",
          filename: undefined,
          mimeType: undefined,
        },
        {
          source: "sandbox" as const,
          path: "notes/huge.bin",
          filename: undefined,
          mimeType: undefined,
        },
      ],
      [
        {
          type: "image",
          source: { type: "base64", media_type: "image/png", data: "" },
        },
      ],
      [],
      "/tmp",
      async () => true,
      msg.id,
    );

    // The rejected directive, the failed validation, and the tool block
    // (which has no file of its own) are all absent.
    expect(result.persistedFiles).toEqual([
      {
        sourcePath: "notes/plan.md",
        displayName: "plan.md",
        sourceType: "sandbox_file",
      },
    ]);
    expect(result.linkedAttachmentIds).toHaveLength(2);
    expect(result.linkedAttachmentIds).toEqual(
      result.emittedAttachments.map((attachment) => attachment.id!),
    );
  });

  test("persistedFiles is empty when there is no message to persist against", async () => {
    const accepted: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "plan.md",
      mimeType: "text/markdown",
      dataBase64: makeBase64(64),
      sizeBytes: 64,
      kind: "document",
      sourcePath: "notes/plan.md",
    };

    stubAttachments({
      resolveDirectives: () =>
        Promise.resolve({ drafts: [accepted], warnings: [] }),
      contentBlocksToDrafts: () => [],
      deduplicateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => d,
      validateDrafts: <T extends AssistantAttachmentDraft>(d: T[]) => ({
        accepted: d,
        warnings: [],
      }),
    });

    // No assistant message id: the draft is emitted for this turn only and
    // nothing is stored, so it is not a persisted file.
    const result = await resolveAssistantAttachments(
      [
        {
          source: "sandbox" as const,
          path: "notes/plan.md",
          filename: "plan.md",
          mimeType: "text/markdown",
        },
      ],
      [],
      [],
      "/tmp",
      async () => true,
      undefined,
    );

    expect(result.emittedAttachments).toHaveLength(1);
    expect(result.persistedFiles).toEqual([]);
    expect(result.linkedAttachmentIds).toEqual([]);
  });

  test("reports only successful links when a later upload is skipped", async () => {
    const conv = createConversation("test-conv-partial-upload");
    const msg = await addMessage(conv.id, "assistant", "hello");
    const valid: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "valid.txt",
      mimeType: "text/plain",
      dataBase64: makeBase64(16),
      sizeBytes: 16,
      kind: "document",
    };
    const invalid: AssistantAttachmentDraft = {
      sourceType: "sandbox_file",
      filename: "invalid.txt",
      mimeType: "text/plain",
      dataBase64: "%%%",
      sizeBytes: 3,
      kind: "document",
    };

    stubAttachments({
      resolveDirectives: () =>
        Promise.resolve({ drafts: [valid, invalid], warnings: [] }),
      contentBlocksToDrafts: () => [],
      deduplicateDrafts: <T extends AssistantAttachmentDraft>(drafts: T[]) =>
        drafts,
      validateDrafts: <T extends AssistantAttachmentDraft>(drafts: T[]) => ({
        accepted: drafts,
        warnings: [],
      }),
    });

    const result = await resolveAssistantAttachments(
      [
        {
          source: "sandbox" as const,
          path: "/fake",
          filename: "valid.txt",
          mimeType: "text/plain",
        },
      ],
      [],
      [],
      "/tmp",
      async () => true,
      msg.id,
    );

    expect(result.emittedAttachments).toHaveLength(1);
    expect(result.linkedAttachmentIds).toEqual([
      result.emittedAttachments[0]!.id!,
    ]);
    expect(result.directiveWarnings).toContain(
      "Attachment invalid.txt skipped: Invalid base64 encoding",
    );
  });
});

describe("approveHostAttachmentRead", () => {
  afterEach(() => {
    mock.restore();
  });
  beforeEach(() => {
    resetTables();
  });

  test("prompts and allows on allow decision", async () => {
    const checkSpy = spyOn(checker, "check");
    const conversation = createConversation("attachment-host-gate");
    const promptSpy = mock<PermissionPrompter["prompt"]>(async () => ({
      decision: "allow",
    }));

    const allowed = await approveHostAttachmentRead(
      "/tmp/example.txt",
      "/tmp",
      { prompt: promptSpy },
      conversation.id,
      false,
    );

    expect(allowed).toBe(true);
    expect(checkSpy).not.toHaveBeenCalled();

    const call = promptSpy.mock.calls[0];
    expect(call[3]).toEqual([]);
    expect(call[4]).toEqual([]);
    expect(call[8]).toBe(false); // persistentDecisionsAllowed
  });

  test("denies when hasNoClient is true without prompting", async () => {
    const conversation = createConversation("attachment-no-client");
    const promptSpy = mock<PermissionPrompter["prompt"]>(async () => ({
      decision: "allow",
    }));

    const allowed = await approveHostAttachmentRead(
      "/tmp/example.txt",
      "/tmp",
      { prompt: promptSpy },
      conversation.id,
      true,
    );

    expect(allowed).toBe(false);
    expect(promptSpy).not.toHaveBeenCalled();
  });
});

const SCREENSHOT_BASE64 = Buffer.from("screenshot").toString("base64");
const rlog = getLogger("computer-use-screenshot-attachments-test");

describe("computer-use screenshot reply placement", () => {
  beforeEach(() => {
    setConfig("memory", { enabled: false });
    resetTables();
  });

  test("links only the final canonical screenshot and reuses it on retry", async () => {
    const conversation = createConversation();
    const earlierToolRow = await addMessage(
      conversation.id,
      "user",
      "earlier tool result",
    );
    const finalToolRow = await addMessage(
      conversation.id,
      "user",
      "final tool result",
    );
    const reply = await addMessage(conversation.id, "assistant", "Done.");
    const earlier = await createInlineAttachment(
      conversation.id,
      conversation.createdAt,
      "computer-use-move.png",
      "image/png",
      Buffer.from("earlier").toString("base64"),
    );
    const final = await createInlineAttachment(
      conversation.id,
      conversation.createdAt,
      "computer-use-click.png",
      "image/png",
      SCREENSHOT_BASE64,
    );
    linkAttachmentToMessage(earlierToolRow.id, earlier.id, 0);
    linkAttachmentToMessage(finalToolRow.id, final.id, 0);
    const finalBlock: ImageContent = {
      type: "image",
      source: {
        type: "workspace_ref",
        media_type: "image/png",
        attachmentId: final.id,
        sizeBytes: final.sizeBytes,
        filename: "computer-use-click.png",
      },
    };

    const resolve = () =>
      resolveAssistantAttachments(
        [],
        [],
        [],
        tmpdir(),
        async () => true,
        reply.id,
        undefined,
        { toolName: "computer_use_click", block: finalBlock },
      );
    const first = await resolve();
    const retry = await resolve();

    expect(
      getAttachmentsForMessage(earlierToolRow.id).map((a) => a.id),
    ).toEqual([earlier.id]);
    expect(getAttachmentsForMessage(finalToolRow.id).map((a) => a.id)).toEqual([
      final.id,
    ]);
    expect(getAttachmentsForMessage(reply.id).map((a) => a.id)).toEqual([
      final.id,
    ]);
    expect(first.emittedAttachments).toEqual([
      expect.objectContaining({
        id: final.id,
        computerUseScreenshot: true,
      }),
    ]);
    expect(retry.emittedAttachments).toEqual([
      expect.objectContaining({
        id: final.id,
        computerUseScreenshot: true,
      }),
    ]);
    expect(first.linkedAttachmentIds).toEqual([final.id]);
    expect(retry.linkedAttachmentIds).toEqual([final.id]);
    expect(
      computerUseScreenshotAttachmentIdsFromMetadata(
        parseMessageMetadata(getMessageById(reply.id)?.metadata ?? null),
      ),
    ).toEqual([final.id]);
    const physicalCount = rawGet<{ count: number }>(
      "test:countComputerUseAttachments",
      "SELECT COUNT(*) AS count FROM attachments",
    );
    expect(physicalCount?.count).toBe(2);

    const manifestIds = collectImageManifest(conversation.id, "guardian").map(
      (entry) => entry.attachmentId,
    );
    expect(manifestIds).toEqual([earlier.id, final.id, final.id]);
    expect(new Set(manifestIds)).toEqual(new Set([earlier.id, final.id]));

    syncMessageToDisk(
      conversation.id,
      earlierToolRow.id,
      conversation.createdAt,
    );
    syncMessageToDisk(conversation.id, finalToolRow.id, conversation.createdAt);
    syncMessageToDisk(conversation.id, reply.id, conversation.createdAt);
    const diskDir = getConversationDirPath(
      conversation.id,
      conversation.createdAt,
    );
    const diskRows = readFileSync(`${diskDir}/messages.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) =>
        z
          .looseObject({ attachments: z.array(z.string()).optional() })
          .parse(JSON.parse(line)),
      );
    expect(diskRows.map((row) => row.attachments?.length ?? 0)).toEqual([
      1, 1, 1,
    ]);
    rmSync(diskDir, { recursive: true, force: true });
  });

  test("keeps explicit attachment intent unflagged when content matches", async () => {
    const conversation = createConversation();
    const toolRow = await addMessage(conversation.id, "user", "tool result");
    const reply = await addMessage(conversation.id, "assistant", "Done.");
    const canonical = await createInlineAttachment(
      conversation.id,
      conversation.createdAt,
      "computer-use-click.png",
      "image/png",
      SCREENSHOT_BASE64,
    );
    linkAttachmentToMessage(toolRow.id, canonical.id, 0);
    const workingDir = mkdtempSync(join(tmpdir(), "cadet-cu-explicit-"));
    writeFileSync(join(workingDir, "selected.png"), "screenshot");

    try {
      const result = await resolveAssistantAttachments(
        [
          {
            source: "sandbox",
            path: "selected.png",
            filename: "selected.png",
            mimeType: "image/png",
          },
        ],
        [],
        [],
        workingDir,
        async () => true,
        reply.id,
        undefined,
        {
          toolName: "computer_use_click",
          block: {
            type: "image",
            source: {
              type: "workspace_ref",
              media_type: "image/png",
              attachmentId: canonical.id,
              sizeBytes: canonical.sizeBytes,
              filename: "computer-use-click.png",
            },
          },
        },
      );

      const replyAttachments = getAttachmentsForMessage(reply.id);
      expect(replyAttachments).toHaveLength(1);
      expect(replyAttachments[0]?.id).not.toBe(canonical.id);
      expect(
        result.emittedAttachments[0]?.computerUseScreenshot,
      ).toBeUndefined();
      expect(result.linkedAttachmentIds).toEqual([replyAttachments[0]!.id]);
      expect(
        computerUseScreenshotAttachmentIdsFromMetadata(
          parseMessageMetadata(getMessageById(reply.id)?.metadata ?? null),
        ),
      ).toEqual([]);
    } finally {
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  test("keeps unresolved inline fallback visible and unflagged", async () => {
    const conversation = createConversation();
    const reply = await addMessage(conversation.id, "assistant", "Done.");
    const result = await resolveAssistantAttachments(
      [],
      [],
      [],
      tmpdir(),
      async () => true,
      reply.id,
      undefined,
      {
        toolName: "computer_use_click",
        block: {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: SCREENSHOT_BASE64,
          },
        },
      },
    );

    expect(result.emittedAttachments).toHaveLength(1);
    expect(result.emittedAttachments[0]?.computerUseScreenshot).toBeUndefined();
    expect(result.computerUseScreenshotAttachmentIds).toEqual([]);
    expect(result.linkedAttachmentIds).toEqual([
      result.emittedAttachments[0]!.id!,
    ]);
    expect(getAttachmentsForMessage(reply.id)).toHaveLength(1);
  });

  test("reports an ordinary tool attachment only after linking it", async () => {
    const conversation = createConversation();
    const reply = await addMessage(conversation.id, "assistant", "Done.");
    const result = await resolveAssistantAttachments(
      [],
      [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: SCREENSHOT_BASE64,
          },
        },
      ],
      [],
      tmpdir(),
      async () => true,
      reply.id,
      new Map([[0, "browser_screenshot"]]),
    );

    expect(result.computerUseScreenshotAttachmentIds).toEqual([]);
    expect(result.linkedAttachmentIds).toEqual([
      result.emittedAttachments[0]!.id!,
    ]);
    expect(getAttachmentsForMessage(reply.id)).toHaveLength(1);
  });

  test("reports no linked attachments when resolution has no drafts", async () => {
    const conversation = createConversation();
    const reply = await addMessage(conversation.id, "assistant", "Done.");
    const result = await resolveAssistantAttachments(
      [],
      [],
      [],
      tmpdir(),
      async () => true,
      reply.id,
    );

    expect(result.assistantAttachments).toEqual([]);
    expect(result.linkedAttachmentIds).toEqual([]);
    expect(getAttachmentsForMessage(reply.id)).toEqual([]);
  });

  test("exports and recovers the final screenshot reply once", async () => {
    const conversation = createConversation();
    const reply = await addMessage(conversation.id, "assistant", "Done.");
    const diskDir = getConversationDirPath(
      conversation.id,
      conversation.createdAt,
    );

    try {
      await settleTurnContent({
        ctx: { conversationId: conversation.id, messages: [] },
        state: {
          lastAssistantMessageId: reply.id,
          assistantMessageIdsToSync: new Set([reply.id]),
          inflightWriters: new Map(),
        },
        rlog,
      });

      const diskRows = readFileSync(`${diskDir}/messages.jsonl`, "utf8")
        .trim()
        .split("\n");
      expect(diskRows).toHaveLength(1);

      resetTables();
      recoverConversationsFromDiskViewMigration.run(
        process.env.CADET_WORKSPACE_DIR!,
      );
      const recovered = rawGet<{ count: number }>(
        "test:countRecoveredFinalScreenshotReplies",
        "SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ? AND role = 'assistant'",
        conversation.id,
      );
      expect(recovered?.count).toBe(1);
    } finally {
      rmSync(diskDir, { recursive: true, force: true });
    }
  });

  test("exports and recovers an earlier delivered reply and final private row once each", async () => {
    const conversation = createConversation();
    const deliveredReply = await addMessage(
      conversation.id,
      "assistant",
      "Here is the result.",
    );
    const finalPrivateRow = await addMessage(
      conversation.id,
      "assistant",
      "Finished delivery.",
    );
    const screenshot = await createInlineAttachment(
      conversation.id,
      conversation.createdAt,
      "computer-use-click.png",
      "image/png",
      SCREENSHOT_BASE64,
    );
    linkAttachmentToMessage(deliveredReply.id, screenshot.id, 0);
    const diskDir = getConversationDirPath(
      conversation.id,
      conversation.createdAt,
    );

    try {
      await settleTurnContent({
        ctx: { conversationId: conversation.id, messages: [] },
        state: {
          lastAssistantMessageId: finalPrivateRow.id,
          assistantMessageIdsToSync: new Set([deliveredReply.id]),
          inflightWriters: new Map(),
        },
        rlog,
      });

      const diskRows = readFileSync(`${diskDir}/messages.jsonl`, "utf8")
        .trim()
        .split("\n")
        .map((line) =>
          z
            .looseObject({
              content: z.string().optional(),
              attachments: z.array(z.string()).optional(),
            })
            .parse(JSON.parse(line)),
        );
      expect(diskRows.map((row) => row.content)).toEqual([
        "Here is the result.",
        "Finished delivery.",
      ]);
      expect(diskRows.map((row) => row.attachments?.length ?? 0)).toEqual([
        1, 0,
      ]);

      resetTables();
      recoverConversationsFromDiskViewMigration.run(
        process.env.CADET_WORKSPACE_DIR!,
      );
      const recovered = rawGet<{ count: number }>(
        "test:countRecoveredDeliveredAndPrivateRows",
        "SELECT COUNT(*) AS count FROM messages WHERE conversation_id = ? AND role = 'assistant'",
        conversation.id,
      );
      expect(recovered?.count).toBe(2);
    } finally {
      rmSync(diskDir, { recursive: true, force: true });
    }
  });
});
