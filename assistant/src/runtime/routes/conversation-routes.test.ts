import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import {
  fakeHeifHeaderBytes,
  makeHeicFixtureBytes,
} from "../../__tests__/heic-fixture.js";
import { callHandler } from "../../__tests__/helpers/call-route-handler.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import {
  asConversation,
  mockMessageQueue,
} from "../../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { ConversationMessageSchema } from "../../api/responses/conversation-message.js";
import type { QueuedMessage } from "../../daemon/conversation-queue-manager.js";
import {
  clearConversations,
  setConversation,
} from "../../daemon/conversation-registry.js";
import { getEffectiveEnabledPluginSet } from "../../daemon/conversation-tool-setup.js";
import type { ConversationCreateOptions } from "../../daemon/handlers/shared.js";
import * as identity from "../../daemon/identity-helpers.js";
import * as relationshipState from "../../home/relationship-state-writer.js";
import { MESSAGE_KEYS } from "../../i18n/index.js";
import { writeSlackMetadata } from "../../messaging/providers/slack/message-metadata.js";
import {
  linkAttachmentToMessage,
  uploadAttachment,
} from "../../persistence/attachments-store.js";
import {
  _setPaginationScanCapForTesting,
  addMessage,
  createConversation,
  getMaxPersistedConversationSeq,
  getMessageById,
  getMessages,
  recordConversationPersistedSeq,
  setConversationProcessingStartedAt,
  updateMessageMetadata,
} from "../../persistence/conversation-crud.js";
import {
  COMPUTER_USE_SCREENSHOT_ATTACHMENT_IDS_KEY,
  NO_RESPONSE_MESSAGE_KIND,
  PROVIDER_ERROR_MESSAGE_KIND,
  SYSTEM_CARD_MESSAGE_KIND,
} from "../../persistence/conversation-types.js";
import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { rawRun } from "../../persistence/raw-query.js";
import { messages } from "../../persistence/schema/conversations.js";
import {
  MEMORY_RETROSPECTIVE_FORK_SOURCE,
  MEMORY_RETROSPECTIVE_INSTRUCTION_KIND,
} from "../../plugins/defaults/memory/memory-retrospective-constants.js";
import { normalizeOnboardingContext } from "../../prompts/normalize-onboarding.js";
import * as personaResolver from "../../prompts/persona-resolver.js";
import type { Message } from "../../providers/types.js";
import { AssistantEventHub } from "../assistant-event-hub.js";
import {
  _resetStreamStateForTesting,
  getCurrentSeq,
  stampAndBuffer,
} from "../assistant-stream-state.js";
import type { AuthContext } from "../auth/types.js";
import {
  handleListMessages,
  handleSendMessage,
  persistOnboardingArtifacts,
} from "./conversation-routes.js";
import { BadRequestError } from "./errors.js";

setConfig("memory", { enabled: false });
setConfig("slack", { teamId: "T123", teamUrl: "https://example.slack.com/" });
await initializeDb();

function resetTables() {
  const db = getDb();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

function createTestArgs(conversationId: string) {
  return {
    queryParams: { conversationId },
  };
}

/**
 * Insert an attachment row directly, bypassing upload-time HEIF
 * normalization — simulates rows stored before normalization existed (or
 * where conversion was unavailable).
 */
function insertLegacyAttachmentRow(
  messageId: string,
  filename: string,
  mimeType: string,
  dataBase64: string,
  kind = "image",
): string {
  const id = randomUUID();
  rawRun(
    "test:insertAttachment",
    `INSERT INTO attachments (id, original_filename, mime_type, size_bytes, kind, data_base64, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    filename,
    mimeType,
    Buffer.from(dataBase64, "base64").length,
    kind,
    dataBase64,
    Date.now(),
  );
  linkAttachmentToMessage(messageId, id, 0);
  return id;
}

const IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";
const DOC_BASE64 = "JVBERi0xLjQKMSAwIG9iago8PAovVHlwZSAvQ2F0YWxvZwo";

describe("handleListMessages attachments", () => {
  beforeEach(resetTables);

  test("user message image attachments include base64 data", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "check this image" }]),
    );
    const stored = await uploadAttachment(
      "photo.png",
      "image/png",
      IMAGE_BASE64,
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    const attachments = body.messages[0].attachments;
    expect(attachments).toBeDefined();
    expect(attachments).toHaveLength(1);
    expect(attachments![0].mimeType).toBe("image/png");
    expect(attachments![0].data).toBe(IMAGE_BASE64);
  });

  test("user message non-image attachments stay metadata-only", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "check this doc" }]),
    );
    const stored = await uploadAttachment(
      "report.pdf",
      "application/pdf",
      DOC_BASE64,
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    const attachments = body.messages[0].attachments;
    expect(attachments).toBeDefined();
    expect(attachments).toHaveLength(1);
    expect(attachments![0].mimeType).toBe("application/pdf");
    // Non-image attachments should NOT include base64 data
    expect(attachments![0].data).toBeUndefined();
  });

  test("assistant message image attachments include base64 data", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "here is an image" }]),
    );
    const stored = await uploadAttachment(
      "result.png",
      "image/png",
      IMAGE_BASE64,
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    const attachments = body.messages[0].attachments;
    expect(attachments).toBeDefined();
    expect(attachments).toHaveLength(1);
    expect(attachments![0].mimeType).toBe("image/png");
    // Assistant image attachments include base64 data for inline rendering
    expect(attachments![0].data).toBe(IMAGE_BASE64);
  });

  test("user message with mixed attachments only inlines images", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "here are files" }]),
    );
    const imgStored = await uploadAttachment(
      "photo.png",
      "image/png",
      IMAGE_BASE64,
    );
    const docStored = await uploadAttachment(
      "doc.pdf",
      "application/pdf",
      DOC_BASE64,
    );
    linkAttachmentToMessage(msg.id, imgStored.id, 0);
    linkAttachmentToMessage(msg.id, docStored.id, 1);

    const body = await handleListMessages(createTestArgs(conv.id));

    const attachments = body.messages[0].attachments!;
    expect(attachments).toHaveLength(2);

    const imgAtt = attachments.find((a) => a.mimeType === "image/png");
    const docAtt = attachments.find((a) => a.mimeType === "application/pdf");
    expect(imgAtt!.data).toBe(IMAGE_BASE64);
    expect(docAtt!.data).toBeUndefined();
  });

  test("contentBlocks attachment blocks are metadata-only references", async () => {
    // The flat `attachments` array is the sole payload carrier. An inline
    // file-block ref places an `attachment` block in `contentBlocks`, but
    // that block must reference the row by id without repeating its base64:
    // duplicating it doubles every image in the response and in client
    // memory.
    const conv = createConversation();
    const stored = await uploadAttachment(
      "photo.png",
      "image/png",
      IMAGE_BASE64,
    );
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "text", text: "check this image" },
        {
          type: "file",
          source: { type: "workspace_ref", attachmentId: stored.id },
          filename: "photo.png",
          media_type: "image/png",
        },
      ]),
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    const row = body.messages[0];

    // Payload ships on the flat array.
    expect(row.attachments).toHaveLength(1);
    expect(row.attachments![0].data).toBe(IMAGE_BASE64);

    // The inline block references the same row without the payload.
    const blocks = (row.contentBlocks ?? []).filter(
      (b) => b.type === "attachment",
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].attachment!.id).toBe(stored.id);
    expect(blocks[0].attachment!.data).toBeUndefined();
    expect(blocks[0].attachment!.thumbnailData).toBeUndefined();
  });

  test("synthesized attachment blocks are metadata-only references", async () => {
    // Directive attachments take the appendix path (no file-block ref), which
    // must strip the payload the same way the inline path does.
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "" }]),
    );
    const stored = await uploadAttachment(
      "output.png",
      "image/png",
      IMAGE_BASE64,
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    const body = await handleListMessages(createTestArgs(conv.id));

    const row = body.messages[0];
    expect(row.attachments![0].data).toBe(IMAGE_BASE64);
    const blocks = (row.contentBlocks ?? []).filter(
      (b) => b.type === "attachment",
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0].attachment!.data).toBeUndefined();
  });

  test("attachment-only assistant message synthesizes contentBlocks", async () => {
    // When the assistant's entire response was a <cadet-attachment/> tag,
    // parseDirectives strips it → cleanText is empty → renderHistoryContent
    // drops the empty text block → contentBlocks is []. The serializer must
    // synthesize attachment blocks from msgAttachments so the client has a
    // block to anchor the attachment chip.
    const conv = createConversation();
    // Persist the post-strip content: an empty text block (what
    // cleanAssistantContent leaves after stripping the directive tag).
    const msg = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "" }]),
    );
    const stored = await uploadAttachment(
      "output.png",
      "image/png",
      IMAGE_BASE64,
    );
    linkAttachmentToMessage(msg.id, stored.id, 0);

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    // Attachments are always on the wire
    expect(body.messages[0].attachments).toBeDefined();
    expect(body.messages[0].attachments).toHaveLength(1);
    // contentBlocks must be synthesized — not omitted
    expect(body.messages[0].contentBlocks).toBeDefined();
    expect(body.messages[0].contentBlocks).toHaveLength(1);
    expect(body.messages[0].contentBlocks?.[0]).toMatchObject({
      type: "attachment",
      attachment: { filename: "output.png" },
    });
  });
});

describe("handleListMessages HEIC display normalization", () => {
  beforeEach(resetTables);

  test("undecodable HEIC data is served unchanged (conversion fallback)", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "photo" }]),
    );
    const heicB64 = fakeHeifHeaderBytes().toString("base64");
    insertLegacyAttachmentRow(msg.id, "IMG_1.HEIC", "image/heic", heicB64);

    const body = await handleListMessages(createTestArgs(conv.id));

    const attachments = body.messages[0].attachments!;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].mimeType).toBe("image/heic");
    expect(attachments[0].data).toBe(heicB64);
  });

  test("octet-stream HEIC stays metadata-only when conversion is unavailable", async () => {
    const conv = createConversation();
    const msg = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "photo" }]),
    );
    // Web-uploader fallback for an empty File.type: HEIC bytes land under
    // application/octet-stream and classify as a document. Fake header bytes
    // never convert, so the row must stay metadata-only rather than ship
    // unrenderable bytes as display data.
    const heicB64 = fakeHeifHeaderBytes().toString("base64");
    insertLegacyAttachmentRow(
      msg.id,
      "IMG_3.HEIC",
      "application/octet-stream",
      heicB64,
      "document",
    );

    const body = await handleListMessages(createTestArgs(conv.id));

    const attachments = body.messages[0].attachments!;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].mimeType).toBe("application/octet-stream");
    expect(attachments[0].kind).toBe("document");
    expect(attachments[0].data).toBeUndefined();
  });

  describe.skipIf(process.platform !== "darwin")(
    "real conversion (sips)",
    () => {
      test("legacy HEIC rows are hydrated as JPEG display data", async () => {
        const heic = makeHeicFixtureBytes();
        expect(heic).not.toBeNull();

        const conv = createConversation();
        const msg = await addMessage(
          conv.id,
          "user",
          JSON.stringify([{ type: "text", text: "photo" }]),
        );
        insertLegacyAttachmentRow(
          msg.id,
          "IMG_2.HEIC",
          "image/heic",
          heic!.toString("base64"),
        );

        const body = await handleListMessages(createTestArgs(conv.id));

        const attachments = body.messages[0].attachments!;
        expect(attachments).toHaveLength(1);
        expect(attachments[0].mimeType).toBe("image/jpeg");
        // JPEG SOI marker (FF D8 FF) base64-encodes to "/9j/".
        expect(attachments[0].data!.startsWith("/9j/")).toBe(true);
        // Metadata keeps describing the stored original, which the content
        // endpoint serves verbatim for downloads.
        expect(attachments[0].filename).toBe("IMG_2.HEIC");
      });

      test("legacy octet-stream HEIC rows hydrate as JPEG display data", async () => {
        const heic = makeHeicFixtureBytes();
        expect(heic).not.toBeNull();

        const conv = createConversation();
        const msg = await addMessage(
          conv.id,
          "user",
          JSON.stringify([{ type: "text", text: "photo" }]),
        );
        // Real HEIC bytes stored under application/octet-stream (empty
        // File.type fallback) and classified as a document — the row is
        // detected by its filename extension and converted for display.
        insertLegacyAttachmentRow(
          msg.id,
          "IMG_4.HEIC",
          "application/octet-stream",
          heic!.toString("base64"),
          "document",
        );

        const body = await handleListMessages(createTestArgs(conv.id));

        const attachments = body.messages[0].attachments!;
        expect(attachments).toHaveLength(1);
        expect(attachments[0].mimeType).toBe("image/jpeg");
        expect(attachments[0].data!.startsWith("/9j/")).toBe(true);
        // The converted row presents as an image so clients render it inline.
        expect(attachments[0].kind).toBe("image");
        // The stored original filename is preserved for verbatim download.
        expect(attachments[0].filename).toBe("IMG_4.HEIC");
      });
    },
  );
});

describe("handleListMessages no_response filtering", () => {
  beforeEach(resetTables);

  test("strips <no_response/> from assistant message content", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "<no_response/>" }]),
    );

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    // textSegments is omitted from payload when empty
    expect(body.messages[0].textSegments).toBeUndefined();
  });

  test("strips <no_response/> but keeps other text segments", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "text", text: "<no_response/>" },
        { type: "text", text: "Real reply." },
      ]),
    );

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].textSegments).toEqual(["Real reply."]);
  });

  test("remaps contentOrder when <no_response/> segment is removed", async () => {
    const conv = createConversation();
    // Simulate: text("<no_response/>") -> tool_use -> tool_result -> text("Answer")
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "text", text: "<no_response/>" },
        {
          type: "tool_use",
          id: "tu1",
          name: "search",
          input: { q: "test" },
        },
        { type: "tool_result", tool_use_id: "tu1", content: "result" },
        { type: "text", text: "Answer" },
      ]),
    );

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].textSegments).toEqual(["Answer"]);
    // text:0 (no_response) should be removed, text:1 remapped to text:0
    expect(body.messages[0].contentOrder).toContain("text:0");
    expect(body.messages[0].contentOrder).not.toContain("text:1");
  });

  test("does not strip <no_response/> from user messages", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "What does <no_response/> do?" }]),
    );

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(1);
    expect(body.messages[0].textSegments).toEqual([
      "What does <no_response/> do?",
    ]);
  });
});

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

function createPaginatedArgs(
  conversationId: string,
  params?: { limit?: string; beforeTimestamp?: string },
) {
  const queryParams: Record<string, string> = { conversationId };
  if (params?.limit !== undefined) {
    queryParams.limit = params.limit;
  }
  if (params?.beforeTimestamp !== undefined) {
    queryParams.beforeTimestamp = params.beforeTimestamp;
  }
  return { queryParams };
}

/** Helper: insert N messages with distinct, increasing timestamps and return them in insertion order. */
async function insertMessages(
  conversationId: string,
  count: number,
): Promise<{ id: string; createdAt: number }[]> {
  const msgs: { id: string; createdAt: number }[] = [];
  for (let i = 0; i < count; i++) {
    const msg = await addMessage(
      conversationId,
      i % 2 === 0 ? "user" : "assistant",
      JSON.stringify([{ type: "text", text: `msg-${i}` }]),
    );
    msgs.push({ id: msg.id, createdAt: msg.createdAt });
  }
  return msgs;
}

describe("handleListMessages pagination", () => {
  beforeEach(resetTables);

  test("no params → all messages, no hasMore field", async () => {
    const conv = createConversation();
    await insertMessages(conv.id, 5);

    const body = await handleListMessages(createTestArgs(conv.id));

    expect(body.messages).toHaveLength(5);
    expect(body.hasMore).toBeUndefined();
    expect(body.oldestTimestamp).toBeUndefined();
    expect(body.oldestMessageId).toBeUndefined();
  });

  test("limit only (no beforeTimestamp) → all messages, no hasMore", async () => {
    const conv = createConversation();
    await insertMessages(conv.id, 5);

    const args = createPaginatedArgs(conv.id, { limit: "3" });
    const body = await handleListMessages(args);

    // Option A: without beforeTimestamp, all messages are returned regardless of limit
    expect(body.messages).toHaveLength(5);
    expect(body.hasMore).toBeUndefined();
  });

  test("beforeTimestamp + limit → correct page of turns with hasMore: true", async () => {
    const conv = createConversation();
    const msgs = await insertMessages(conv.id, 10);

    // Cursor is message[7]'s timestamp; limit=3 counts TURNS — the rows
    // older than the cursor hold turns {0,1} {2,3} {4,5} {6}, so the newest
    // 3 turns span rows 2..6 and the oldest turn's start (msgs[2]) anchors
    // the page.
    const args = createPaginatedArgs(conv.id, {
      beforeTimestamp: String(msgs[7].createdAt),
      limit: "3",
    });
    const body = await handleListMessages(args);

    expect(body.messages).toHaveLength(5);
    expect(body.messages.map((m) => m.id)).toEqual([
      msgs[2].id,
      msgs[3].id,
      msgs[4].id,
      msgs[5].id,
      msgs[6].id,
    ]);
    expect(body.hasMore).toBe(true);
  });

  test("beforeTimestamp is strictly exclusive", async () => {
    const conv = createConversation();
    const msgs = await insertMessages(conv.id, 3);

    // Use message[1]'s exact timestamp as cursor — message[1] should NOT appear
    const args = createPaginatedArgs(conv.id, {
      beforeTimestamp: String(msgs[1].createdAt),
      limit: "10",
    });
    const body = await handleListMessages(args);

    const ids = body.messages.map((m) => m.id);
    expect(ids).toContain(msgs[0].id);
    expect(ids).not.toContain(msgs[1].id);
    expect(ids).not.toContain(msgs[2].id);
  });

  test("hasMore: false when all older messages fit", async () => {
    const conv = createConversation();
    const msgs = await insertMessages(conv.id, 5);

    // beforeTimestamp beyond the last message, limit larger than total count
    const args = createPaginatedArgs(conv.id, {
      beforeTimestamp: String(msgs[4].createdAt + 1),
      limit: "10",
    });
    const body = await handleListMessages(args);

    expect(body.messages).toHaveLength(5);
    expect(body.hasMore).toBe(false);
  });

  test("oldestTimestamp and oldestMessageId match oldest returned message", async () => {
    const conv = createConversation();
    const msgs = await insertMessages(conv.id, 5);

    // Fetch the last 3 turns before a cursor past the end — the conversation
    // only holds 3 turns (5 rows), so everything comes back.
    const args = createPaginatedArgs(conv.id, {
      beforeTimestamp: String(msgs[4].createdAt + 1),
      limit: "3",
    });
    const body = await handleListMessages(args);

    expect(body.messages).toHaveLength(5);
    // Oldest returned message is msgs[0] — the first turn's user row.
    expect(body.oldestTimestamp).toBe(msgs[0].createdAt);
    expect(body.oldestMessageId).toBe(msgs[0].id);
  });

  test("empty / nonexistent conversation → empty messages, no pagination metadata", async () => {
    const args = createPaginatedArgs("nonexistent-conv-id");
    const body = await handleListMessages(args);

    expect(body.messages).toEqual([]);
    expect(body.hasMore).toBeUndefined();
    expect(body.oldestTimestamp).toBeUndefined();
    expect(body.oldestMessageId).toBeUndefined();
  });

  test("invalid limit (NaN) → 400", async () => {
    const conv = createConversation();
    const args = createPaginatedArgs(conv.id, { limit: "abc" });

    await expect(handleListMessages(args)).rejects.toThrow(
      "limit must be a valid number",
    );
  });

  test("invalid beforeTimestamp (NaN) → 400", async () => {
    const conv = createConversation();
    const args = createPaginatedArgs(conv.id, { beforeTimestamp: "abc" });

    await expect(handleListMessages(args)).rejects.toThrow(
      "beforeTimestamp must be a valid number",
    );
  });
});

describe("handleListMessages background-tool completion projection", () => {
  beforeEach(resetTables);

  test("projects backgroundToolCompletion from the wake row metadata", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "run a long command" }]),
    );

    const completion = {
      id: "bg-1",
      toolName: "bash",
      conversationId: conv.id,
      command: "sleep 5 && echo done",
      startedAt: 1000,
      status: "completed" as const,
      exitCode: 0,
      output: "done\n",
      completedAt: 2000,
    };
    // Mirror persistWakeTriggerMessage: a user-role
    // `<background_event source="background-tool">` row carrying the structured
    // completion. The client suppresses it from the transcript via
    // `backgroundEventNotification`.
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        {
          type: "text",
          text: '<background_event source="background-tool">Background command completed (id=bg-1, exit=0):</background_event>',
        },
      ]),
      {
        metadata: {
          kind: "background-event",
          backgroundEventSource: "background-tool",
          automated: true,
          backgroundToolCompletion: completion,
        },
      },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // Every projected message validates against the wire schema.
    for (const message of response.messages) {
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }

    const wakeRow = response.messages.find(
      (m) => m.backgroundToolCompletion !== undefined,
    );
    expect(wakeRow).toBeDefined();
    expect(wakeRow?.backgroundEventNotification).toBe(true);
    expect(wakeRow?.backgroundToolCompletion).toEqual(completion);
  });

  test("omits backgroundToolCompletion when the row carries no completion metadata", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "hi there" }]),
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(2);
    for (const message of response.messages) {
      expect(message.backgroundToolCompletion).toBeUndefined();
      expect(message.backgroundEventNotification).toBeUndefined();
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }
  });
});

describe("handleListMessages camera-frame projection", () => {
  beforeEach(resetTables);
  test.each([
    {
      name: "an ambient keep",
      metadata: { scripted: true, sightFrameAttachmentIds: ["att-keep"] },
      cameraFrame: true,
    },
    {
      name: "a spoken turn carrying a parked frame",
      metadata: {
        sightFrameAttachmentIds: ["att-parked"],
        voiceSessionTurn: true,
      },
      cameraFrame: false,
    },
    {
      name: "a shutter photo",
      metadata: { livePhoto: true, voiceSessionTurn: true, scripted: false },
      cameraFrame: false,
    },
    {
      name: "a plain user row with literal camera-frame text",
      metadata: undefined,
      cameraFrame: false,
    },
    {
      name: "a scripted row with no frame tag",
      metadata: { scripted: true },
      cameraFrame: false,
    },
    {
      name: "a scripted row with an empty frame tag",
      metadata: { scripted: true, sightFrameAttachmentIds: [] },
      cameraFrame: false,
    },
    {
      name: "a scripted row with invalid frame ids",
      metadata: { scripted: true, sightFrameAttachmentIds: [""] },
      cameraFrame: false,
    },
  ])("classifies $name from metadata", async ({ metadata, cameraFrame }) => {
    const conv = createConversation();
    const row = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "(camera frame)" }]),
      { metadata },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(1);
    const projected = response.messages[0]!;
    expect(projected.id).toBe(row.id);
    expect(() => ConversationMessageSchema.parse(projected)).not.toThrow();
    if (cameraFrame) {
      expect(projected.cameraFrame).toBe(true);
    } else {
      expect(projected).not.toHaveProperty("cameraFrame");
    }
    expect(
      ConversationMessageSchema.safeParse({ ...projected, cameraFrame: false })
        .success,
    ).toBe(false);
  });

  test.each(["not-json", "null", "", "{}"])(
    "omits cameraFrame for unreadable or empty metadata %j",
    async (metadata) => {
      const conv = createConversation();
      const row = await addMessage(
        conv.id,
        "user",
        JSON.stringify([{ type: "text", text: "(camera frame)" }]),
      );
      getDb()
        .$client.prepare("UPDATE messages SET metadata = ? WHERE id = ?")
        .run(metadata, row.id);

      const response = await handleListMessages({
        queryParams: { conversationId: conv.id },
      });

      expect(response.messages).toHaveLength(1);
      const projected = response.messages[0]!;
      expect(projected.id).toBe(row.id);
      expect(projected).not.toHaveProperty("cameraFrame");
      expect(() => ConversationMessageSchema.parse(projected)).not.toThrow();
    },
  );
});

describe("handleListMessages clientMessageId", () => {
  beforeEach(resetTables);

  test("echoes the persisted clientMessageId onto the user row", async () => {
    // GIVEN a user message persisted with a client-generated idempotency nonce
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
      { clientMessageId: "nonce-abc", skipIndexing: true },
    );

    // WHEN the messages snapshot is built
    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // THEN the snapshot row carries the nonce back for id-based correlation
    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].role).toBe("user");
    expect(response.messages[0].clientMessageId).toBe("nonce-abc");
  });

  test("localizes persisted assistant keys without rewriting legacy text", async () => {
    const localizedConv = createConversation();
    await addMessage(
      localizedConv.id,
      "assistant",
      JSON.stringify([
        {
          type: "text",
          text: MESSAGE_KEYS.AGENT_LOOP_UNPARSEABLE_TOOL_RETRY_STOP,
        },
      ]),
      { skipIndexing: true },
    );

    const localizedResponse = await handleListMessages({
      queryParams: { conversationId: localizedConv.id },
      headers: { "accept-language": "es" },
    });
    expect(localizedResponse.messages[0]?.textSegments).toEqual([
      "Me detuve después de varias llamadas de herramienta con formato incorrecto para evitar que esta conversación creciera indefinidamente. Inténtalo de nuevo o cambia de modelo si el problema continúa.",
    ]);

    const legacyConv = createConversation();
    const legacy =
      "I stopped after repeated malformed tool calls to keep this conversation from growing indefinitely. Please try again, or switch models if the problem continues.";
    await addMessage(
      legacyConv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: legacy }]),
      { skipIndexing: true },
    );

    const legacyResponse = await handleListMessages({
      queryParams: { conversationId: legacyConv.id },
      headers: { "accept-language": "es" },
    });
    expect(legacyResponse.messages[0]?.textSegments).toEqual([legacy]);
  });

  test("omits clientMessageId when the row was persisted without one", async () => {
    // GIVEN a user message persisted without a client nonce (e.g. a channel send)
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
      { skipIndexing: true },
    );

    // WHEN the messages snapshot is built
    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // THEN the field is absent rather than emitted as null/empty
    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].clientMessageId).toBeUndefined();
  });
});

interface MessagePayload {
  role: string;
  textSegments?: string[];
}

/** Flatten a payload's text segments to plain text for content assertions. */
function plainText(message: MessagePayload): string {
  return (message.textSegments ?? []).join("");
}

describe("handleListMessages metadata.hidden filtering", () => {
  beforeEach(resetTables);

  test("UI serializer omits hidden messages but LLM-side getMessages includes them", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "first visible" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "internal scaffolding" }]),
      { metadata: { hidden: true } },
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "second visible" }]),
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(2);
    expect(plainText(response.messages[0])).toBe("first visible");
    expect(plainText(response.messages[1])).toBe("second visible");
    expect(
      response.messages.some((m) =>
        plainText(m).includes("internal scaffolding"),
      ),
    ).toBe(false);

    // LLM-side loader must include the hidden row so agent context is intact.
    const llmRows = getMessages(conv.id);
    expect(llmRows).toHaveLength(3);
    expect(llmRows[1].metadata).toContain('"hidden":true');
  });

  test("UI serializer omits system rows but LLM-side getMessages includes them", async () => {
    // GIVEN a conversation with a system row sandwiched between two
    // renderable turns (e.g. a skill-authored context message)
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "first visible" }]),
    );
    await addMessage(
      conv.id,
      "system",
      JSON.stringify([{ type: "text", text: "system scaffolding" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "second visible" }]),
    );

    // WHEN the UI history list is serialized
    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // THEN only the user/assistant turns are returned, never the system row
    expect(response.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(
      response.messages.some((m) =>
        plainText(m).includes("system scaffolding"),
      ),
    ).toBe(false);

    // AND the LLM-side loader still includes the system row for agent context
    const llmRows = getMessages(conv.id);
    expect(llmRows).toHaveLength(3);
    expect(llmRows[1].role).toBe("system");
  });

  test("messages without metadata or with hidden=false are returned", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "no metadata" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "hidden false" }]),
      { metadata: { hidden: false } },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(2);
  });

  test("pagination skips hidden rows so hasMore and oldest cursor reflect visible rows", async () => {
    const conv = createConversation();
    // 4 visible older rows, then a block of 3 hidden rows, then 2 visible newer.
    // With limit=2 and page=latest we should get the 2 newest visible rows,
    // hasMore=true (older visible rows exist), and a cursor pointing at the
    // oldest visible row in the page rather than null.
    for (let i = 0; i < 4; i++) {
      await addMessage(
        conv.id,
        "user",
        JSON.stringify([{ type: "text", text: `old visible ${i}` }]),
      );
    }
    for (let i = 0; i < 3; i++) {
      await addMessage(
        conv.id,
        "assistant",
        JSON.stringify([{ type: "text", text: `hidden ${i}` }]),
        { metadata: { hidden: true } },
      );
    }
    for (let i = 0; i < 2; i++) {
      await addMessage(
        conv.id,
        "user",
        JSON.stringify([{ type: "text", text: `new visible ${i}` }]),
      );
    }

    const latest = await handleListMessages({
      queryParams: { conversationId: conv.id, page: "latest", limit: "2" },
    });

    expect(latest.messages.map(plainText)).toEqual([
      "new visible 0",
      "new visible 1",
    ]);
    expect(latest.hasMore).toBe(true);
    expect(latest.oldestTimestamp).not.toBeNull();
    expect(latest.oldestMessageId).not.toBeNull();

    // Older page request — anchored before the latest page's oldest row —
    // should skip the hidden block entirely and return the next 2 visible rows.
    const older = await handleListMessages({
      queryParams: {
        conversationId: conv.id,
        beforeTimestamp: String(latest.oldestTimestamp),
        limit: "2",
      },
    });

    expect(older.messages.map(plainText)).toEqual([
      "old visible 2",
      "old visible 3",
    ]);
    expect(older.hasMore).toBe(true);
  });

  test("pagination keeps hasMore + a cursor when a >cap hidden block truncates the scan", async () => {
    // Exercise cap-truncation with a small cap + a few hundred rows rather than
    // >10k: the large seed made the post-test resetTables DELETE slow enough to
    // time out the next test's beforeEach under parallel CI load.
    // SCAN_CAP must span a couple of PAGINATION_CHUNK_MIN (50) chunks so the cap
    // (not DB exhaustion) stops the loop, and HIDDEN_COUNT sits just past it so
    // the newest cap-worth of rows are all hidden.
    const SCAN_CAP = 100;
    _setPaginationScanCapForTesting(SCAN_CAP);
    try {
      const conv = createConversation();
      const db = getDb();
      const HIDDEN_COUNT = SCAN_CAP + 20; // > scan cap
      const VISIBLE_COUNT = 2;
      let createdAt = 0;
      // Older visible rows first (lowest createdAt), then the hidden block.
      db.transaction((tx) => {
        for (let i = 0; i < VISIBLE_COUNT; i++) {
          createdAt += 1;
          tx.insert(messages)
            .values({
              id: `visible-${i}`,
              conversationId: conv.id,
              role: "user",
              content: JSON.stringify([{ type: "text", text: `visible ${i}` }]),
              createdAt,
            })
            .run();
        }
        for (let i = 0; i < HIDDEN_COUNT; i++) {
          createdAt += 1;
          tx.insert(messages)
            .values({
              id: `hidden-${i}`,
              conversationId: conv.id,
              role: "assistant",
              content: JSON.stringify([{ type: "text", text: `hidden ${i}` }]),
              createdAt,
              metadata: JSON.stringify({ hidden: true }),
            })
            .run();
        }
      });

      const latest = await handleListMessages({
        queryParams: { conversationId: conv.id, page: "latest", limit: "2" },
      });

      // Page is empty (the cap was consumed entirely by hidden rows) but the
      // client must still be told to keep paginating and given a cursor.
      expect(latest.messages).toHaveLength(0);
      expect(latest.hasMore).toBe(true);
      expect(latest.oldestTimestamp).not.toBeNull();

      // Resuming from the surfaced cursor drains the remaining hidden rows and
      // surfaces the visible ones below the cap.
      const older = await handleListMessages({
        queryParams: {
          conversationId: conv.id,
          beforeTimestamp: String(latest.oldestTimestamp),
          limit: "2",
        },
      });

      expect(older.messages.map(plainText)).toEqual(["visible 0", "visible 1"]);
      expect(older.hasMore).toBe(false);
    } finally {
      _setPaginationScanCapForTesting(undefined);
    }
  });

  test("pagination drains DB when every row in a page is hidden", async () => {
    const conv = createConversation();
    // 5 hidden rows then 2 visible older rows. With limit=2, the naive
    // implementation fetches 3 newest (all hidden), filters to 0 visible, and
    // returns hasMore=true with no cursor. We expect the loop to keep going
    // and surface the visible rows instead.
    for (let i = 0; i < 2; i++) {
      await addMessage(
        conv.id,
        "user",
        JSON.stringify([{ type: "text", text: `old visible ${i}` }]),
      );
    }
    for (let i = 0; i < 5; i++) {
      await addMessage(
        conv.id,
        "assistant",
        JSON.stringify([{ type: "text", text: `hidden ${i}` }]),
        { metadata: { hidden: true } },
      );
    }

    const latest = await handleListMessages({
      queryParams: { conversationId: conv.id, page: "latest", limit: "2" },
    });

    expect(latest.messages.map(plainText)).toEqual([
      "old visible 0",
      "old visible 1",
    ]);
    expect(latest.hasMore).toBe(false);
    expect(latest.oldestTimestamp).not.toBeNull();
  });

  test("fork retrospective conversations expose the hidden instruction and keep the review as its own turn", async () => {
    const conv = createConversation({
      source: MEMORY_RETROSPECTIVE_FORK_SOURCE,
    });
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "source question" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "source answer" }]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "text", text: "background memory pass instruction" },
      ]),
      {
        metadata: { kind: MEMORY_RETROSPECTIVE_INSTRUCTION_KIND, hidden: true },
      },
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "retrospective review" }]),
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // The hidden instruction is shown, and because it sits between the two
    // assistant rows they do NOT merge — the review stands as its own turn.
    expect(response.messages.map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(plainText(response.messages[1])).toBe("source answer");
    expect(plainText(response.messages[2])).toContain(
      "background memory pass instruction",
    );
    expect(plainText(response.messages[3])).toBe("retrospective review");
  });

  test("non-fork conversations still hide the retrospective instruction (relaxation is fork-scoped)", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "source question" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "source answer" }]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "text", text: "background memory pass instruction" },
      ]),
      {
        metadata: { kind: MEMORY_RETROSPECTIVE_INSTRUCTION_KIND, hidden: true },
      },
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "retrospective review" }]),
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // Instruction stays hidden for non-retrospective conversations; the review
    // (a normal assistant message) is still returned.
    expect(
      response.messages.some((m) =>
        plainText(m).includes("background memory pass instruction"),
      ),
    ).toBe(false);
    expect(
      response.messages.some((m) =>
        plainText(m).includes("retrospective review"),
      ),
    ).toBe(true);
  });
});

/**
 * Seed `count` text messages with monotonically increasing `createdAt`.
 * Inserts directly via Drizzle so timestamps are deterministic — we need
 * sequential createdAt values (1, 2, 3, ...) to verify ordering and slicing
 * without racing against `monotonicNow()` from `addMessage`.
 *
 * Returns the seeded rows in chronological order (id `msg-1` ... `msg-N`).
 */
function seedMessages(
  conversationId: string,
  count: number,
): Array<{ id: string; createdAt: number; role: string }> {
  const db = getDb();
  const seeded: Array<{ id: string; createdAt: number; role: string }> = [];
  for (let i = 1; i <= count; i++) {
    const role = i % 2 === 1 ? "user" : "assistant";
    const id = `msg-${i}`;
    const createdAt = i;
    db.insert(messages)
      .values({
        id,
        conversationId,
        role,
        content: JSON.stringify([{ type: "text", text: `message ${i}` }]),
        createdAt,
      })
      .run();
    seeded.push({ id, createdAt, role });
  }
  return seeded;
}

/**
 * Stamp `count` conversation-scoped events to advance the global `seq`
 * counter, mirroring `mkEvent` in assistant-stream-state.test.ts. The
 * conversationId is irrelevant — `getCurrentSeq()` is process-global — so
 * any value works for nudging the high-water mark before a creation.
 */
function advanceGlobalSeq(count: number): void {
  for (let i = 0; i < count; i++) {
    stampAndBuffer({
      id: `seq-bump-${i}`,
      conversationId: "seq-bump-conv",
      emittedAt: new Date().toISOString(),
      message: {
        type: "assistant_text_delta",
        conversationId: "seq-bump-conv",
        text: "x",
      },
    });
  }
}

function callList(query: Record<string, string>) {
  return handleListMessages({
    queryParams: query,
  });
}

describe("handleListMessages page=latest", () => {
  let mockAssistantName: string | null = null;
  const stubName = () =>
    spyOn(identity, "getAssistantName").mockImplementation(
      () => mockAssistantName,
    );
  let nameSpy: ReturnType<typeof stubName>;
  beforeAll(() => {
    nameSpy = stubName();
  });
  afterAll(() => nameSpy.mockRestore());
  beforeEach(() => {
    resetTables();
    _resetStreamStateForTesting();
    mockAssistantName = null;
  });

  describe("persisted seq", () => {
    test("getMaxPersistedConversationSeq reports the highest anchor across conversations", async () => {
      /**
       * The startup seq floor resumes issuance above this value, so it
       * must reflect the highest anchor any conversation has served.
       */
      const a = createConversation();
      const b = createConversation();
      recordConversationPersistedSeq(a.id, 41);
      recordConversationPersistedSeq(b.id, 907779);

      expect(getMaxPersistedConversationSeq()).toBe(907779);
    });

    test("returns the recorded persisted seq for the conversation", async () => {
      /**
       * The snapshot must advertise the `seq` of the last durably-persisted
       * event so a client can align it with the `/events` stream.
       */

      // GIVEN a conversation with persisted messages
      const conv = createConversation();
      seedMessages(conv.id, 3);
      // AND the daemon has recorded a persisted seq for it
      recordConversationPersistedSeq(conv.id, 42);

      // WHEN the snapshot is fetched
      const body = await callList({ conversationId: conv.id, page: "latest" });

      // THEN the response carries that seq
      expect(body.seq).toBe(42);
    });

    test("returns null seq when nothing has been persisted in-process", async () => {
      /**
       * A cold conversation (or one aged out / post-restart) reports no seq,
       * signalling the client to cold-start rather than align to a stale
       * position.
       */

      // GIVEN a conversation with no recorded persisted seq
      const conv = createConversation();
      seedMessages(conv.id, 2);

      // WHEN the snapshot is fetched
      const body = await callList({ conversationId: conv.id, page: "latest" });

      // THEN seq is null
      expect(body.seq).toBeNull();
    });

    test("the no-pagination path also returns the persisted seq", async () => {
      /** `seq` is present on every resolved-conversation response shape. */

      // GIVEN a conversation with a recorded persisted seq
      const conv = createConversation();
      seedMessages(conv.id, 2);
      recordConversationPersistedSeq(conv.id, 7);

      // WHEN fetched with no pagination params
      const body = await callList({ conversationId: conv.id });

      // THEN the seq still rides along
      expect(body.seq).toBe(7);
    });

    test("recording advances the seq monotonically and never regresses", async () => {
      /**
       * Out-of-order async commits must not lower the high-water mark — the
       * `WHERE seq < ?` guard on the persist UPDATE keeps it monotonic.
       */

      // GIVEN a conversation whose persisted seq has been recorded
      const conv = createConversation();
      recordConversationPersistedSeq(conv.id, 12);

      // WHEN a lower seq is recorded (a late, out-of-order commit)
      recordConversationPersistedSeq(conv.id, 8);

      // THEN the high-water seq is unchanged
      expect((await callList({ conversationId: conv.id })).seq).toBe(12);

      // AND a higher seq still advances it
      recordConversationPersistedSeq(conv.id, 20);
      expect((await callList({ conversationId: conv.id })).seq).toBe(20);
    });

    test("recording ignores non-positive and non-finite seq values", async () => {
      // GIVEN a freshly created conversation (no stream activity → null seed)
      const conv = createConversation();

      // WHEN non-positive / non-finite seqs are recorded
      recordConversationPersistedSeq(conv.id, 0);
      recordConversationPersistedSeq(conv.id, -3);
      recordConversationPersistedSeq(conv.id, Number.NaN);
      recordConversationPersistedSeq(conv.id, Number.POSITIVE_INFINITY);

      // THEN none take effect and seq stays null
      expect((await callList({ conversationId: conv.id })).seq).toBeNull();
    });

    test("a freshly created conversation is anchored to the current global seq", async () => {
      /**
       * Conversations created after some stream activity must not report a
       * null `seq` — that would force the client to cold-start with no
       * alignment baseline. They inherit the current high-water global seq
       * at creation time so the first snapshot can align with the stream.
       */

      // GIVEN the global stream has already advanced past seq 0
      advanceGlobalSeq(5);
      expect(getCurrentSeq()).toBe(5);

      // WHEN a brand-new conversation is created and its snapshot fetched
      const conv = createConversation();
      const body = await callList({ conversationId: conv.id, page: "latest" });

      // THEN the snapshot is anchored to the global seq at creation time
      expect(body.seq).toBe(5);
    });

    test("a conversation created before any stream activity stays null", async () => {
      /**
       * With nothing stamped this process, `getCurrentSeq()` is 0 and the
       * creation seed stores NULL (non-positive seqs aren't recorded), so the
       * snapshot legitimately reports null and the client cold-starts.
       */

      // GIVEN no events have been stamped (stream reset in beforeEach)
      expect(getCurrentSeq()).toBe(0);

      // WHEN a conversation is created and its snapshot fetched
      const conv = createConversation();
      const body = await callList({ conversationId: conv.id, page: "latest" });

      // THEN seq remains null
      expect(body.seq).toBeNull();
    });
  });

  describe("processing state", () => {
    test("reports processing=true while the conversation is mid-turn", async () => {
      /**
       * The authoritative processing flag lets a client recover from a
       * dropped stream: it can ask the server whether a turn is still
       * running rather than spinning forever.
       */

      // GIVEN a conversation marked as processing
      const conv = createConversation();
      seedMessages(conv.id, 1);
      setConversationProcessingStartedAt(conv.id, Date.now());

      // WHEN the snapshot is fetched
      const body = await callList({ conversationId: conv.id, page: "latest" });

      // THEN it reports the conversation is processing
      expect(body.processing).toBe(true);
    });

    test("reports processing=false when the conversation is idle", async () => {
      // GIVEN an idle conversation (processing_started_at is null)
      const conv = createConversation();
      seedMessages(conv.id, 2);

      // WHEN the snapshot is fetched
      const body = await callList({ conversationId: conv.id, page: "latest" });

      // THEN it reports the conversation is not processing
      expect(body.processing).toBe(false);
    });

    test("the no-pagination path also reports processing state", async () => {
      /** `processing` is present on every resolved-conversation shape. */

      // GIVEN a processing conversation
      const conv = createConversation();
      seedMessages(conv.id, 1);
      setConversationProcessingStartedAt(conv.id, Date.now());

      // WHEN fetched with no pagination params
      const body = await callList({ conversationId: conv.id });

      // THEN processing rides along
      expect(body.processing).toBe(true);
    });

    test("an unresolved conversationKey reports processing=false (page=latest)", async () => {
      // WHEN a never-created key is fetched with the stable contract
      const body = await callList({
        conversationKey: "no-such-key",
        page: "latest",
      });

      // THEN it cannot be processing
      expect(body.processing).toBe(false);
    });
  });

  test("page=latest with no limit returns all messages chronologically", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 120);

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages).toHaveLength(120);
    expect(body.messages[0].id).toBe("msg-1");
    expect(body.messages[119].id).toBe("msg-120");
    expect(body.hasMore).toBe(false);
    expect(body.oldestTimestamp).toBe(1);
    expect(body.oldestMessageId).toBe("msg-1");
  });

  test("page=latest&limit=50 with 120 seeded messages returns the newest 50 turns chronologically", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 120);

    const body = await callList({
      conversationId: conv.id,
      page: "latest",
      limit: "50",
    });

    // 120 alternating rows = 60 user→assistant turns; limit counts TURNS,
    // so the page spans 100 rows (turns 11..60) and always opens on a
    // user message.
    expect(body.messages).toHaveLength(100);
    expect(body.messages[0].id).toBe("msg-21");
    expect(body.messages[99].id).toBe("msg-120");
    expect(body.hasMore).toBe(true);
    expect(body.oldestTimestamp).toBe(21);
    expect(body.oldestMessageId).toBe("msg-21");
  });

  test("page=latest&limit=50 with 10 seeded messages returns all 10 with hasMore=false", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 10);

    const body = await callList({
      conversationId: conv.id,
      page: "latest",
      limit: "50",
    });

    expect(body.messages).toHaveLength(10);
    expect(body.messages[0].id).toBe("msg-1");
    expect(body.messages[9].id).toBe("msg-10");
    expect(body.hasMore).toBe(false);
    expect(body.oldestTimestamp).toBe(1);
    expect(body.oldestMessageId).toBe("msg-1");
  });

  test("beforeTimestamp wins when combined with page=latest", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 120);

    // beforeTimestamp=100 + limit=50 should return every turn fully older
    // than ts=100 — msg-1..msg-99 (the 50th turn's assistant reply, msg-100,
    // sits AT the cursor and belongs to the newer page) — regardless of the
    // page=latest signal.
    const combinedBody = await callList({
      conversationId: conv.id,
      page: "latest",
      limit: "50",
      beforeTimestamp: "100",
    });

    const beforeOnlyBody = await callList({
      conversationId: conv.id,
      limit: "50",
      beforeTimestamp: "100",
    });

    expect(combinedBody.messages.map((m) => m.id)).toEqual(
      beforeOnlyBody.messages.map((m) => m.id),
    );
    expect(combinedBody.hasMore).toBe(beforeOnlyBody.hasMore);
    expect(combinedBody.oldestTimestamp).toBe(beforeOnlyBody.oldestTimestamp);
    expect(combinedBody.oldestMessageId).toBe(beforeOnlyBody.oldestMessageId);
    // Sanity-check the older-page slice itself.
    expect(combinedBody.messages).toHaveLength(99);
    expect(combinedBody.messages[0].id).toBe("msg-1");
    expect(combinedBody.messages[98].id).toBe("msg-99");
  });

  test("page=latest on empty conversation returns null pagination metadata", async () => {
    const conv = createConversation();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages).toEqual([]);
    expect(body.hasMore).toBe(false);
    expect(body.oldestTimestamp).toBeNull();
    expect(body.oldestMessageId).toBeNull();
  });

  test("messages expose Slack message and thread links from slackMeta", async () => {
    const conv = createConversation();
    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack",
        conversationId: conv.id,
        role: "user",
        content: JSON.stringify([{ type: "text", text: "Slack reply" }]),
        metadata: JSON.stringify({
          slackMeta: writeSlackMetadata({
            source: "slack",
            channelId: "C123ABCDEF",
            channelName: "engineering",
            channelTs: "1710000000.000200",
            threadTs: "1710000000.000100",
            displayName: "Alice",
            actorExternalUserId: "U_ALICE",
            eventKind: "message",
          }),
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages[0].slackMessage).toEqual({
      channelId: "C123ABCDEF",
      channelName: "engineering",
      channelTs: "1710000000.000200",
      threadTs: "1710000000.000100",
      sender: {
        displayName: "Alice",
        externalUserId: "U_ALICE",
      },
      messageLink: {
        appUrl:
          "slack://channel?team=T123&id=C123ABCDEF&message=1710000000.000200",
        webUrl:
          "https://example.slack.com/archives/C123ABCDEF/p1710000000000200?thread_ts=1710000000.000100&cid=C123ABCDEF",
      },
      threadLink: {
        appUrl:
          "slack://channel?team=T123&id=C123ABCDEF&message=1710000000.000100",
        webUrl:
          "https://example.slack.com/archives/C123ABCDEF/p1710000000000100",
      },
      eventKind: "message",
    });
  });

  test("an assistant row still carrying the partial pre-send envelope projects no slackMessage", async () => {
    // The row an outbound Slack reply is reserved with names no id of its own:
    // `channelTs` is back-filled by the post-send reconciliation. Until that
    // lands, the strict reader rejects the envelope and the row projects
    // nothing, so a client cannot attribute it to Slack. This is the silent
    // half of the reconciliation gap, pinned so a reader that starts
    // tolerating the partial form has to justify it here.
    const conv = createConversation();
    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack-partial",
        conversationId: conv.id,
        role: "assistant",
        content: JSON.stringify([{ type: "text", text: "Posted to Slack" }]),
        metadata: JSON.stringify({
          userMessageChannel: "slack",
          assistantMessageChannel: "slack",
          slackMeta: JSON.stringify({
            source: "slack",
            eventKind: "message",
            channelId: "C123ABCDEF",
            threadTs: "1710000000.000100",
            timestampTimezone: "America/New_York",
            timestampTimezoneLabel: "ET",
          }),
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages[0].slackMessage).toBeUndefined();
  });

  test("a reconciled assistant row on the neutral envelope projects the same slackMessage", async () => {
    // The row a Slack reply is written with today: the neutral envelope,
    // Slack's own fields on its passthrough, `messageId` back-filled by the
    // post-send reconciliation. The wire projection reads it through the
    // envelope's Slack view, so the client sees exactly what a legacy
    // `slackMeta` row projects.
    const conv = createConversation();
    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack-neutral",
        conversationId: conv.id,
        role: "assistant",
        content: JSON.stringify([{ type: "text", text: "Posted to Slack" }]),
        metadata: JSON.stringify({
          userMessageChannel: "slack",
          assistantMessageChannel: "slack",
          providerMeta: JSON.stringify({
            source: "slack",
            conversationExternalId: "C123ABCDEF",
            messageId: "1710000000.000200",
            threadId: "1710000000.000100",
            eventKind: "message",
            timestampTimezone: "America/New_York",
            timestampTimezoneLabel: "ET",
          }),
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    const slackMessage = body.messages[0].slackMessage;
    expect(slackMessage).toBeDefined();
    expect(slackMessage?.channelId).toBe("C123ABCDEF");
    expect(slackMessage?.channelTs).toBe("1710000000.000200");
    expect(slackMessage?.threadTs).toBe("1710000000.000100");
    expect(slackMessage?.eventKind).toBe("message");
    expect(slackMessage?.messageLink).toBeDefined();
  });

  test("the reconciled assistant row projects slackMessage with the post's own ts", async () => {
    // The other half of the same chain: once reconciliation stamps the ts the
    // transport returned, the identical row projects a full envelope. Built by
    // running the production reconciliation merge over the partial form rather
    // than hand-writing the result, so the two stay in step.
    const conv = createConversation();
    const partial = {
      source: "slack",
      eventKind: "message" as const,
      channelId: "C123ABCDEF",
      threadTs: "1710000000.000100",
      timestampTimezone: "America/New_York",
      timestampTimezoneLabel: "ET",
    };
    const reconciled = JSON.stringify({
      ...partial,
      channelTs: "1710000000.000200",
      source: "slack",
    });

    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack-reconciled",
        conversationId: conv.id,
        role: "assistant",
        content: JSON.stringify([{ type: "text", text: "Posted to Slack" }]),
        metadata: JSON.stringify({
          userMessageChannel: "slack",
          assistantMessageChannel: "slack",
          slackMeta: reconciled,
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    const slackMessage = body.messages[0].slackMessage;
    expect(slackMessage).toBeDefined();
    expect(slackMessage?.channelId).toBe("C123ABCDEF");
    expect(slackMessage?.channelTs).toBe("1710000000.000200");
    expect(slackMessage?.threadTs).toBe("1710000000.000100");
    expect(slackMessage?.eventKind).toBe("message");
    // The deep link is what the drawer's "open the source" action needs, and
    // it is derivable only from the reconciled ts.
    expect(slackMessage?.messageLink).toBeDefined();
  });

  test("top-level Slack messages with matching threadTs use plain permalinks", async () => {
    const conv = createConversation();
    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack-top-level",
        conversationId: conv.id,
        role: "user",
        content: JSON.stringify([{ type: "text", text: "Slack top-level" }]),
        metadata: JSON.stringify({
          slackMeta: writeSlackMetadata({
            source: "slack",
            channelId: "C123ABCDEF",
            channelName: "engineering",
            channelTs: "1710000000.000200",
            threadTs: "1710000000.000200",
            displayName: "Alice",
            actorExternalUserId: "U_ALICE",
            eventKind: "message",
          }),
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages[0].slackMessage).toEqual({
      channelId: "C123ABCDEF",
      channelName: "engineering",
      channelTs: "1710000000.000200",
      threadTs: "1710000000.000200",
      sender: {
        displayName: "Alice",
        externalUserId: "U_ALICE",
      },
      messageLink: {
        appUrl:
          "slack://channel?team=T123&id=C123ABCDEF&message=1710000000.000200",
        webUrl:
          "https://example.slack.com/archives/C123ABCDEF/p1710000000000200",
      },
      eventKind: "message",
    });
  });

  test("assistant Slack messages without stored sender use the assistant name", async () => {
    mockAssistantName = "Nova";
    const conv = createConversation();
    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack-assistant",
        conversationId: conv.id,
        role: "assistant",
        content: JSON.stringify([{ type: "text", text: "Slack response" }]),
        metadata: JSON.stringify({
          slackMeta: writeSlackMetadata({
            source: "slack",
            channelId: "C123ABCDEF",
            channelTs: "1710000000.000300",
            eventKind: "message",
          }),
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages[0].slackMessage?.sender).toEqual({
      displayName: "Nova",
    });
  });

  test("user Slack messages without stored sender do not use the assistant name", async () => {
    mockAssistantName = "Nova";
    const conv = createConversation();
    const db = getDb();
    db.insert(messages)
      .values({
        id: "msg-slack-user",
        conversationId: conv.id,
        role: "user",
        content: JSON.stringify([{ type: "text", text: "Slack request" }]),
        metadata: JSON.stringify({
          slackMeta: writeSlackMetadata({
            source: "slack",
            channelId: "C123ABCDEF",
            channelTs: "1710000000.000300",
            eventKind: "message",
          }),
        }),
        createdAt: 1,
      })
      .run();

    const body = await callList({ conversationId: conv.id, page: "latest" });

    expect(body.messages[0].slackMessage?.sender).toBeUndefined();
  });

  test("page=latest on unresolved conversationKey returns null metadata contract", async () => {
    const body = await callList({
      conversationKey: "no-such-key",
      page: "latest",
    });

    expect(body.messages).toEqual([]);
    expect(body.hasMore).toBe(false);
    expect(body.oldestTimestamp).toBeNull();
    expect(body.oldestMessageId).toBeNull();
  });

  test("no-page GET on unresolved conversationKey keeps minimal shape", async () => {
    const body = await callList({ conversationKey: "no-such-key" });

    expect(body.messages).toEqual([]);
    expect("hasMore" in body).toBe(false);
    expect("oldestTimestamp" in body).toBe(false);
    expect("oldestMessageId" in body).toBe(false);
  });

  test("page=invalid throws BadRequestError", async () => {
    const conv = createConversation();

    await expect(
      handleListMessages({
        queryParams: { conversationId: conv.id, page: "invalid" },
      }),
    ).rejects.toThrow(BadRequestError);
    await expect(
      handleListMessages({
        queryParams: { conversationId: conv.id, page: "invalid" },
      }),
    ).rejects.toThrow("page must be 'latest' when provided");
  });

  test("no-param GET returns full history without pagination metadata", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 5);

    const body = await callList({ conversationId: conv.id });

    expect(body.messages).toHaveLength(5);
    expect(body.messages[0].id).toBe("msg-1");
    expect(body.messages[4].id).toBe("msg-5");
    // Regression: the no-param shape must NOT include pagination metadata.
    expect("hasMore" in body).toBe(false);
    expect("oldestTimestamp" in body).toBe(false);
    expect("oldestMessageId" in body).toBe(false);
  });

  test("beforeTimestamp-only GET keeps existing conditional-metadata shape (no results)", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 5);

    // beforeTimestamp before all seeded rows => no results, metadata omitted.
    const body = await callList({
      conversationId: conv.id,
      limit: "10",
      beforeTimestamp: "0",
    });

    expect(body.messages).toEqual([]);
    expect(body.hasMore).toBe(false);
    // Existing contract: omit metadata when no rows. Must NOT regress to null.
    expect("oldestTimestamp" in body).toBe(false);
    expect("oldestMessageId" in body).toBe(false);
  });

  test("beforeTimestamp-only GET keeps existing conditional-metadata shape (with results)", async () => {
    const conv = createConversation();
    seedMessages(conv.id, 5);

    const body = await callList({
      conversationId: conv.id,
      limit: "10",
      beforeTimestamp: "100",
    });

    expect(body.messages).toHaveLength(5);
    expect(body.hasMore).toBe(false);
    expect(body.oldestTimestamp).toBe(1);
    expect(body.oldestMessageId).toBe("msg-1");
  });
});

describe("handleListMessages provider-error projection", () => {
  beforeEach(resetTables);

  test("surfaces providerError on tagged rows in the final payload", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
    );
    // Mirror the agent loop's provider-error persist site: a synthetic
    // assistant row carrying the classified error, tagged in metadata.
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        {
          type: "text",
          text: "I couldn't reply because you ran out of credits. Add credits in Settings → Billing and we can pick up where we left off.",
        },
      ]),
      {
        metadata: {
          messageKind: PROVIDER_ERROR_MESSAGE_KIND,
          providerErrorCode: "PROVIDER_BILLING",
          providerErrorCategory: "credits_exhausted",
        },
      },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // Every projected message validates against the wire schema.
    for (const message of response.messages) {
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }

    expect(response.messages).toHaveLength(2);
    const [userRow, errorRow] = response.messages;
    expect(userRow?.providerError).toBeUndefined();
    expect(errorRow?.role).toBe("assistant");
    expect(errorRow?.providerError).toEqual({
      code: "PROVIDER_BILLING",
      category: "credits_exhausted",
    });
  });

  test("coerces non-string code/category to absent fields", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "something went wrong" }]),
      {
        metadata: {
          messageKind: PROVIDER_ERROR_MESSAGE_KIND,
          providerErrorCode: 402,
          providerErrorCategory: null,
        },
      },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(1);
    expect(response.messages[0]?.providerError).toEqual({});
    expect(() =>
      ConversationMessageSchema.parse(response.messages[0]),
    ).not.toThrow();
  });

  test("omits providerError on untagged rows", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "hi there" }]),
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(2);
    for (const message of response.messages) {
      expect(message.providerError).toBeUndefined();
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }
  });
});

/** Register a live conversation whose in-memory queue holds `queued`. */
function registerLiveConversation(
  conversationId: string,
  queued: QueuedMessage[],
): void {
  const stub = asConversation({
    snapshotQueuedMessages: () => queued,
    // A conversation only holds a queue while it is mid-turn; mirror that so
    // `isConversationProcessing` (which prefers the live instance) reports busy.
    isProcessing: () => true,
  });
  setConversation(conversationId, stub);
}

function makeQueued(overrides: Partial<QueuedMessage>): QueuedMessage {
  return {
    content: "queued body",
    attachments: [],
    requestId: "req-1",
    onEvent: () => {},
    sentAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("handleListMessages in-memory queue", () => {
  beforeEach(resetTables);
  afterEach(clearConversations);

  test("appends queued rows in FIFO order with 1-based queuePosition", async () => {
    // GIVEN a persisted user turn and two messages still waiting in the queue
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "first" }]),
      { skipIndexing: true },
    );
    registerLiveConversation(conv.id, [
      makeQueued({
        requestId: "req-queued-1",
        content: "please also do this",
        clientMessageId: "nonce-queued",
      }),
      makeQueued({ requestId: "req-queued-2", content: "and then this" }),
    ]);

    // WHEN the messages snapshot is built for the newest page
    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // THEN the queued messages are appended after the persisted row, carrying
    // queue state and keyed by their requestId for the delete/steer endpoints
    expect(response.messages).toHaveLength(3);
    expect(response.messages[0].queueStatus).toBeUndefined();

    const first = response.messages[1];
    expect(first.queueStatus).toBe("queued");
    expect(first.queuePosition).toBe(1);
    expect(first.role).toBe("user");
    expect(first.id).toBe("req-queued-1");
    expect(first.contentBlocks?.[0]).toEqual({
      type: "text",
      text: "please also do this",
    });
    expect(first.clientMessageId).toBe("nonce-queued");

    const second = response.messages[2];
    expect(second.queueStatus).toBe("queued");
    expect(second.queuePosition).toBe(2);
    expect(second.id).toBe("req-queued-2");
  });

  test("prefers displayContent over the model-facing content", async () => {
    const conv = createConversation();
    registerLiveConversation(conv.id, [
      makeQueued({
        requestId: "req-display",
        content: "stripped recording intent",
        displayContent: "what the user actually typed",
      }),
    ]);

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].contentBlocks?.[0]).toEqual({
      type: "text",
      text: "what the user actually typed",
    });
  });

  test("renders queued attachments with a derived kind", async () => {
    const conv = createConversation();
    registerLiveConversation(conv.id, [
      makeQueued({
        requestId: "req-att",
        content: "see attached",
        attachments: [
          {
            filename: "diagram.png",
            mimeType: "image/png",
            data: "AAAA",
          },
        ],
      }),
    ]);

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    const att = response.messages[0].attachments?.[0];
    expect(att?.filename).toBe("diagram.png");
    expect(att?.kind).toBe("image");
    expect(att?.id).toBe("req-att:attachment:0");
  });

  test("filters hidden queued messages from the snapshot, keeping positions contiguous", async () => {
    // A hidden send (e.g. the channel-setup wizard-close marker) that queued
    // behind an in-flight turn must not surface as a queued bubble on a
    // reload/reconnect fetch; visible siblings keep 1-based positions.
    const conv = createConversation();
    registerLiveConversation(conv.id, [
      makeQueued({
        requestId: "req-hidden",
        content:
          "[User action on channel_setup surface: closed the slack setup wizard]",
        metadata: { hidden: true },
      }),
      makeQueued({ requestId: "req-visible", content: "a real message" }),
    ]);

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].id).toBe("req-visible");
    expect(response.messages[0].queuePosition).toBe(1);
  });

  test("filters daemon-injected notifications from the snapshot, keeping positions contiguous", async () => {
    // A subagent's completion summary injected into a busy parent queues like
    // any other turn, but it is scaffolding the user follows through the
    // subagent card — never a queued bubble they could steer or cancel. Same
    // for ACP run outcomes and wake triggers.
    const conv = createConversation();
    registerLiveConversation(conv.id, [
      makeQueued({
        requestId: "req-subagent",
        content: '[Subagent "hermes-local-review" — important] review finished',
        metadata: {
          subagentNotification: {
            subagentId: "sub-1",
            label: "hermes-local-review",
            status: "completed",
            conversationId: "conv-sub-1",
            objective: "review the diff",
          },
        },
      }),
      makeQueued({
        requestId: "req-acp",
        content: "[ACP run finished]",
        metadata: { acpNotification: { acpSessionId: "acp-1" } },
      }),
      makeQueued({
        requestId: "req-wake",
        content: '<background_event source="schedule">',
        metadata: { backgroundEventSource: "schedule" },
      }),
      makeQueued({ requestId: "req-visible", content: "a real message" }),
    ]);

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].id).toBe("req-visible");
    expect(response.messages[0].queuePosition).toBe(1);
  });

  test("does not append queued messages to an older-history page", async () => {
    // GIVEN history requested with beforeTimestamp (older page)
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "old" }]),
      { skipIndexing: true },
    );
    registerLiveConversation(conv.id, [makeQueued({ requestId: "req-old" })]);

    // WHEN paging older history
    const response = await handleListMessages({
      queryParams: {
        conversationId: conv.id,
        beforeTimestamp: String(Date.now() + 1_000),
      },
    });

    // THEN the queued message is not mixed into the older page
    expect(response.messages.every((m) => m.queueStatus == null)).toBe(true);
  });

  test("returns only persisted rows when the conversation is not live", async () => {
    // GIVEN a conversation with no live in-memory instance (cold / aged out)
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "only persisted" }]),
      { skipIndexing: true },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].queueStatus).toBeUndefined();
  });
});

describe("handleListMessages system-card projection", () => {
  beforeEach(resetTables);

  test("projects systemCard from the persisted card row metadata", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "/compact" }]),
    );
    // Mirror persistCannedAssistantCard: an assistant row stamped with the
    // system-card marker.
    const card = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Compacted 12 messages." }]),
      { metadata: { messageKind: SYSTEM_CARD_MESSAGE_KIND } },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    // Every projected message validates against the wire schema.
    for (const message of response.messages) {
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }

    const cardRow = response.messages.find((m) => m.id === card.id);
    expect(cardRow).toBeDefined();
    expect(cardRow?.systemCard).toBe(true);
  });

  test("projects noResponse from the deliberate-silence marker", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "thanks!" }]),
    );
    // Mirror the agent loop's turn-boundary stamp: the row keeps the raw
    // sentinel as content and carries the marker in metadata.
    const silent = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "<no_response/>" }]),
      { metadata: { messageKind: NO_RESPONSE_MESSAGE_KIND } },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    for (const message of response.messages) {
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }

    const silentRow = response.messages.find((m) => m.id === silent.id);
    expect(silentRow?.noResponse).toBe(true);
  });

  test("projects a reaction's typed emoji fields to the response", async () => {
    const conv = createConversation();
    const row = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "[reaction]" }]),
      {
        metadata: {
          messageKind: "reaction",
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.1",
              emoji: "<:party_blob:111>",
              emojiKind: "custom",
              emojiName: "party_blob",
              emojiId: "111",
              emojiAnimated: true,
              op: "added",
            },
          }),
        },
      },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });
    const projected = response.messages.find((m) => m.id === row.id);
    expect(projected?.reaction).toMatchObject({
      emoji: "<:party_blob:111>",
      emojiKind: "custom",
      emojiName: "party_blob",
      emojiId: "111",
      emojiAnimated: true,
    });
  });

  test("projects the reaction fact from a reaction row's envelope", async () => {
    const conv = createConversation();
    const row = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "[reaction]" }]),
      {
        metadata: {
          messageKind: "reaction",
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            eventKind: "reaction",
            reaction: {
              targetMessageId: "555.1",
              emoji: "🎉",
              op: "added",
            },
          }),
        },
      },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });
    for (const message of response.messages) {
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }
    const projected = response.messages.find((m) => m.id === row.id);
    expect(projected?.reaction?.emoji).toBe("🎉");
    expect(projected?.reaction?.selfAuthored).toBe(true);
  });

  test("projects deletedAt from a row deleted on its channel", async () => {
    // Mirror the delete propagation stamp: the row keeps its content and the
    // envelope carries the marker, in either shape the daemon writes.
    const conv = createConversation();
    const discordRow = await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "A message later deleted" }]),
      {
        metadata: {
          providerMeta: JSON.stringify({
            source: "discord",
            conversationExternalId: "chan-1",
            messageId: "111",
            eventKind: "message",
            deletedAt: 1725100000000,
          }),
        },
      },
    );
    const slackRow = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "The assistant's deleted post" }]),
      {
        metadata: {
          slackMeta: JSON.stringify({
            source: "slack",
            channelId: "C0123",
            channelTs: "1725100000.000100",
            eventKind: "message",
            deletedAt: 1725100001000,
          }),
        },
      },
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });
    for (const message of response.messages) {
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }
    expect(
      response.messages.find((m) => m.id === discordRow.id)?.deletedAt,
    ).toBe(1725100000000);
    expect(response.messages.find((m) => m.id === slackRow.id)?.deletedAt).toBe(
      1725100001000,
    );
  });

  test("omits systemCard on ordinary user and assistant rows", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "hi there" }]),
    );

    const response = await handleListMessages({
      queryParams: { conversationId: conv.id },
    });

    expect(response.messages).toHaveLength(2);
    for (const message of response.messages) {
      expect(message.systemCard).toBeUndefined();
      expect(() => ConversationMessageSchema.parse(message)).not.toThrow();
    }
  });
});

describe("handleListMessages tool_result merging", () => {
  beforeEach(resetTables);

  test("merges tool_result from user message into preceding assistant", async () => {
    const conv = createConversation();
    // User prompt
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "run ls" }]),
    );
    // Assistant with tool_use
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "text", text: "Running command." },
        { type: "tool_use", id: "tu1", name: "bash", input: { command: "ls" } },
      ]),
    );
    // Tool result (separate user message)
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "tu1",
          content: "file1.txt\nfile2.txt",
        },
      ]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    // Should be 2 messages: user prompt + assistant (tool_result user msg suppressed)
    expect(response.messages).toHaveLength(2);
    expect(response.messages[0].role).toBe("user");
    expect(response.messages[1].role).toBe("assistant");

    // Assistant tool call should have proper name AND result
    const toolCalls = response.messages[1].toolCalls;
    expect(toolCalls).toBeDefined();
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls![0].name).toBe("bash");
    expect(toolCalls![0].result).toBe("file1.txt\nfile2.txt");

    // The unified contentBlocks projection ships alongside the legacy arrays,
    // in contentOrder order, with the tool_result already paired onto the
    // tool_use block.
    expect(response.messages[1].contentOrder).toEqual(["text:0", "tool:0"]);
    expect(response.messages[1].contentBlocks).toEqual([
      { type: "text", text: "Running command." },
      {
        type: "tool_use",
        toolCall: {
          id: "tu1",
          name: "bash",
          input: { command: "ls" },
          result: "file1.txt\nfile2.txt",
          isError: false,
        },
      },
    ]);
  });

  test("merges multiple tool_results into matching tool_uses", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "do stuff" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "tool_use", id: "tu1", name: "bash", input: { command: "ls" } },
        { type: "text", text: "and also" },
        {
          type: "tool_use",
          id: "tu2",
          name: "file_read",
          input: { path: "/tmp/a" },
        },
      ]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu1", content: "dir listing" },
        { type: "tool_result", tool_use_id: "tu2", content: "file contents" },
      ]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    expect(response.messages).toHaveLength(2);
    const toolCalls = response.messages[1].toolCalls!;
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0].name).toBe("bash");
    expect(toolCalls[0].result).toBe("dir listing");
    expect(toolCalls[1].name).toBe("file_read");
    expect(toolCalls[1].result).toBe("file contents");
  });

  test("plain user message passes through unchanged", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "hello" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "hi there" }]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "how are you?" }]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    expect(response.messages).toHaveLength(3);
    expect(response.messages[2].role).toBe("user");
    expect(response.messages[2].textSegments).toEqual(["how are you?"]);
  });

  test("includes merged assistant ids for consecutive assistant history rows", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "start" }]),
    );
    const anchor = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Checking." }]),
    );
    const tail = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Done." }]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    expect(response.messages).toHaveLength(2);
    expect(response.messages[1]).toMatchObject({
      id: anchor.id,
      role: "assistant",
      mergedMessageIds: [tail.id],
    });
  });

  test("preserves donor automatic screenshot provenance during consolidation", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "inspect this" }]),
    );
    const anchor = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Working." }]),
      { metadata: { anchorContext: "kept" } },
    );
    const explicit = await uploadAttachment(
      "notes.pdf",
      "application/pdf",
      "JVBERg==",
    );
    linkAttachmentToMessage(anchor.id, explicit.id, 0);

    const donor = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Done." }]),
    );
    const screenshot = await uploadAttachment(
      "computer-use-click.png",
      "image/png",
      "c2NyZWVuc2hvdA==",
    );
    linkAttachmentToMessage(donor.id, screenshot.id, 0);
    updateMessageMetadata(donor.id, {
      [COMPUTER_USE_SCREENSHOT_ATTACHMENT_IDS_KEY]: [screenshot.id],
    });

    const anchorBefore = getMessageById(anchor.id)?.metadata;
    const donorBefore = getMessageById(donor.id)?.metadata;
    const response = await handleListMessages(createTestArgs(conv.id));
    const merged = response.messages[1]!;

    expect(merged.attachments?.map((attachment) => attachment.id)).toEqual([
      explicit.id,
      screenshot.id,
    ]);
    expect(merged.attachments?.[0]?.computerUseScreenshot).toBeUndefined();
    expect(merged.attachments?.[1]?.computerUseScreenshot).toBe(true);
    const attachmentBlocks = merged.contentBlocks?.filter(
      (block) => block.type === "attachment",
    );
    expect(
      attachmentBlocks?.map((block) =>
        block.type === "attachment" ? block.attachment?.id : undefined,
      ),
    ).toEqual([explicit.id, screenshot.id]);
    expect(
      attachmentBlocks?.[0]?.type === "attachment"
        ? attachmentBlocks[0].attachment?.computerUseScreenshot
        : undefined,
    ).toBeUndefined();
    expect(
      attachmentBlocks?.[1]?.type === "attachment"
        ? attachmentBlocks[1].attachment?.computerUseScreenshot
        : undefined,
    ).toBe(true);
    expect(getMessageById(anchor.id)?.metadata).toBe(anchorBefore);
    expect(getMessageById(donor.id)?.metadata).toBe(donorBefore);
  });

  test("orphan tool_result at pagination boundary is suppressed entirely", async () => {
    const conv = createConversation();
    // Orphan tool_result with no preceding assistant in this page. The
    // matching tool_use lives on the previous page, so renderHistoryContent
    // would silently drop the orphan downstream and leave a blank user
    // bubble. The merger now suppresses the user row outright at the
    // boundary to prevent that blank bubble from reaching the client.
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "tu_orphan",
          content: "stale result",
        },
      ]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "response" }]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    // User row dropped entirely; only the assistant survives.
    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].role).toBe("assistant");
    expect(response.messages[0].textSegments).toEqual(["response"]);
  });

  test("mixed content at pagination boundary keeps real user text", async () => {
    const conv = createConversation();
    // Row has both real user text AND an orphan tool_result. The orphan
    // gets stripped (it'd be dropped by renderHistoryContent anyway), but
    // the user text is preserved.
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "tu_orphan",
          content: "stale result",
        },
        { type: "text", text: "what about this?" },
      ]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "answering" }]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    expect(response.messages).toHaveLength(2);
    expect(response.messages[0].role).toBe("user");
    expect(response.messages[0].textSegments).toEqual(["what about this?"]);
    expect(response.messages[0].toolCalls).toBeUndefined();
    expect(response.messages[1].role).toBe("assistant");
    expect(response.messages[1].textSegments).toEqual(["answering"]);
  });

  test("orphan tool_result + system_notice at boundary is suppressed", async () => {
    const conv = createConversation();
    // System notices ride alongside tool_results in the agent loop. At a
    // boundary they shouldn't keep the row alive on their own — the row
    // is still semantically tool-result-only from the user's perspective.
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "tu_orphan",
          content: "stale",
        },
        { type: "text", text: "<system_notice>internal</system_notice>" },
      ]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "ok" }]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    expect(response.messages).toHaveLength(1);
    expect(response.messages[0].role).toBe("assistant");
  });

  test("multi-turn: each tool_result merges into correct assistant", async () => {
    const conv = createConversation();
    // Turn 1
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "list files" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "tool_use", id: "tu1", name: "bash", input: { command: "ls" } },
      ]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu1", content: "files" },
      ]),
    );
    // Turn 2
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        { type: "text", text: "Now reading:" },
        {
          type: "tool_use",
          id: "tu2",
          name: "file_read",
          input: { path: "/x" },
        },
      ]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tu2", content: "file data" },
      ]),
    );
    // Turn 3: real user message
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "thanks" }]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    // Consecutive assistant messages are merged at query time so the client
    // sees one grouped message (matching the streaming path behavior).
    // user("list files"), merged-assistant(bash + file_read), user("thanks")
    expect(response.messages).toHaveLength(3);
    expect(response.messages[0].role).toBe("user");
    expect(response.messages[1].role).toBe("assistant");
    expect(response.messages[1].toolCalls).toHaveLength(2);
    expect(response.messages[1].toolCalls![0].name).toBe("bash");
    expect(response.messages[1].toolCalls![0].result).toBe("files");
    expect(response.messages[1].toolCalls![1].name).toBe("file_read");
    expect(response.messages[1].toolCalls![1].result).toBe("file data");
    expect(response.messages[2].role).toBe("user");
    expect(response.messages[2].textSegments).toEqual(["thanks"]);
  });

  test("tool_result with is_error propagates error status", async () => {
    const conv = createConversation();
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([{ type: "text", text: "do it" }]),
    );
    await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([
        {
          type: "tool_use",
          id: "tu1",
          name: "bash",
          input: { command: "fail" },
        },
      ]),
    );
    await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        {
          type: "tool_result",
          tool_use_id: "tu1",
          content: "command not found",
          is_error: true,
        },
      ]),
    );

    const response = await handleListMessages(createTestArgs(conv.id));

    expect(response.messages).toHaveLength(2);
    const tc = response.messages[1].toolCalls![0];
    expect(tc.name).toBe("bash");
    expect(tc.result).toBe("command not found");
    expect(tc.isError).toBe(true);
  });
});

describe("handleSendMessage", () => {
  /**
   * Tests for per-conversation `enabledPlugins` wiring in the POST /v1/messages
   * handler.
   *
   * Validates that when a message mints/targets a conversation:
   * - `enabledPlugins: [...]` is applied to the live conversation via
   *   `setEnabledPlugins`, which persists to the row (setConversationEnabledPlugins)
   *   under the hood, observable via getEffectiveEnabledPluginSet.
   * - `[]` scopes the chat to no plugins (empty set).
   * - explicit `null` clears to the default (no per-chat restriction).
   * - omitting the field leaves the stored value untouched (no persist call).
   */

  const originalAuth = process.env.DISABLE_HTTP_AUTH;
  afterAll(() => {
    if (originalAuth === undefined) {
      delete process.env.DISABLE_HTTP_AUTH;
    } else {
      process.env.DISABLE_HTTP_AUTH = originalAuth;
    }
  });

  const routeGuardianReplyMock = mock(async () => ({
    consumed: false,
    decisionApplied: false,
    type: "not_consumed" as const,
  }));

  const addMessageMock = mock(
    async (
      _conversationId: string,
      role: string,
      _content?: string,
      _metadata?: Record<string, unknown>,
    ) => ({
      deduplicated: false,
      id: role === "user" ? "persisted-user-id" : "persisted-assistant-id",
    }),
  );

  const setConversationEnabledPluginsMock = mock(
    (_conversationId: string, _plugins: string[] | null) => {},
  );

  // Capture the sourceActorPrincipalId that handleSendMessage threads into
  // shouldAttachHostProxyForCapability / preactivateHostProxySkills, so tests
  // can assert the dev-bypass translation landed before the CU proxy gate.
  // The macOS "native_support" path short-circuits before reading the
  // principal, so only web/ios turns exercise the same-actor branch.
  const hostProxyAttachCalls: Array<{
    capability: string;
    sourceInterface: unknown;
    sourceActorPrincipalId: string | undefined;
  }> = [];
  const preactivateCalls: Array<{
    sourceInterface: unknown;
    sourceActorPrincipalId: string | undefined;
  }> = [];

  let mockGuardians: Array<Record<string, unknown>> | null = [
    {
      channelType: "cadet",
      contactId: "guardian-contact",
      principalId: "test-user",
      address: "test-user",
      status: "active",
    },
  ];

  const ipcCallMock = mock(
    async (): Promise<Record<string, unknown> | undefined> => ({ ok: true }),
  );

  // Install send-only doubles after the list tests have exercised real storage.
  beforeAll(async () => {
    process.env.DISABLE_HTTP_AUTH = "true";
    const realLocalActorIdentity = await import("../local-actor-identity.js");
    mock.module("../../persistence/conversation-key-store.js", () => ({
      getOrCreateConversation: () => ({ conversationId: "conv-plugins-test" }),
      getConversationByKey: () => null,
    }));
    mock.module("../guardian-reply-router.js", () => ({
      routeGuardianReply: routeGuardianReplyMock,
    }));
    mock.module("../../channels/gateway-guardian-requests.js", () => ({
      createGuardianRequest: async (params: Record<string, unknown>) => ({
        ...params,
        requestCode: "ABC123",
      }),
    }));
    mock.module("../confirmation-request-guardian-bridge.js", () => ({
      bridgeConfirmationRequestToGuardian: async () => undefined,
    }));
    mock.module("../../persistence/conversation-crud.js", () => ({
      setConversationProcessingStartedAt: () => {},
      isConversationProcessing: () => false,
      addMessage: addMessageMock,
      extractImageSourcePaths: () => undefined,
      getConversation: () => null,
      getConversationOverrideProfile: () => undefined,
      getMessages: () => [],
      provenanceFromTrustContext: (ctx: unknown) =>
        ctx
          ? { provenanceTrustClass: jsonObjectSchema.parse(ctx).trustClass }
          : { provenanceTrustClass: "unknown" },
      setConversationOriginChannelIfUnset: () => {},
      setConversationOriginInterfaceIfUnset: () => {},
      setConversationInferenceProfile: () => {},
      setConversationEnabledPlugins: setConversationEnabledPluginsMock,
      reserveMessage: mock(async () => ({ id: "msg-reserve" })),
      recordConversationPersistedSeq: () => {},
    }));
    mock.module("../../persistence/conversation-disk-view.js", () => ({
      syncMessageToDisk: () => {},
      updateMetaFile: () => {},
    }));
    mock.module("../../persistence/attachments-store.js", () => ({
      getAttachmentsByIds: () => [],
      resolveAttachmentsForPersist: () => [],
      attachmentExists: () => false,
      linkAttachmentToMessage: () => {},
      attachInlineAttachmentToMessage: () => {},
      validateAttachmentUpload: () => ({ ok: true }),
    }));
    mock.module("../../daemon/conversation-process.js", () => ({
      buildModelInfoEvent: () => ({
        type: "model_info",
        model: "claude-opus-4-7",
        provider: "anthropic",
        configuredProviders: ["anthropic"],
      }),
      isModelSlashCommand: () => false,
      formatCompactResult: () => "",
    }));
    mock.module("../local-actor-identity.js", () => ({
      ...realLocalActorIdentity,
      findLocalGuardianPrincipalId: async () =>
        mockGuardians?.find(
          (g) => g.channelType === "cadet" && g.status === "active",
        )?.principalId,
    }));
    mock.module("../trust-context-resolver.js", () => ({
      resolveTrustContext: () => ({
        trustClass: "guardian",
        sourceChannel: "cadet",
      }),
      withSourceChannel: (sourceChannel: unknown, ctx: unknown) => ({
        ...jsonObjectSchema.parse(ctx),
        sourceChannel,
      }),
    }));
    mock.module("../../daemon/host-proxy-preactivation.js", () => ({
      shouldAttachHostProxyForCapability: (
        capability: string,
        sourceInterface: unknown,
        sourceActorPrincipalId: string | undefined,
      ) => {
        hostProxyAttachCalls.push({
          capability,
          sourceInterface,
          sourceActorPrincipalId,
        });
        // Return false so the route skips proxy instantiation; we only care
        // that the translated principal reached the gate.
        return false;
      },
      preactivateHostProxySkills: (
        _conversation: unknown,
        sourceInterface: unknown,
        sourceActorPrincipalId: string | undefined,
      ) => {
        preactivateCalls.push({ sourceInterface, sourceActorPrincipalId });
      },
    }));
    mock.module("../../contacts/guardian-delivery-reader.js", () => ({
      getGuardianDelivery: async () => mockGuardians,
      guardianForChannel: (
        list: Array<Record<string, unknown>>,
        channelType: string,
      ) =>
        list.find(
          (g) => g.channelType === channelType && g.status === "active",
        ),
    }));
    mock.module("../../ipc/gateway-client.js", () => ({
      ipcCall: ipcCallMock,
    }));
  });
  function makeConversation() {
    const runAgentLoop = mock(async () => undefined);
    const persistUserMessage = mock(async () => ({
      id: "persisted-user-id",
      deduplicated: false,
    }));
    const messages: Message[] = [];
    let processing = false;
    const conversation = asConversation({
      conversationId: "conv-plugins-test",
      messages,
      abortController: null,
      currentRequestId: undefined,
      queue: mockMessageQueue({ length: 0 }),
      setTrustContext: () => {},
      replayActivityState: () => {},
      emitConfirmationStateChanged: () => {},
      emitActivityState: () => {},
      setTurnChannelContext: () => {},
      setTurnInterfaceContext: () => {},
      getTurnChannelContext: () => null,
      getTurnInterfaceContext: () => null,
      ensureActorScopedHistory: async () => {},
      isProcessing: () => processing,
      setProcessing: (value: boolean) => {
        processing = value;
      },
      // Mirrors the real Conversation.setEnabledPlugins, which persists to the
      // row via setConversationEnabledPlugins as it updates the live instance.
      setEnabledPlugins: (plugins: string[] | null): void => {
        conversation.enabledPlugins = plugins;
        setConversationEnabledPluginsMock("conv-plugins-test", plugins);
      },
      hasAnyPendingConfirmation: () => false,
      denyAllPendingConfirmations: () => {},
      enqueueMessage: () => ({ queued: true, requestId: "queued-id" }),
      persistUserMessage,
      runAgentLoop,
      setPreactivatedSkillIds: () => {},
      drainQueue: async (_reason?: string) => {},
      kickDrainQueue(
        this: { drainQueue: (reason?: string) => Promise<void> },
        reason: string = "loop_complete",
        _origin?: string,
      ) {
        return this.drainQueue(reason);
      },
      warmPromptCache: async () => {},
      getMessages: () => messages,
      assistantId: "self",
      trustContext: undefined,
      hasPendingConfirmation: () => false,
      setHostBrowserProxy: () => {},
      setHostCuProxy: () => {},
      addPreactivatedSkillId: () => {},
      usageStats: { inputTokens: 1000, outputTokens: 500, estimatedCost: 0.05 },
    });
    conversation.enabledPlugins = null;
    return { conversation, runAgentLoop, persistUserMessage };
  }

  function makeRequest(extras: Record<string, unknown> = {}) {
    return new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-cadet-actor-principal-id": "test-user",
        "x-cadet-principal-type": "actor",
      },
      body: JSON.stringify({
        conversationKey: "plugins-test-key",
        content: "hello there",
        sourceChannel: "cadet",
        interface: "macos",
        ...extras,
      }),
    });
  }

  function makeDeps(
    conversation: import("../../daemon/conversation.js").Conversation,
  ) {
    return {
      sendMessageDeps: {
        getOrCreateConversation: async () => conversation,
        assistantEventHub: Object.assign(new AssistantEventHub(), {
          publish: async () => {},
        }),
        resolveAttachments: () => [],
      },
    };
  }

  describe("secret ingress — HTTP route", () => {
    afterEach(() => setConfig("secretDetection", { enabled: false }));
    beforeEach(() => {
      setConfig("secretDetection", {
        enabled: true,
        blockIngress: true,
      });

      addMessageMock.mockClear();
    });

    test("POST /v1/messages with GitHub token returns 422 secret_blocked", async () => {
      const { conversation } = makeConversation();
      const req = makeRequest({
        content:
          "Here is my token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij1234",
      });

      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        req,
        undefined,
        202,
      );
      expect(res.status).toBe(422);

      const body = jsonObjectSchema.parse(await res.json());
      expect(body.error).toBe("secret_blocked");
      expect(body.accepted).toBe(false);
      expect(body.detectedTypes).toContain("GitHub Token");
    });

    test("POST /v1/messages with normal text returns 202 accepted", async () => {
      const { conversation } = makeConversation();
      const req = makeRequest({
        content: "Hello, can you help me with my project?",
      });

      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        req,
        undefined,
        202,
      );
      expect(res.status).toBe(202);
    });

    test("POST /v1/messages with bypassSecretCheck: true and secret returns 202", async () => {
      const { conversation } = makeConversation();
      const req = makeRequest({
        content: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij1234",
        bypassSecretCheck: true,
      });

      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        req,
        undefined,
        202,
      );
      expect(res.status).toBe(202);
    });

    test("POST /v1/messages with JWT eyJ... returns 202 (not in curated patterns)", async () => {
      const { conversation } = makeConversation();
      const req = makeRequest({
        content:
          "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      });

      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        req,
        undefined,
        202,
      );
      expect(res.status).toBe(202);
    });

    test("POST /v1/messages with blockIngress: false config and secret returns 202", async () => {
      setConfig("secretDetection", {
        enabled: true,
        blockIngress: false,
      });

      const { conversation } = makeConversation();
      const req = makeRequest({
        content: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij1234",
      });

      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        req,
        undefined,
        202,
      );
      expect(res.status).toBe(202);
    });

    test("message is NOT persisted when blocked", async () => {
      const { conversation, persistUserMessage } = makeConversation();
      const req = makeRequest({
        content: "AKIAIOSFODNN7EXAMPLE",
      });

      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        req,
        undefined,
        202,
      );
      expect(res.status).toBe(422);

      // persistUserMessage should not have been called
      expect(persistUserMessage).not.toHaveBeenCalled();
      // addMessage should not have been called
      expect(addMessageMock).not.toHaveBeenCalled();
    });
  });

  describe("handleSendMessage enabledPlugins", () => {
    beforeEach(() => {
      addMessageMock.mockClear();
      setConversationEnabledPluginsMock.mockClear();
      ipcCallMock.mockClear();
    });

    afterEach(() => {
      setConversationEnabledPluginsMock.mockClear();
    });

    test("persists and applies enabledPlugins when minting a conversation", async () => {
      const { conversation } = makeConversation();
      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        makeRequest({ enabledPlugins: ["a", "b"] }),
        undefined,
        202,
      );

      expect(res.status).toBe(202);

      // Persisted to the conversation row.
      expect(setConversationEnabledPluginsMock).toHaveBeenCalledTimes(1);
      expect(setConversationEnabledPluginsMock).toHaveBeenCalledWith(
        "conv-plugins-test",
        ["a", "b"],
      );

      // Applied to the live conversation instance: the user's selection, unioned
      // with the always-on first-party defaults (which the pills never list).
      const effective = getEffectiveEnabledPluginSet(conversation);
      expect(effective?.has("a")).toBe(true);
      expect(effective?.has("b")).toBe(true);
      expect(effective?.has("default-memory")).toBe(true);
    });

    test("empty array scopes the chat to no plugins", async () => {
      const { conversation } = makeConversation();
      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        makeRequest({ enabledPlugins: [] }),
        undefined,
        202,
      );

      expect(res.status).toBe(202);
      expect(setConversationEnabledPluginsMock).toHaveBeenCalledWith(
        "conv-plugins-test",
        [],
      );
      // No user plugins are in scope, but the always-on first-party defaults are
      // never filtered out — core runtime infra must keep running.
      const effective = getEffectiveEnabledPluginSet(conversation);
      expect(effective).not.toBeNull();
      expect(effective?.has("default-memory")).toBe(true);
      expect(effective?.has("a")).toBe(false);
    });

    test("explicit null clears to the default (no per-chat restriction)", async () => {
      const { conversation } = makeConversation();
      conversation.enabledPlugins = ["pre-existing"];
      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        makeRequest({ enabledPlugins: null }),
        undefined,
        202,
      );

      expect(res.status).toBe(202);
      expect(setConversationEnabledPluginsMock).toHaveBeenCalledWith(
        "conv-plugins-test",
        null,
      );
      expect(getEffectiveEnabledPluginSet(conversation)).toBeNull();
    });

    test("omitting the field leaves the stored value untouched", async () => {
      const { conversation } = makeConversation();
      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        makeRequest(),
        undefined,
        202,
      );

      expect(res.status).toBe(202);
      expect(setConversationEnabledPluginsMock).not.toHaveBeenCalled();
      expect(getEffectiveEnabledPluginSet(conversation)).toBeNull();
    });

    test("rejects non-array, non-null enabledPlugins values", async () => {
      const { conversation } = makeConversation();
      const res = await callHandler(
        (args) => handleSendMessage(args, makeDeps(conversation)),
        makeRequest({ enabledPlugins: "not-an-array" }),
        undefined,
        202,
      );

      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).toContain("enabledPlugins");
      expect(setConversationEnabledPluginsMock).not.toHaveBeenCalled();
    });
  });

  const _testAuthContext: AuthContext = {
    subject: "actor:self:test-actor",
    principalType: "actor",
    assistantId: "self",
    actorPrincipalId: "test-actor",
    scopeProfile: "actor_client_v1",
    scopes: new Set([
      "chat.read",
      "chat.write",
      "approval.read",
      "approval.write",
      "settings.read",
      "settings.write",
      "attachments.read",
      "attachments.write",
      "calls.read",
      "calls.write",
    ]),
    policyEpoch: 1,
  };

  // ── Helper: create a minimal mock conversation ─────────────────────────────
  function makeParityConversation(overrides: Record<string, unknown> = {}) {
    return asConversation({
      setTrustContext: () => {},
      replayActivityState: () => {},
      addPreactivatedSkillId: () => {},
      emitConfirmationStateChanged: () => {},
      emitActivityState: () => {},
      setTurnChannelContext: () => {},
      setTurnInterfaceContext: () => {},
      ensureActorScopedHistory: async () => {},
      usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
      isProcessing: () => false,
      hasAnyPendingConfirmation: () => false,
      denyAllPendingConfirmations: () => {},
      enqueueMessage: () => ({ queued: true, requestId: "queued-id" }),
      persistUserMessage: mock(async () => ({
        id: "persisted-user-id",
        deduplicated: false,
      })),
      runAgentLoop: mock(async () => undefined),
      getMessages: () => [],
      assistantId: "self",
      trustContext: undefined,
      hasPendingConfirmation: () => false,
      ...overrides,
    });
  }

  // ── Helper: create an HTTP request to POST /v1/messages ────────────────────
  function makeParityRequest(
    content: string,
    extra: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    return new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-cadet-actor-principal-id": "test-user",
        "x-cadet-principal-type": "actor",
        ...headers,
      },
      body: JSON.stringify({
        conversationKey: "parity-test-key",
        content,
        sourceChannel: "cadet",
        interface: "macos",
        ...extra,
      }),
    });
  }

  // ── Helper: send a message through handleSendMessage ───────────────────────
  async function sendMessage(
    content: string,
    conversationObj: import("../../daemon/conversation.js").Conversation,
    extra: Record<string, unknown> = {},
    options: {
      onGetOrCreateConversation?: (
        conversationId: string,
        opts?: ConversationCreateOptions,
      ) => void;
      headers?: Record<string, string>;
    } = {},
  ) {
    return callHandler(
      (args) =>
        handleSendMessage(args, {
          sendMessageDeps: {
            getOrCreateConversation: async (conversationId, opts) => {
              options.onGetOrCreateConversation?.(conversationId, opts);
              return conversationObj;
            },
            assistantEventHub: Object.assign(new AssistantEventHub(), {
              publish: async () => {},
            }),
            resolveAttachments: () => [],
          },
        }),
      makeParityRequest(content, extra, options.headers ?? {}),
      undefined,
      202,
    );
  }

  // ============================================================================
  // RECORDING INTENT — deliberately NOT intercepted on HTTP path
  // ============================================================================
  describe("HTTP POST /v1/messages does not intercept recording intents (by design)", () => {
    beforeEach(() => {
      routeGuardianReplyMock.mockClear();
      addMessageMock.mockClear();
    });

    test("recording commands pass through to the agent loop as regular messages", async () => {
      // The HTTP path deliberately does not intercept recording commands.
      // Dedicated /v1/recording/* endpoints handle recording lifecycle.
      // Text-based recording intent interception was retired with the
      // legacy handleUserMessage entry point.
      const persistUserMessage = mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }));
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage("start recording", conversation);

      expect(res.status).toBe(202);
      expect(persistUserMessage).toHaveBeenCalledTimes(1);
      expect(runAgentLoop).toHaveBeenCalledTimes(1);
    });

    test("structured commandIntent recording actions are ignored by HTTP path", async () => {
      // Even when the request includes a structured commandIntent for recording,
      // the HTTP path does not parse or act on it — handleSendMessage only reads
      // content, conversationKey, attachmentIds, sourceChannel, and interface.
      // This ensures a future regression that starts parsing commandIntent would
      // be caught.
      const persistUserMessage = mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }));
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage("start screen recording", conversation, {
        commandIntent: { type: "start_recording", payload: "screen" },
      });

      expect(res.status).toBe(202);
      expect(persistUserMessage).toHaveBeenCalledTimes(1);
      expect(runAgentLoop).toHaveBeenCalledTimes(1);
    });

    test("stop recording commands pass through to the agent loop", async () => {
      const persistUserMessage = mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }));
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage("stop recording", conversation);

      expect(res.status).toBe(202);
      expect(persistUserMessage).toHaveBeenCalledTimes(1);
      expect(runAgentLoop).toHaveBeenCalledTimes(1);
    });
  });

  // ============================================================================
  // CLIENT TIMEZONE — optional HTTP metadata
  // ============================================================================
  describe("HTTP POST /v1/messages clientTimezone transport metadata", () => {
    beforeEach(() => {
      routeGuardianReplyMock.mockClear();
      addMessageMock.mockClear();
    });

    test("passes canonical clientTimezone through host-proxy transport", async () => {
      const persistUserMessage = mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }));
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });
      let capturedOptions: ConversationCreateOptions | undefined;

      const res = await sendMessage(
        "hello",
        conversation,
        { clientTimezone: "america/new_york" },
        {
          onGetOrCreateConversation: (_conversationId, opts) => {
            capturedOptions = opts;
          },
        },
      );

      expect(res.status).toBe(202);
      expect(capturedOptions).toEqual({
        transport: {
          channelId: "cadet",
          interfaceId: "macos",
          clientTimezone: "America/New_York",
        },
      });
    });

    test("passes canonical clientTimezone through non-host-proxy transport", async () => {
      const persistUserMessage = mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }));
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });
      let capturedOptions: ConversationCreateOptions | undefined;

      const res = await sendMessage(
        "hello",
        conversation,
        { interface: "ios", clientTimezone: "europe/london" },
        {
          onGetOrCreateConversation: (_conversationId, opts) => {
            capturedOptions = opts;
          },
        },
      );

      expect(res.status).toBe(202);
      expect(capturedOptions).toEqual({
        transport: {
          channelId: "cadet",
          interfaceId: "ios",
          clientTimezone: "Europe/London",
        },
      });
    });

    test("drops invalid clientTimezone without rejecting the message", async () => {
      const persistUserMessage = mock(async () => ({
        id: "persisted-msg-id",
        deduplicated: false,
      }));
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });
      let capturedOptions: ConversationCreateOptions | undefined;

      const res = await sendMessage(
        "hello",
        conversation,
        { clientTimezone: "not-a-timezone" },
        {
          onGetOrCreateConversation: (_conversationId, opts) => {
            capturedOptions = opts;
          },
        },
      );

      expect(res.status).toBe(202);
      expect(capturedOptions).toEqual({
        transport: {
          channelId: "cadet",
          interfaceId: "macos",
        },
      });
      expect(persistUserMessage).toHaveBeenCalledTimes(1);
      expect(runAgentLoop).toHaveBeenCalledTimes(1);
    });
  });

  describe("HTTP POST /v1/messages visibleAppId transport metadata", () => {
    beforeEach(() => {
      routeGuardianReplyMock.mockClear();
      addMessageMock.mockClear();
    });

    async function captureTransport(
      body: Record<string, unknown>,
    ): Promise<Record<string, unknown> | undefined> {
      const conversation = makeParityConversation({
        persistUserMessage: mock(async () => ({
          id: "persisted-msg-id",
          deduplicated: false,
        })),
        runAgentLoop: mock(async () => undefined),
      });
      let capturedOptions: ConversationCreateOptions | undefined;

      const res = await sendMessage("hello", conversation, body, {
        onGetOrCreateConversation: (_conversationId, opts) => {
          capturedOptions = opts;
        },
      });

      expect(res.status).toBe(202);
      return jsonObjectSchema.optional().parse(capturedOptions?.transport);
    }

    test("carries the reported visible app onto the transport", async () => {
      expect(await captureTransport({ visibleAppId: "app-abc" })).toEqual({
        channelId: "cadet",
        interfaceId: "macos",
        visibleAppId: "app-abc",
      });
    });

    test("omits visibleAppId when no app is in view", async () => {
      expect(await captureTransport({})).toEqual({
        channelId: "cadet",
        interfaceId: "macos",
      });
    });

    test("carries a long plugin-bundled app id, which the viewer can open", async () => {
      // `plugins~<plugin>~<app>`, both segments at the filesystem's 255-byte
      // ceiling. The open route resolves ids this long, so ingress must not clip
      // them or the app on screen goes unreported.
      const longPluginAppId = `plugins~${"p".repeat(255)}~${"a".repeat(255)}`;

      expect(await captureTransport({ visibleAppId: longPluginAppId })).toEqual(
        {
          channelId: "cadet",
          interfaceId: "macos",
          visibleAppId: longPluginAppId,
        },
      );
    });

    test("drops a traversal-shaped visibleAppId without rejecting the message", async () => {
      expect(
        await captureTransport({ visibleAppId: "../../etc/passwd" }),
      ).toEqual({
        channelId: "cadet",
        interfaceId: "macos",
      });
    });
  });

  // ============================================================================
  // CLIENT METADATA — sanitized x-cadet-* headers persisted under
  // metadata.client for turn analytics
  // ============================================================================
  describe("HTTP POST /v1/messages client metadata headers", () => {
    beforeEach(() => {
      routeGuardianReplyMock.mockClear();
      addMessageMock.mockClear();
    });

    const clientMetadataHeaders = {
      "x-cadet-browser-family": "safari",
      "x-cadet-browser-version": "17",
      "x-cadet-client-os": "ios",
      "x-cadet-interface-version": "1.2.3",
    };

    test("persists client metadata on immediate user messages", async () => {
      const persistUserMessage = mock(
        async (_options: { metadata?: Record<string, unknown> }) => ({
          id: "persisted-msg-id",
          deduplicated: false,
        }),
      );
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage(
        "hello",
        conversation,
        {},
        {
          headers: clientMetadataHeaders,
        },
      );

      expect(res.status).toBe(202);
      expect(persistUserMessage).toHaveBeenCalledTimes(1);
      const persistCall = persistUserMessage.mock.calls[0];
      expect(persistCall).toBeDefined();
      const [persistOptions] = persistCall;
      expect(persistOptions.metadata).toEqual({
        client: {
          browser_family: "safari",
          browser_version: "17",
          os: "ios",
          interface_version: "1.2.3",
        },
      });
    });

    test("persists client metadata on queued user messages", async () => {
      const enqueueMessage = mock(
        (_options: { metadata?: Record<string, unknown> }) => ({
          queued: true,
          requestId: "queued-id",
        }),
      );
      const conversation = makeParityConversation({
        isProcessing: () => true,
        enqueueMessage,
      });

      const res = await sendMessage(
        "hello",
        conversation,
        {},
        {
          headers: clientMetadataHeaders,
        },
      );

      expect(res.status).toBe(202);
      expect(enqueueMessage).toHaveBeenCalledTimes(1);
      const enqueueCall = enqueueMessage.mock.calls[0];
      expect(enqueueCall).toBeDefined();
      const [enqueueOptions] = enqueueCall;
      expect(enqueueOptions.metadata).toMatchObject({
        client: {
          browser_family: "safari",
          browser_version: "17",
          os: "ios",
          interface_version: "1.2.3",
        },
      });
    });

    test("malformed header values are dropped, valid ones kept", async () => {
      const persistUserMessage = mock(
        async (_options: { metadata?: Record<string, unknown> }) => ({
          id: "persisted-msg-id",
          deduplicated: false,
        }),
      );
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage(
        "hello",
        conversation,
        {},
        {
          headers: {
            // Uppercase + space + disallowed chars → normalized or dropped.
            "x-cadet-browser-family": "  SAFARI  ",
            "x-cadet-browser-version": "not allowed!",
            "x-cadet-client-os": "a".repeat(65),
          },
        },
      );

      expect(res.status).toBe(202);
      const [persistOptions] = persistUserMessage.mock.calls[0];
      expect(persistOptions.metadata).toEqual({
        client: { browser_family: "safari" },
      });
    });

    test("no client metadata headers → metadata unchanged", async () => {
      const persistUserMessage = mock(
        async (_options: { metadata?: Record<string, unknown> }) => ({
          id: "persisted-msg-id",
          deduplicated: false,
        }),
      );
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage("hello", conversation);

      expect(res.status).toBe(202);
      const [persistOptions] = persistUserMessage.mock.calls[0];
      expect(persistOptions.metadata).toBeUndefined();
    });

    // Persistence merges the row's `client.os` from two sources and only one of
    // them is this row's own: the request. Threading the body's `clientOs` is
    // what lets it tell a reported OS apart from the one a transport-less turn
    // inherits off the live conversation.
    test("threads the body clientOs as this row's own OS evidence", async () => {
      const persistUserMessage = mock(
        async (_options: { requestClientOs?: string }) => ({
          id: "persisted-msg-id",
          deduplicated: false,
        }),
      );
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage("hello", conversation, {
        clientOs: "macos",
      });

      expect(res.status).toBe(202);
      const [persistOptions] = persistUserMessage.mock.calls[0];
      expect(persistOptions.requestClientOs).toBe("macos");
    });

    test("omits the OS evidence when the body reports no clientOs", async () => {
      const persistUserMessage = mock(
        async (_options: { requestClientOs?: string }) => ({
          id: "persisted-msg-id",
          deduplicated: false,
        }),
      );
      const runAgentLoop = mock(async () => undefined);
      const conversation = makeParityConversation({
        persistUserMessage,
        runAgentLoop,
      });

      const res = await sendMessage("hello", conversation);

      expect(res.status).toBe(202);
      const [persistOptions] = persistUserMessage.mock.calls[0];
      expect(persistOptions.requestClientOs).toBeUndefined();
    });
  });

  // ============================================================================
  // TRUST CONTEXT — derived from the gateway guardian binding
  // ============================================================================
  describe("HTTP POST /v1/messages trust context from the gateway binding", () => {
    beforeEach(() => {
      mockGuardians = [
        {
          channelType: "cadet",
          contactId: "guardian-contact",
          principalId: "test-user",
          address: "test-user",
          status: "active",
        },
      ];
    });

    function requestAs(principalId: string, sourceChannel = "cadet") {
      return new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-cadet-actor-principal-id": principalId,
          "x-cadet-principal-type": "actor",
        },
        body: JSON.stringify({
          conversationKey: "trust-test-key",
          content: "hi",
          sourceChannel,
          interface: "macos",
        }),
      });
    }

    async function trustContextFor(
      principalId: string,
      sourceChannel = "cadet",
    ): Promise<Record<string, unknown>> {
      let captured: Record<string, unknown> | undefined;
      const conversation = makeParityConversation({
        setTrustContext: (ctx: Record<string, unknown>) => {
          captured = ctx;
        },
      });
      const res = await callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async () => conversation,
              assistantEventHub: Object.assign(new AssistantEventHub(), {
                publish: async () => {},
              }),
              resolveAttachments: () => [],
            },
          }),
        requestAs(principalId, sourceChannel),
        undefined,
        202,
      );
      expect(res.status).toBe(202);
      return captured ?? {};
    }

    async function trustClassFor(principalId: string): Promise<string> {
      return z.string().parse((await trustContextFor(principalId)).trustClass);
    }

    test("guardian principal resolves to guardian context", async () => {
      expect(await trustClassFor("test-user")).toBe("guardian");
    });

    test("non-guardian principal stays unknown", async () => {
      expect(await trustClassFor("cadet-principal-stranger")).toBe("unknown");
    });

    test("a stale JWT principal stays unknown after the gateway rebinds", async () => {
      mockGuardians = [
        {
          channelType: "cadet",
          contactId: "guardian-contact",
          principalId: "cadet-principal-stale",
          address: "cadet-principal-stale",
          status: "active",
        },
      ];

      expect(await trustClassFor("cadet-principal-healed")).toBe("unknown");
    });

    test("dev-bypass maps the gateway guardian principal to guardian", async () => {
      expect(await trustClassFor("dev-bypass")).toBe("guardian");
    });

    test("dev-bypass fails closed to unknown on an empty gateway", async () => {
      // No active gateway binding: dev-bypass cannot translate to a real guardian.
      mockGuardians = [];
      expect(await trustClassFor("dev-bypass")).toBe("unknown");
    });

    test("preserves the request body channel on the guardian-match happy path", async () => {
      const ctx = await trustContextFor("test-user", "telegram");
      expect(ctx.trustClass).toBe("guardian");
      expect(ctx.sourceChannel).toBe("telegram");
    });

    // A web turn's "dev-bypass" principal must translate to the real guardian
    // principal before the CU same-actor proxy-attachment gate,
    // so it matches the macOS client's SSE-registered principal.
    test("dev-bypass is translated to the guardian principal before the CU proxy attach gate (web turn)", async () => {
      hostProxyAttachCalls.length = 0;
      preactivateCalls.length = 0;
      const conversation = makeParityConversation();
      const res = await callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async () => conversation,
              assistantEventHub: Object.assign(new AssistantEventHub(), {
                publish: async () => {},
              }),
              resolveAttachments: () => [],
            },
          }),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-actor-principal-id": "dev-bypass",
            "x-cadet-principal-type": "actor",
          },
          body: JSON.stringify({
            conversationKey: "cu-attach-key",
            content: "hi",
            sourceChannel: "cadet",
            interface: "web",
          }),
        }),
        undefined,
        202,
      );
      expect(res.status).toBe(202);

      // The CU attach gate receives the translated guardian principal, not
      // the raw "dev-bypass" string.
      const cuCall = hostProxyAttachCalls.find(
        (c) => c.capability === "host_cu",
      );
      expect(cuCall).toBeDefined();
      expect(cuCall?.sourceActorPrincipalId).toBe("test-user");
      expect(cuCall?.sourceActorPrincipalId).not.toBe("dev-bypass");

      // Preactivation receives the same translated principal.
      const preactivateCall = preactivateCalls[0];
      expect(preactivateCall?.sourceActorPrincipalId).toBe("test-user");
    });

    test("real (non-dev-bypass) principal passes through the CU proxy attach gate unchanged", async () => {
      hostProxyAttachCalls.length = 0;
      const conversation = makeParityConversation();
      await callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async () => conversation,
              assistantEventHub: Object.assign(new AssistantEventHub(), {
                publish: async () => {},
              }),
              resolveAttachments: () => [],
            },
          }),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-actor-principal-id": "real-jwt-principal",
            "x-cadet-principal-type": "actor",
          },
          body: JSON.stringify({
            conversationKey: "cu-attach-real-key",
            content: "hi",
            sourceChannel: "cadet",
            interface: "web",
          }),
        }),
        undefined,
        202,
      );

      const cuCall = hostProxyAttachCalls.find(
        (c) => c.capability === "host_cu",
      );
      expect(cuCall?.sourceActorPrincipalId).toBe("real-jwt-principal");
    });
  });
});

describe("persistOnboardingArtifacts", () => {
  const TEST_DIR = process.env.CADET_WORKSPACE_DIR!;

  function interceptWrites() {
    const sidecar = spyOn(
      relationshipState,
      "writeOnboardingSidecar",
    ).mockImplementation(() => {});
    const relationship = spyOn(
      relationshipState,
      "writeRelationshipState",
    ).mockResolvedValue(undefined);
    const section = spyOn(
      personaResolver,
      "writeOnboardingSection",
    ).mockImplementation(() => {});
    return { sidecar, relationship, section };
  }

  let writes: ReturnType<typeof interceptWrites>;

  function workspacePath(file: string): string {
    return join(TEST_DIR, file);
  }

  beforeEach(() => {
    mkdirSync(TEST_DIR, { recursive: true });
    writes = interceptWrites();
  });

  afterEach(() => {
    writes.sidecar.mockRestore();
    writes.relationship.mockRestore();
    writes.section.mockRestore();
    const p = workspacePath("IDENTITY.md");
    if (existsSync(p)) {
      rmSync(p, { force: true });
    }
  });

  test("seeds IDENTITY.md with assistant name when file does not exist", () => {
    persistOnboardingArtifacts({
      tools: ["slack"],
      tasks: ["email"],
      tone: "balanced",
      assistantName: "Nova",
    });

    const content = readFileSync(workspacePath("IDENTITY.md"), "utf-8");
    expect(content).toBe("# Identity\n\n- **Name:** Nova\n");
  });

  test("seeds IDENTITY.md when both names are provided", () => {
    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "professional",
      userName: "Alex",
      assistantName: "Pax",
    });

    expect(readFileSync(workspacePath("IDENTITY.md"), "utf-8")).toBe(
      "# Identity\n\n- **Name:** Pax\n",
    );
  });

  test("updates Name field in existing IDENTITY.md template", () => {
    writeFileSync(
      workspacePath("IDENTITY.md"),
      "# Identity\n\n- **Name:** _(not yet chosen)_\n- **Role:** _(not yet established)_\n",
    );

    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "casual",
      assistantName: "NewName",
    });

    const content = readFileSync(workspacePath("IDENTITY.md"), "utf-8");
    expect(content).toBe(
      "# Identity\n\n- **Name:** NewName\n- **Role:** _(not yet established)_\n",
    );
  });

  test("updates old-format Name field in existing IDENTITY.md", () => {
    writeFileSync(
      workspacePath("IDENTITY.md"),
      "# Identity\n\n- Name: OldFormat\n",
    );

    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "casual",
      assistantName: "NewName",
    });

    const content = readFileSync(workspacePath("IDENTITY.md"), "utf-8");
    expect(content).toBe("# Identity\n\n- **Name:** NewName\n");
  });

  test("does not touch existing file without Name field", () => {
    writeFileSync(
      workspacePath("IDENTITY.md"),
      "# Identity\n\nCustom content here\n",
    );

    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "casual",
      assistantName: "NewName",
    });

    const content = readFileSync(workspacePath("IDENTITY.md"), "utf-8");
    expect(content).toBe("# Identity\n\nCustom content here\n");
  });

  test("skips IDENTITY.md when assistantName is missing", () => {
    persistOnboardingArtifacts({
      tools: ["notion"],
      tasks: ["project-management"],
      tone: "balanced",
      userName: "Alex",
    });

    expect(existsSync(workspacePath("IDENTITY.md"))).toBe(false);
  });

  test("skips IDENTITY.md when assistantName is whitespace-only", () => {
    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "balanced",
      assistantName: "   ",
    });

    expect(existsSync(workspacePath("IDENTITY.md"))).toBe(false);
  });

  test("trims whitespace from assistantName before writing", () => {
    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "balanced",
      assistantName: "  Nova  ",
    });

    expect(readFileSync(workspacePath("IDENTITY.md"), "utf-8")).toBe(
      "# Identity\n\n- **Name:** Nova\n",
    );
  });

  test("passes onboarding payload to writeOnboardingSidecar", () => {
    const payload = {
      tools: ["slack", "linear"],
      tasks: ["code-building", "writing"],
      tone: "professional",
      userName: "Alex",
      assistantName: "Nova",
    };

    persistOnboardingArtifacts(payload);

    expect(writes.sidecar).toHaveBeenCalledWith(payload);
  });

  test("triggers writeRelationshipState fire-and-forget", () => {
    persistOnboardingArtifacts({
      tools: [],
      tasks: [],
      tone: "balanced",
    });

    expect(writes.relationship).toHaveBeenCalledTimes(1);
  });

  test("calls writeOnboardingSection with normalized data", () => {
    const payload = {
      tools: ["slack", "linear"],
      tasks: ["code-building", "writing"],
      tone: "professional",
      userName: "Alex",
      assistantName: "Nova",
    };

    persistOnboardingArtifacts(payload);

    expect(writes.section).toHaveBeenCalledWith(
      normalizeOnboardingContext(payload),
    );
  });
});
