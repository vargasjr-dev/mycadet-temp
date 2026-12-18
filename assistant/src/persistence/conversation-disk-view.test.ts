import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { z } from "zod";

import { assertNotLiveDb } from "../__tests__/assert-not-live-db.js";
import { callHandler } from "../__tests__/helpers/call-route-handler.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { setConfig } from "../__tests__/helpers/set-config.js";
import { createAssistantMessage } from "../agent/message-types.js";
import type { AssistantEventEnvelope } from "../api/index.js";
import type {
  TurnChannelContext,
  TurnInterfaceContext,
} from "../channels/types.js";
import type { Conversation } from "../daemon/conversation.js";
import type { EnqueueMessageOptions } from "../daemon/conversation-messaging.js";
import { persistUserMessage } from "../daemon/conversation-messaging.js";
import type { HostCuProxy } from "../daemon/host-cu-proxy.js";
import type { TrustContext } from "../daemon/trust-context-types.js";
import * as gatewayClient from "../ipc/gateway-client.js";
import {
  AssistantEventHub,
  assistantEventHub,
} from "../runtime/assistant-event-hub.js";
import type { AuthContext } from "../runtime/auth/types.js";
import * as pendingInteractions from "../runtime/pending-interactions.js";
import {
  handleSendMessage,
  sendMessageResponseSchema,
} from "../runtime/routes/conversation-routes.js";
import {
  findMessageIdByClientMessageId,
  getConversation,
  getMessages as readPersistedMessages,
  provenanceFromTrustContext,
} from "./conversation-crud.js";
import {
  _resetFirstConversationSeenForTesting,
  getConversationByKey,
  getOrCreateConversation as getOrCreateConversationMapping,
} from "./conversation-key-store.js";
import {
  conversationKeys,
  conversations,
  messages,
} from "./schema/conversations.js";

const workspaceDir = process.env.CADET_WORKSPACE_DIR!;
const conversationsDir = join(workspaceDir, "conversations");
mkdirSync(conversationsDir, { recursive: true });

import { readdirSync } from "node:fs";

import {
  linkAttachmentToMessage,
  uploadAttachment,
} from "./attachments-store.js";
import {
  addMessage,
  createConversation,
  deleteMessageById,
  relinkAttachments,
  updateMessageContent,
} from "./conversation-crud.js";
import {
  clearAll,
  deleteConversation,
  updateConversationTitle,
} from "./conversation-crud.js";
import { getConversationDirName } from "./conversation-directories.js";
import { getConversationDirPath } from "./conversation-directories.js";
import {
  flattenContentBlocks,
  initConversationDir,
  rebuildConversationDiskViewFromDbState,
  removeConversationDir,
  resolveUniqueFilename,
  syncMessageToDisk,
  updateMetaFile,
} from "./conversation-disk-view.js";
import { getDb } from "./db-connection.js";
import { initializeDb } from "./db-init.js";
import { rawRun } from "./raw-query.js";
// Seed the workspace config for real: memory off so `addMessage` (called
// without `skipIndexing` by the fake agent loop) does not index into the
// memory subsystem, and secret detection off to match the prior behavior of
// these route sends.
setConfig("memory", { enabled: false, v2: { enabled: false } });
setConfig("secretDetection", { enabled: false });

await initializeDb();

function resetTables() {
  const db = getDb();
  db.run("DELETE FROM message_attachments");
  db.run("DELETE FROM attachments");
  db.run("DELETE FROM messages");
  db.run("DELETE FROM conversations");
}

function getLegacyConversationDirName(id: string, createdAtMs: number): string {
  return `${id}_${new Date(createdAtMs).toISOString().replace(/:/g, "-")}`;
}

// ---------------------------------------------------------------------------
// getConversationDirName
// ---------------------------------------------------------------------------

describe("getConversationDirName", () => {
  test("produces filesystem-safe name with colons replaced by hyphens", () => {
    // 2026-03-18T14:23:00.000Z
    const ts = new Date("2026-03-18T14:23:00.000Z").getTime();
    const name = getConversationDirName("abc123", ts);
    expect(name).toBe("2026-03-18T14-23-00.000Z_abc123");
    // No colons in the name (safe for Windows/macOS/Linux)
    expect(name).not.toContain(":");
  });

  test("handles epoch zero", () => {
    const name = getConversationDirName("conv0", 0);
    expect(name).toBe("1970-01-01T00-00-00.000Z_conv0");
  });
});

// ---------------------------------------------------------------------------
// getConversationDirPath
// ---------------------------------------------------------------------------

describe("getConversationDirPath", () => {
  test("returns absolute path under conversations dir", () => {
    const ts = Date.now();
    const dirPath = getConversationDirPath("test-id", ts);
    expect(dirPath.startsWith(conversationsDir)).toBe(true);
    expect(dirPath).toContain("_test-id");
  });
});

// ---------------------------------------------------------------------------
// initConversationDir
// ---------------------------------------------------------------------------

describe("initConversationDir", () => {
  beforeEach(resetTables);

  test("creates directory and writes valid meta.json", () => {
    const now = Date.now();
    initConversationDir({
      id: "conv-init-1",
      title: "Test Conversation",
      createdAt: now,
      conversationType: "standard",
      originChannel: "desktop",
    });

    const dirPath = getConversationDirPath("conv-init-1", now);
    expect(existsSync(dirPath)).toBe(true);

    const metaPath = join(dirPath, "meta.json");
    expect(existsSync(metaPath)).toBe(true);

    const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
    expect(meta.id).toBe("conv-init-1");
    expect(meta.title).toBe("Test Conversation");
    expect(meta.type).toBe("standard");
    expect(meta.channel).toBe("desktop");
    expect(meta.createdAt).toBe(new Date(now).toISOString());
    expect(meta.updatedAt).toBe(new Date(now).toISOString());

    // Cleanup
    rmSync(dirPath, { recursive: true, force: true });
  });

  test("handles null title and null originChannel", () => {
    const now = Date.now();
    initConversationDir({
      id: "conv-init-null",
      title: null,
      createdAt: now,
      conversationType: "background",
      originChannel: null,
    });

    const dirPath = getConversationDirPath("conv-init-null", now);
    const meta = JSON.parse(readFileSync(join(dirPath, "meta.json"), "utf-8"));
    expect(meta.title).toBeNull();
    expect(meta.channel).toBeNull();
    expect(meta.type).toBe("background");

    rmSync(dirPath, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// updateMetaFile
// ---------------------------------------------------------------------------

describe("updateMetaFile", () => {
  beforeEach(resetTables);

  test("rewrites meta.json with updated fields", () => {
    const created = Date.now();
    const updated = created + 5000;

    initConversationDir({
      id: "conv-update",
      title: "Original",
      createdAt: created,
      conversationType: "standard",
      originChannel: null,
    });

    updateMetaFile({
      id: "conv-update",
      title: "Updated Title",
      createdAt: created,
      updatedAt: updated,
      conversationType: "standard",
      originChannel: "telegram",
    });

    const dirPath = getConversationDirPath("conv-update", created);
    const meta = JSON.parse(readFileSync(join(dirPath, "meta.json"), "utf-8"));
    expect(meta.title).toBe("Updated Title");
    expect(meta.channel).toBe("telegram");
    expect(meta.updatedAt).toBe(new Date(updated).toISOString());

    rmSync(dirPath, { recursive: true, force: true });
  });

  test("reuses legacy directory names when the new directory does not exist", () => {
    const created = Date.now();
    const legacyDirName = getLegacyConversationDirName("conv-legacy", created);
    const legacyDirPath = join(conversationsDir, legacyDirName);
    mkdirSync(legacyDirPath, { recursive: true });

    updateMetaFile({
      id: "conv-legacy",
      title: "Legacy",
      createdAt: created,
      updatedAt: created + 1234,
      conversationType: "standard",
      originChannel: "desktop",
    });

    expect(existsSync(join(legacyDirPath, "meta.json"))).toBe(true);
    expect(existsSync(getConversationDirPath("conv-legacy", created))).toBe(
      false,
    );

    rmSync(legacyDirPath, { recursive: true, force: true });
  });

  test("recreates a missing directory before rewriting meta.json", () => {
    const created = Date.now();
    const updated = created + 2500;
    initConversationDir({
      id: "conv-update-recreate",
      title: "Original",
      createdAt: created,
      conversationType: "standard",
      originChannel: null,
    });

    const dirPath = getConversationDirPath("conv-update-recreate", created);
    rmSync(dirPath, { recursive: true, force: true });

    updateMetaFile({
      id: "conv-update-recreate",
      title: "Recreated",
      createdAt: created,
      updatedAt: updated,
      conversationType: "standard",
      originChannel: "desktop",
    });

    expect(existsSync(dirPath)).toBe(true);
    expect(existsSync(join(dirPath, "meta.json"))).toBe(true);

    const meta = JSON.parse(readFileSync(join(dirPath, "meta.json"), "utf-8"));
    expect(meta.title).toBe("Recreated");
    expect(meta.channel).toBe("desktop");
    expect(meta.updatedAt).toBe(new Date(updated).toISOString());

    rmSync(dirPath, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// flattenContentBlocks
// ---------------------------------------------------------------------------

describe("flattenContentBlocks", () => {
  test("extracts text from text blocks", () => {
    const blocks = JSON.stringify([
      { type: "text", text: "Hello" },
      { type: "text", text: "World" },
    ]);
    const result = flattenContentBlocks(blocks);
    expect(result.content).toBe("Hello\nWorld");
    expect(result.toolCalls).toEqual([]);
    expect(result.toolResults).toEqual([]);
  });

  test("extracts tool_use blocks", () => {
    const blocks = JSON.stringify([
      { type: "tool_use", name: "image_resize", input: { width: 800 } },
    ]);
    const result = flattenContentBlocks(blocks);
    expect(result.toolCalls).toEqual([
      { name: "image_resize", input: { width: 800 } },
    ]);
  });

  test("extracts tool_result blocks", () => {
    const blocks = JSON.stringify([{ type: "tool_result", content: "Done!" }]);
    const result = flattenContentBlocks(blocks);
    expect(result.toolResults).toEqual([{ content: "Done!" }]);
  });

  test("skips image and file blocks", () => {
    const blocks = JSON.stringify([
      { type: "text", text: "Here is an image" },
      { type: "image", source: { data: "base64..." } },
      { type: "file", path: "/tmp/test.txt" },
    ]);
    const result = flattenContentBlocks(blocks);
    expect(result.content).toBe("Here is an image");
    expect(result.toolCalls).toEqual([]);
    expect(result.toolResults).toEqual([]);
  });

  test("handles plain text (non-JSON) content", () => {
    const result = flattenContentBlocks("Just a string message");
    expect(result.content).toBe("Just a string message");
  });

  test("handles non-array JSON gracefully", () => {
    const result = flattenContentBlocks(
      JSON.stringify({ text: "not an array" }),
    );
    expect(result.content).toBe(JSON.stringify({ text: "not an array" }));
  });

  test("handles mixed block types", () => {
    const blocks = JSON.stringify([
      { type: "text", text: "Can you resize this?" },
      { type: "image", source: { data: "abc" } },
      { type: "tool_use", name: "image_resize", input: { width: 800 } },
      { type: "tool_result", content: "Resized to 800x600" },
      { type: "text", text: "Done." },
    ]);
    const result = flattenContentBlocks(blocks);
    expect(result.content).toBe("Can you resize this?\nDone.");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolResults).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// resolveUniqueFilename
// ---------------------------------------------------------------------------

describe("resolveUniqueFilename", () => {
  test("returns original filename when no collision", () => {
    const dir = mkdtempSync(join(tmpdir(), "unique-fn-"));
    expect(resolveUniqueFilename(dir, "photo.png")).toBe("photo.png");
    rmSync(dir, { recursive: true });
  });

  test("appends -2, -3 on collision", () => {
    const dir = mkdtempSync(join(tmpdir(), "unique-fn-"));
    writeFileSync(join(dir, "photo.png"), "");
    expect(resolveUniqueFilename(dir, "photo.png")).toBe("photo-2.png");

    writeFileSync(join(dir, "photo-2.png"), "");
    expect(resolveUniqueFilename(dir, "photo.png")).toBe("photo-3.png");

    rmSync(dir, { recursive: true });
  });

  test("handles files without extension", () => {
    const dir = mkdtempSync(join(tmpdir(), "unique-fn-"));
    writeFileSync(join(dir, "README"), "");
    expect(resolveUniqueFilename(dir, "README")).toBe("README-2");
    rmSync(dir, { recursive: true });
  });

  test("strips path traversal sequences from filename", () => {
    const dir = mkdtempSync(join(tmpdir(), "unique-fn-"));
    expect(resolveUniqueFilename(dir, "../../evil.txt")).toBe("evil.txt");
    expect(resolveUniqueFilename(dir, "../secret.png")).toBe("secret.png");
    expect(resolveUniqueFilename(dir, "foo/bar/baz.txt")).toBe("baz.txt");
    rmSync(dir, { recursive: true });
  });
});

// ---------------------------------------------------------------------------
// syncMessageToDisk
// ---------------------------------------------------------------------------

describe("syncMessageToDisk", () => {
  beforeEach(resetTables);

  test("appends correct JSONL for text-only message", async () => {
    const conv = createConversation("Test");
    initConversationDir({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      conversationType: conv.conversationType,
      originChannel: null,
    });

    const msg = await addMessage(conv.id, "user", "Hello, assistant!", {
      skipIndexing: true,
    });

    syncMessageToDisk(conv.id, msg.id, conv.createdAt);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const jsonlPath = join(dirPath, "messages.jsonl");
    expect(existsSync(jsonlPath)).toBe(true);

    const lines = readFileSync(jsonlPath, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0]);
    expect(record.role).toBe("user");
    expect(record.content).toBe("Hello, assistant!");
    expect(record.ts).toBeDefined();
    expect(record.toolCalls).toBeUndefined();
    expect(record.attachments).toBeUndefined();

    rmSync(dirPath, { recursive: true, force: true });
  });

  test("appends correct JSONL for message with tool calls", async () => {
    const conv = createConversation("Tool Test");
    initConversationDir({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      conversationType: conv.conversationType,
      originChannel: null,
    });

    const content = JSON.stringify([
      { type: "text", text: "Resizing image..." },
      {
        type: "tool_use",
        id: "tu-1",
        name: "image_resize",
        input: { width: 800 },
      },
    ]);

    const msg = await addMessage(conv.id, "assistant", content, {
      skipIndexing: true,
    });

    syncMessageToDisk(conv.id, msg.id, conv.createdAt);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const lines = readFileSync(join(dirPath, "messages.jsonl"), "utf-8")
      .trim()
      .split("\n");
    const record = JSON.parse(lines[0]);
    expect(record.content).toBe("Resizing image...");
    expect(record.toolCalls).toEqual([
      { name: "image_resize", input: { width: 800 } },
    ]);

    rmSync(dirPath, { recursive: true, force: true });
  });

  test("copies attachments and includes filenames in JSONL", async () => {
    const conv = createConversation("Attach Test");
    initConversationDir({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      conversationType: conv.conversationType,
      originChannel: null,
    });

    const msg = await addMessage(conv.id, "user", "See attached", {
      skipIndexing: true,
    });

    // Upload an attachment and link to the message
    const att = await uploadAttachment("photo.png", "image/png", "iVBORw0K");
    linkAttachmentToMessage(msg.id, att.id, 0);

    syncMessageToDisk(conv.id, msg.id, conv.createdAt);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const attachDir = join(dirPath, "attachments");
    expect(existsSync(join(attachDir, "photo.png"))).toBe(true);

    const lines = readFileSync(join(dirPath, "messages.jsonl"), "utf-8")
      .trim()
      .split("\n");
    const record = JSON.parse(lines[0]);
    expect(record.attachments).toEqual(["photo.png"]);

    rmSync(dirPath, { recursive: true, force: true });
  });

  test("appends multiple messages sequentially", async () => {
    const conv = createConversation("Multi");
    initConversationDir({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      conversationType: conv.conversationType,
      originChannel: null,
    });

    const msg1 = await addMessage(conv.id, "user", "First", {
      skipIndexing: true,
    });
    const msg2 = await addMessage(conv.id, "assistant", "Second", {
      skipIndexing: true,
    });

    syncMessageToDisk(conv.id, msg1.id, conv.createdAt);
    syncMessageToDisk(conv.id, msg2.id, conv.createdAt);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const lines = readFileSync(join(dirPath, "messages.jsonl"), "utf-8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]).role).toBe("user");
    expect(JSON.parse(lines[1]).role).toBe("assistant");

    rmSync(dirPath, { recursive: true, force: true });
  });

  test("appends to a legacy directory when that is the only existing path", async () => {
    const conv = createConversation("Legacy Attach Test");
    const createdAt = conv.createdAt;
    const newDirPath = getConversationDirPath(conv.id, createdAt);
    rmSync(newDirPath, { recursive: true, force: true });
    const legacyDirPath = join(
      conversationsDir,
      getLegacyConversationDirName(conv.id, createdAt),
    );
    mkdirSync(legacyDirPath, { recursive: true });

    const msg = await addMessage(conv.id, "user", "Legacy path", {
      skipIndexing: true,
    });

    const att = await uploadAttachment("legacy.png", "image/png", "iVBORw0K");
    linkAttachmentToMessage(msg.id, att.id, 0);

    syncMessageToDisk(conv.id, msg.id, createdAt);

    expect(existsSync(join(legacyDirPath, "messages.jsonl"))).toBe(true);
    expect(existsSync(join(newDirPath, "messages.jsonl"))).toBe(false);
    expect(existsSync(join(legacyDirPath, "attachments", "legacy.png"))).toBe(
      true,
    );

    rmSync(legacyDirPath, { recursive: true, force: true });
  });

  test("recreates a missing directory before appending messages and attachments", async () => {
    const conv = createConversation("Recreate Sync");
    initConversationDir({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      conversationType: conv.conversationType,
      originChannel: null,
    });

    const msg = await addMessage(conv.id, "user", "Disk repair", {
      skipIndexing: true,
    });
    const att = await uploadAttachment("repair.png", "image/png", "iVBORw0K");
    rawRun(
      "test:linkAttachment",
      `INSERT INTO message_attachments (id, message_id, attachment_id, position, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      `manual-link-${msg.id}`,
      msg.id,
      att.id,
      0,
      Date.now(),
    );

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const legacyDirPath = join(
      conversationsDir,
      getLegacyConversationDirName(conv.id, conv.createdAt),
    );
    rmSync(dirPath, { recursive: true, force: true });
    rmSync(legacyDirPath, { recursive: true, force: true });

    syncMessageToDisk(conv.id, msg.id, conv.createdAt);

    expect(existsSync(dirPath)).toBe(true);
    expect(existsSync(join(dirPath, "messages.jsonl"))).toBe(true);
    expect(existsSync(join(dirPath, "attachments", "repair.png"))).toBe(true);

    const lines = readFileSync(join(dirPath, "messages.jsonl"), "utf-8")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0]);
    expect(record.content).toBe("Disk repair");
    expect(record.attachments).toHaveLength(1);
    expect(
      existsSync(join(dirPath, "attachments", record.attachments[0])),
    ).toBe(true);

    rmSync(dirPath, { recursive: true, force: true });
  });
});

describe("rebuildConversationDiskViewFromDbState", () => {
  beforeEach(resetTables);

  test("rewrites stale pre-consolidation disk view with final DB state", async () => {
    const conv = createConversation("Consolidation Repair");
    initConversationDir({
      id: conv.id,
      title: conv.title,
      createdAt: conv.createdAt,
      conversationType: conv.conversationType,
      originChannel: null,
    });

    const userMsg = await addMessage(conv.id, "user", "find docs", {
      skipIndexing: true,
    });
    const assistantPart1 = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Searching..." }]),
      { skipIndexing: true },
    );
    const internalToolResult = await addMessage(
      conv.id,
      "user",
      JSON.stringify([
        { type: "tool_result", tool_use_id: "tool-1", content: "done" },
      ]),
      { skipIndexing: true },
    );
    const assistantPart2 = await addMessage(
      conv.id,
      "assistant",
      JSON.stringify([{ type: "text", text: "Found it." }]),
      { skipIndexing: true },
    );

    const att = await uploadAttachment("result.txt", "text/plain", "ok");
    linkAttachmentToMessage(assistantPart2.id, att.id, 0);

    // Simulate stale disk view generated before consolidation.
    syncMessageToDisk(conv.id, userMsg.id, conv.createdAt);
    syncMessageToDisk(conv.id, assistantPart1.id, conv.createdAt);
    syncMessageToDisk(conv.id, internalToolResult.id, conv.createdAt);
    syncMessageToDisk(conv.id, assistantPart2.id, conv.createdAt);

    // Simulate DB mutations performed by consolidation.
    updateMessageContent(
      assistantPart1.id,
      JSON.stringify([
        { type: "text", text: "Searching..." },
        { type: "tool_result", tool_use_id: "tool-1", content: "done" },
        { type: "text", text: "Found it." },
      ]),
    );
    relinkAttachments([assistantPart2.id], assistantPart1.id);
    deleteMessageById(internalToolResult.id);
    deleteMessageById(assistantPart2.id);

    rebuildConversationDiskViewFromDbState(conv.id);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const lines = readFileSync(join(dirPath, "messages.jsonl"), "utf-8")
      .trim()
      .split("\n");

    expect(lines).toHaveLength(2);

    const rebuiltUser = JSON.parse(lines[0]);
    const rebuiltAssistant = JSON.parse(lines[1]);

    expect(rebuiltUser.role).toBe("user");
    expect(rebuiltAssistant.role).toBe("assistant");
    expect(rebuiltAssistant.content).toBe("Searching...\nFound it.");
    expect(rebuiltAssistant.toolResults).toEqual([{ content: "done" }]);
    expect(rebuiltAssistant.attachments).toHaveLength(1);
    expect(
      existsSync(join(dirPath, "attachments", rebuiltAssistant.attachments[0])),
    ).toBe(true);

    rmSync(dirPath, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// removeConversationDir
// ---------------------------------------------------------------------------

describe("removeConversationDir", () => {
  test("removes the directory and its contents", () => {
    const now = Date.now();
    initConversationDir({
      id: "conv-remove",
      title: "To be removed",
      createdAt: now,
      conversationType: "standard",
      originChannel: null,
    });

    const dirPath = getConversationDirPath("conv-remove", now);
    expect(existsSync(dirPath)).toBe(true);

    removeConversationDir("conv-remove", now);
    expect(existsSync(dirPath)).toBe(false);
  });

  test("handles non-existent directory gracefully", () => {
    // Should not throw
    removeConversationDir("nonexistent", Date.now());
  });

  test("removes both new-format and legacy directories when both exist", () => {
    const created = Date.now();
    const newDirPath = getConversationDirPath("conv-both", created);
    const legacyDirPath = join(
      conversationsDir,
      getLegacyConversationDirName("conv-both", created),
    );
    mkdirSync(newDirPath, { recursive: true });
    mkdirSync(legacyDirPath, { recursive: true });

    removeConversationDir("conv-both", created);

    expect(existsSync(newDirPath)).toBe(false);
    expect(existsSync(legacyDirPath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Error resilience
// ---------------------------------------------------------------------------

describe("error resilience", () => {
  test("initConversationDir does not throw on write failure", () => {
    // Create a file at the path where a directory would be created, so
    // mkdirSync fails with EEXIST. This triggers the try/catch in
    // initConversationDir. The function should swallow the error.
    const badConvId = "conv-fail-write";
    const now = Date.now();
    const dirPath = getConversationDirPath(badConvId, now);

    mkdirSync(conversationsDir, { recursive: true });
    writeFileSync(dirPath, "blocker");

    try {
      // Should not throw despite the internal failure
      expect(() => {
        initConversationDir({
          id: badConvId,
          title: "Test",
          createdAt: now,
          conversationType: "standard",
          originChannel: null,
        });
      }).not.toThrow();
    } finally {
      rmSync(dirPath, { force: true });
    }
  });

  test("updateMetaFile does not throw when directory does not exist", () => {
    expect(() => {
      updateMetaFile({
        id: "nonexistent",
        title: "X",
        createdAt: 1000,
        updatedAt: 2000,
        conversationType: "standard",
        originChannel: null,
      });
    }).not.toThrow();
  });

  test("syncMessageToDisk does not throw when message is not found", () => {
    // Should not throw — logs a warning instead
    expect(() => {
      syncMessageToDisk("missing-conv", "missing-msg", Date.now());
    }).not.toThrow();
  });

  test("removeConversationDir does not throw on missing directory", () => {
    expect(() => {
      removeConversationDir("nonexistent-id", 0);
    }).not.toThrow();
  });
});

/**
 * Integration tests for the ConversationDiskView lifecycle hooks.
 *
 * Verifies that creating, messaging, updating titles, deleting, and clearing
 * conversations correctly projects to the disk-view filesystem layout.
 */

mkdirSync(conversationsDir, { recursive: true });

await initializeDb();

function resetConversationsDir() {
  rmSync(conversationsDir, { recursive: true, force: true });
  mkdirSync(conversationsDir, { recursive: true });
}

// ---------------------------------------------------------------------------
// Lifecycle integration: createConversation
// ---------------------------------------------------------------------------

describe("createConversation → disk view", () => {
  beforeEach(() => {
    resetTables();
    resetConversationsDir();
  });

  test("creates directory and meta.json on createConversation", () => {
    const conv = createConversation("My Conversation");

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    expect(existsSync(dirPath)).toBe(true);
    expect(readdirSync(conversationsDir)).toEqual([
      `${new Date(conv.createdAt).toISOString().replace(/:/g, "-")}_${conv.id}`,
    ]);

    const metaPath = join(dirPath, "meta.json");
    expect(existsSync(metaPath)).toBe(true);

    const meta = JSON.parse(readFileSync(metaPath, "utf-8"));
    expect(meta.id).toBe(conv.id);
    expect(meta.title).toBe("My Conversation");
    expect(meta.type).toBe("standard");
    expect(meta.createdAt).toBe(new Date(conv.createdAt).toISOString());
  });

  test("handles null title in createConversation", () => {
    const conv = createConversation();

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const meta = JSON.parse(readFileSync(join(dirPath, "meta.json"), "utf-8"));
    expect(meta.title).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Lifecycle integration: addMessage + syncMessageToDisk
// ---------------------------------------------------------------------------

describe("addMessage + syncMessageToDisk → disk view", () => {
  beforeEach(() => {
    resetTables();
    resetConversationsDir();
  });

  test("appends JSONL line for a text message", async () => {
    const conv = createConversation("Msg Test");

    const msg = await addMessage(conv.id, "user", "Hello world", {
      skipIndexing: true,
    });

    syncMessageToDisk(conv.id, msg.id, conv.createdAt);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    const jsonlPath = join(dirPath, "messages.jsonl");
    expect(existsSync(jsonlPath)).toBe(true);

    const lines = readFileSync(jsonlPath, "utf-8").trim().split("\n");
    expect(lines).toHaveLength(1);

    const record = JSON.parse(lines[0]);
    expect(record.role).toBe("user");
    expect(record.content).toBe("Hello world");
    expect(record.ts).toBeDefined();
  });

  test("message with attachment copies file and includes in JSONL", async () => {
    const conv = createConversation("Attach Test");

    const msg = await addMessage(conv.id, "user", "See attached", {
      skipIndexing: true,
    });

    const att = await uploadAttachment(
      "screenshot.png",
      "image/png",
      "iVBORw0K",
    );
    linkAttachmentToMessage(msg.id, att.id, 0);

    syncMessageToDisk(conv.id, msg.id, conv.createdAt);

    const dirPath = getConversationDirPath(conv.id, conv.createdAt);

    // Attachment file exists in attachments/ subdirectory
    const attachDir = join(dirPath, "attachments");
    expect(existsSync(join(attachDir, "screenshot.png"))).toBe(true);

    // JSONL references the attachment
    const lines = readFileSync(join(dirPath, "messages.jsonl"), "utf-8")
      .trim()
      .split("\n");
    const record = JSON.parse(lines[0]);
    expect(record.attachments).toEqual(["screenshot.png"]);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle integration: updateConversationTitle
// ---------------------------------------------------------------------------

describe("updateConversationTitle → disk view", () => {
  beforeEach(() => {
    resetTables();
    resetConversationsDir();
  });

  test("rewrites meta.json with new title", () => {
    const conv = createConversation("Original Title");
    const dirPath = getConversationDirPath(conv.id, conv.createdAt);

    // Verify original
    let meta = JSON.parse(readFileSync(join(dirPath, "meta.json"), "utf-8"));
    expect(meta.title).toBe("Original Title");

    // Update
    updateConversationTitle(conv.id, "New Title");

    // Verify updated
    meta = JSON.parse(readFileSync(join(dirPath, "meta.json"), "utf-8"));
    expect(meta.title).toBe("New Title");
  });
});

// ---------------------------------------------------------------------------
// Lifecycle integration: deleteConversation
// ---------------------------------------------------------------------------

describe("deleteConversation → disk view", () => {
  beforeEach(() => {
    resetTables();
    resetConversationsDir();
  });

  test("removes conversation directory on delete", () => {
    const conv = createConversation("To Delete");
    const dirPath = getConversationDirPath(conv.id, conv.createdAt);
    expect(existsSync(dirPath)).toBe(true);

    deleteConversation(conv.id);

    expect(existsSync(dirPath)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Lifecycle integration: clearAll
// ---------------------------------------------------------------------------

describe("clearAll → disk view", () => {
  beforeEach(() => {
    resetTables();
    resetConversationsDir();
  });

  test("empties the conversations directory", async () => {
    // Create two conversations
    createConversation("Conv A");
    createConversation("Conv B");

    // Verify directories exist
    const entries = readdirSync(conversationsDir);
    expect(entries.length).toBe(2);

    // Clear all
    await clearAll();

    // Conversations directory should exist but be empty
    expect(existsSync(conversationsDir)).toBe(true);
    const afterEntries = readdirSync(conversationsDir);
    expect(afterEntries.length).toBe(0);
  });
});

describe("message route integration", () => {
  type FakeConversation = Conversation & { processing: boolean; owner: number };

  const conversationInstances = new Map<string, FakeConversation>();
  const persistedMessageSchema = z.object({
    role: z.string(),
    content: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  });
  const acceptedConversationSchema = sendMessageResponseSchema.required({
    conversationId: true,
  });
  const routeErrorSchema = z.object({
    error: z.object({ code: z.string(), message: z.string() }),
  });

  const authContext: AuthContext = {
    subject: "svc_gateway:self",
    principalType: "svc_gateway",
    assistantId: "self",
    scopeProfile: "gateway_service_v1",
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

  function resetTables(): void {
    const db = getDb();
    db.delete(messages).run();
    db.delete(conversations).run();
    db.delete(conversationKeys).run();
  }

  function resetConversationsDir(): void {
    rmSync(conversationsDir, { recursive: true, force: true });
    mkdirSync(conversationsDir, { recursive: true });
  }

  function createFakeConversation(conversationId: string): FakeConversation {
    // Turn-scoped context the double models with plain locals; the real class
    // holds these on the instance, and the accessors below read them through
    // the same closure the methods write. Processing/owner stay FIELDS on the
    // double: the routes read and write them directly.
    let turnChannelContext: TurnChannelContext | null = null;
    let turnInterfaceContext: TurnInterfaceContext | null = null;

    const conversation: FakeConversation = asConversation({
      conversationId,
      currentRequestId: undefined,
      abortController: null,
      trustContext: undefined,
      messages: [],
      currentTurnSourceActorPrincipalId: undefined,
      pendingSteerRepair: false,
      pendingInterruptRepair: false,
      usageStats: { inputTokens: 0, outputTokens: 0, estimatedCost: 0 },
      processing: false,
      owner: 0,
      isProcessing: () => conversation.processing,
      /** Polls the flag rather than modelling waiters; the fakes here release
       *  synchronously from their own abort listener. */
      waitForIdle: async ({ timeoutMs }: { timeoutMs: number }) => {
        const deadline = Date.now() + Math.min(timeoutMs, 250);
        while (conversation.processing && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        return !conversation.processing;
      },
      setProcessing: (value: boolean) => {
        conversation.processing = value;
        conversation.owner = value ? conversation.owner + 1 : 0;
      },
      acquireProcessingFenced: async () => {
        if (conversation.processing) {
          return null;
        }
        conversation.processing = true;
        conversation.owner += 1;
        return conversation.owner;
      },
      releaseProcessing: (claim: number) => {
        if (claim !== conversation.owner) {
          return false;
        }
        conversation.processing = false;
        conversation.owner = 0;
        return true;
      },
      setChannelCapabilities: () => {},
      setAssistantId: () => {},
      setTrustContext: (ctx: TrustContext) => {
        conversation.trustContext = ctx;
      },
      setAuthContext: () => {},
      setCommandIntent: () => {},
      setTurnChannelContext: (ctx: TurnChannelContext | null) => {
        turnChannelContext = ctx;
      },
      getTurnChannelContext: () => turnChannelContext,
      setTurnInterfaceContext: (ctx: TurnInterfaceContext | null) => {
        turnInterfaceContext = ctx;
      },
      getTurnInterfaceContext: () => turnInterfaceContext,
      ensureActorScopedHistory: async () => {},
      replayActivityState: () => {},
      hostCuProxy: undefined,
      setHostCuProxy: (proxy: HostCuProxy | undefined) => {
        conversation.hostCuProxy = proxy;
      },
      restoreBrowserProxyAvailability: () => {},
      preactivatedSkillIds: undefined,
      addPreactivatedSkillId: (skillId: string) => {
        conversation.preactivatedSkillIds = [
          ...(conversation.preactivatedSkillIds ?? []),
          skillId,
        ];
      },
      hasAnyPendingConfirmation: () => false,
      hasPendingConfirmation: () => false,
      denyAllPendingConfirmations: () => {},
      emitConfirmationStateChanged: () => {},
      emitActivityState: () => {},
      enqueueMessage: () => ({ queued: true, requestId: crypto.randomUUID() }),
      kickDrainQueue: async () => {},
      inFlightSendRequestIds: new Map<string, string>(),
      getQueueDepth: () => 0,
      handleConfirmationResponse: () => {},
      handleSecretResponse: () => {},
      getMessages: () => conversation.messages,
      persistUserMessage: (
        options: Parameters<typeof persistUserMessage>[1],
      ): Promise<{ id: string; deduplicated: boolean }> =>
        persistUserMessage(conversation, options),
      runAgentLoop: async (
        _content: string,
        _userMessageId: string,
        options?: { onEvent?: (msg: Record<string, unknown>) => void },
      ): Promise<void> => {
        const onEvent = options?.onEvent ?? (() => {});
        const assistantText = "Synthetic assistant reply";
        const assistantMessage = createAssistantMessage(assistantText);
        const assistantMetadata = {
          ...provenanceFromTrustContext(conversation.trustContext),
          ...(turnChannelContext
            ? {
                userMessageChannel: turnChannelContext.userMessageChannel,
                assistantMessageChannel:
                  turnChannelContext.assistantMessageChannel,
              }
            : {}),
          ...(turnInterfaceContext
            ? {
                userMessageInterface: turnInterfaceContext.userMessageInterface,
                assistantMessageInterface:
                  turnInterfaceContext.assistantMessageInterface,
              }
            : {}),
        };

        const persistedAssistant = await addMessage(
          conversationId,
          "assistant",
          JSON.stringify(assistantMessage.content),
          { metadata: assistantMetadata },
        );
        conversation.messages.push(assistantMessage);

        const conversationRow = getConversation(conversationId);
        if (conversationRow) {
          syncMessageToDisk(
            conversationId,
            persistedAssistant.id,
            conversationRow.createdAt,
          );
        }

        onEvent({
          type: "assistant_text_delta",
          text: assistantText,
          conversationId,
        });
        onEvent({
          type: "message_complete",
          conversationId,
        });

        conversation.processing = false;
        conversation.abortController = null;
        conversation.currentRequestId = undefined;
      },
    });

    return conversation;
  }

  function getOrCreateFakeConversation(
    conversationId: string,
  ): FakeConversation {
    const existing = conversationInstances.get(conversationId);
    if (existing) {
      return existing;
    }
    const created = createFakeConversation(conversationId);
    conversationInstances.set(conversationId, created);
    return created;
  }

  async function waitFor<T>(
    getter: () => T | undefined,
    timeoutMs = 3000,
  ): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = getter();
      if (value !== undefined) {
        return value;
      }
      await Bun.sleep(20);
    }
    throw new Error("Timed out waiting for expected disk-view output");
  }

  beforeEach(() => {
    resetTables();
    resetConversationsDir();
    conversationInstances.clear();
    pendingInteractions.clear();
  });

  // ── macOS browser backend fallback regression ─────────────────────────
  //
  // These tests verify the route-level wiring that enables the CDP factory's
  // fallback chain on macOS-originated turns:
  //
  //   1. Extension connected  → extension backend
  //   2. Extension absent, cdp-inspect unavailable → local Playwright fallback
  //
  // Specifically, we verify that when a macOS message enters through
  // handleSendMessage with `interface: "macos"` and NO extension is connected,
  // the conversation's turnInterfaceContext is set correctly so the CDP factory
  // builds the right candidate list (cdp-inspect → local). If cdp-inspect
  // is also unreachable (the common case when Chrome is not launched with
  // --remote-debugging-port), the factory falls through to local.
  //
  // This is the regression guard for backend preference order step 2:
  //   macOS + no extension + cdp-inspect unavailable → local backend
  //
  // If the interface propagation or factory candidate list construction
  // regresses, these tests will fail.

  describe("macOS browser backend fallback (no extension, no cdp-inspect)", () => {
    test("macOS turn without extension sets turnInterfaceContext to macos, enabling local fallback", async () => {
      const conversationKey = `macos-fallback-${crypto.randomUUID()}`;
      const content = "Test macOS fallback path.";
      let capturedConversation: Conversation | undefined;

      const deps = {
        sendMessageDeps: {
          getOrCreateConversation: async (conversationId: string) => {
            const conv = getOrCreateFakeConversation(conversationId);
            capturedConversation = conv;
            return conv;
          },
          assistantEventHub: new AssistantEventHub(),
          resolveAttachments: () => [],
        },
      };
      const response = await callHandler(
        (args) => handleSendMessage(args, deps),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-principal-type": authContext.principalType,
          },
          body: JSON.stringify({
            conversationKey,
            content,
            sourceChannel: "cadet",
            interface: "macos",
          }),
        }),
        undefined,
        202,
      );

      expect(response.status).toBe(202);

      // The conversation instance should have its turnInterfaceContext set
      // to "macos" by handleSendMessage. This is the value the CDP factory
      // reads (via ToolContext.transportInterface) to decide whether to
      // include cdp-inspect as a desktop-auto candidate and ultimately fall
      // back to local Playwright when cdp-inspect is unavailable.
      expect(capturedConversation).toBeDefined();
      const interfaceCtx = capturedConversation!.getTurnInterfaceContext();
      expect(interfaceCtx).not.toBeNull();
      expect(interfaceCtx!.userMessageInterface).toBe("macos");
      expect(interfaceCtx!.assistantMessageInterface).toBe("macos");
    });

    test("macOS turn correctly persists interface metadata through the agent loop", async () => {
      const conversationKey = `macos-metadata-${crypto.randomUUID()}`;
      const content = "Verify interface metadata persistence.";

      const response = await callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async (conversationId: string) =>
                getOrCreateFakeConversation(conversationId),
              assistantEventHub: new AssistantEventHub(),
              resolveAttachments: () => [],
            },
          }),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-principal-type": authContext.principalType,
          },
          body: JSON.stringify({
            conversationKey,
            content,
            sourceChannel: "cadet",
            interface: "macos",
          }),
        }),
        undefined,
        202,
      );

      expect(response.status).toBe(202);
      const body = acceptedConversationSchema.parse(await response.json());

      // Wait for the agent loop to persist the assistant reply (the fake
      // runAgentLoop persists interface metadata into message records).
      const conversationRow = getConversation(body.conversationId);
      expect(conversationRow).not.toBeNull();
      const conversationDir = getConversationDirPath(
        body.conversationId,
        conversationRow!.createdAt,
      );
      const messagesPath = join(conversationDir, "messages.jsonl");

      const lines = await waitFor(() => {
        if (!existsSync(messagesPath)) {
          return undefined;
        }
        const raw = readFileSync(messagesPath, "utf-8").trim();
        if (!raw) {
          return undefined;
        }
        const parsed = raw
          .split("\n")
          .map((line) => persistedMessageSchema.parse(JSON.parse(line)));
        return parsed.length >= 2 ? parsed : undefined;
      });

      // The assistant reply (second line) should carry the interface metadata
      // set by setTurnInterfaceContext during the macOS turn setup.
      const assistantLine = lines[1];
      expect(assistantLine?.role).toBe("assistant");
      expect(assistantLine?.metadata?.userMessageInterface).toBe("macos");
      expect(assistantLine?.metadata?.assistantMessageInterface).toBe("macos");
    });
  });

  describe("POST /v1/messages — body.conversationId direct id lookup", () => {
    // The handler accepts two scope inputs with distinct semantics:
    //
    //   - `body.conversationId` is the assistant-minted internal id and is
    //     looked up directly. A missing row is a 404 — clients must obtain
    //     the id from a prior daemon response.
    //   - `body.conversationKey` is an external key (non-cadet channels /
    //     web idempotency); resolved via the conversation_keys table and
    //     materialised on first use.
    //
    // When both are sent, `conversationId` wins and `conversationKey` is
    // ignored. (Don't combine — fetch by one and then the other.)

    async function sendMessage(
      body: Record<string, unknown>,
      successStatus = 202,
    ): Promise<Response> {
      return callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async (conversationId: string) =>
                getOrCreateFakeConversation(conversationId),
              assistantEventHub: new AssistantEventHub(),
              resolveAttachments: () => [],
            },
          }),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-principal-type": authContext.principalType,
          },
          body: JSON.stringify(body),
        }),
        undefined,
        successStatus,
      );
    }

    test.each(["unavailable", "rejected"])(
      "an autonomy write that is %s rolls back a minted chat before retry",
      async (failure) => {
        _resetFirstConversationSeenForTesting();
        const bootstrapFiles = ["BOOTSTRAP.md", "BOOTSTRAP-REFERENCE.md"].map(
          (name) => join(workspaceDir, name),
        );
        for (const path of bootstrapFiles) {
          writeFileSync(path, "Onboarding instructions");
        }
        const ipc = spyOn(gatewayClient, "ipcCall");
        if (failure === "unavailable") {
          ipc.mockResolvedValueOnce(undefined);
        } else {
          ipc.mockRejectedValueOnce(new Error("Gateway unavailable"));
        }
        const body = {
          content: "Start a new chat",
          sourceChannel: "cadet",
          interface: "macos",
          riskThreshold: "none",
        };
        try {
          if (failure === "rejected") {
            await expect(sendMessage(body)).rejects.toThrow(
              "Gateway unavailable",
            );
          } else {
            const failed = await sendMessage(body);
            expect(failed.status).toBe(500);
          }
          expect(getDb().select().from(conversations).all()).toHaveLength(0);
          expect(getDb().select().from(conversationKeys).all()).toHaveLength(0);
          expect(conversationInstances.size).toBe(0);
          expect(bootstrapFiles.every((path) => existsSync(path))).toBe(true);

          ipc.mockResolvedValueOnce({ ok: true });
          const retried = await sendMessage(body);
          expect(retried.status).toBe(202);
          const rows = getDb().select().from(conversations).all();
          expect(rows).toHaveLength(1);
          expect(getDb().select().from(conversationKeys).all()).toHaveLength(1);
          await waitFor(() => {
            const messages = readPersistedMessages(rows[0]!.id);
            return messages.length === 2 ? messages : undefined;
          });
          expect(bootstrapFiles.every((path) => existsSync(path))).toBe(true);
          getOrCreateConversationMapping("second-successful-chat");
          expect(bootstrapFiles.some((path) => existsSync(path))).toBe(false);
        } finally {
          ipc.mockRestore();
          for (const path of bootstrapFiles) {
            assertNotLiveDb(path);
            rmSync(path, { force: true });
          }
        }
      },
    );

    test("an autonomy write failure preserves an existing chat and its messages", async () => {
      const seeded = getOrCreateConversationMapping("existing-chat");
      await addMessage(seeded.conversationId, "user", "Existing message");
      const ipc = spyOn(gatewayClient, "ipcCall").mockResolvedValueOnce(
        undefined,
      );
      try {
        const response = await sendMessage({
          conversationId: seeded.conversationId,
          content: "Continue this chat",
          sourceChannel: "cadet",
          interface: "macos",
          riskThreshold: "none",
        });
        expect(response.status).toBe(500);
        expect(getConversation(seeded.conversationId)).not.toBeNull();
        expect(readPersistedMessages(seeded.conversationId)).toHaveLength(1);
      } finally {
        ipc.mockRestore();
      }
    });

    test("a minted chat with a concurrent message survives an autonomy write failure", async () => {
      const ipc = spyOn(gatewayClient, "ipcCall").mockImplementationOnce(
        async () => {
          const row = getDb().select().from(conversations).all()[0]!;
          await addMessage(row.id, "user", "Concurrent message");
          return undefined;
        },
      );
      try {
        const response = await sendMessage({
          content: "Start a new chat",
          sourceChannel: "cadet",
          interface: "macos",
          riskThreshold: "none",
        });
        expect(response.status).toBe(500);
        const rows = getDb().select().from(conversations).all();
        expect(rows).toHaveLength(1);
        expect(readPersistedMessages(rows[0]!.id)).toHaveLength(1);
      } finally {
        ipc.mockRestore();
      }
    });

    test("an autonomy write failure preserves a keyed chat for retry or concurrent senders", async () => {
      const ipc = spyOn(gatewayClient, "ipcCall").mockResolvedValueOnce(
        undefined,
      );
      try {
        const response = await sendMessage({
          conversationKey: "shared-chat-key",
          content: "Send to a keyed chat",
          sourceChannel: "cadet",
          interface: "macos",
          riskThreshold: "none",
        });
        expect(response.status).toBe(500);
        const mapping = getConversationByKey("shared-chat-key");
        expect(mapping).not.toBeNull();
        expect(getConversation(mapping!.conversationId)).not.toBeNull();
      } finally {
        ipc.mockRestore();
      }
    });

    test("body.conversationId=<existing-id> scopes the send to that conversation", async () => {
      // Pre-materialise a conversation via the key path, then send a message
      // by its assistant-minted internal id.
      const externalKey = `pre-materialised-${crypto.randomUUID()}`;
      const seeded = getOrCreateConversationMapping(externalKey);

      const response = await sendMessage({
        conversationId: seeded.conversationId,
        content: "Direct id lookup — should reuse the existing conversation.",
        sourceChannel: "cadet",
        interface: "macos",
      });

      expect(response.status).toBe(202);
      const body = acceptedConversationSchema.parse(await response.json());
      expect(body.accepted).toBe(true);
      expect(body.conversationId).toBe(seeded.conversationId);

      // No new external-key row should be materialised under the internal id.
      expect(getConversationByKey(seeded.conversationId)).toBeNull();
    });

    test("body.conversationId=<non-existent-id> returns 404", async () => {
      const response = await sendMessage(
        {
          conversationId: `does-not-exist-${crypto.randomUUID()}`,
          content: "Should 404 — unknown internal id.",
          sourceChannel: "cadet",
          interface: "macos",
        },
        404,
      );
      expect(response.status).toBe(404);
      const body = routeErrorSchema.parse(await response.json());
      expect(body.error?.code).toBe("NOT_FOUND");
      expect(body.error?.message).toMatch(/not found/i);
    });

    test("body.conversationId is honored and body.conversationKey is ignored when both are sent", async () => {
      // Seed a conversation for the id we'll send. Also seed a separate
      // conversation under a key the client will pass alongside — but the
      // handler must scope to the id, NOT the key.
      const idSeed = getOrCreateConversationMapping(
        `id-honored-${crypto.randomUUID()}`,
      );
      const keyValue = `key-ignored-${crypto.randomUUID()}`;
      const keySeed = getOrCreateConversationMapping(keyValue);
      expect(idSeed.conversationId).not.toBe(keySeed.conversationId);

      const response = await sendMessage({
        conversationId: idSeed.conversationId,
        conversationKey: keyValue,
        content: "Both fields sent — id should win.",
        sourceChannel: "cadet",
        interface: "macos",
      });

      expect(response.status).toBe(202);
      const body = acceptedConversationSchema.parse(await response.json());
      expect(body.conversationId).toBe(idSeed.conversationId);
      expect(body.conversationId).not.toBe(keySeed.conversationId);
    });
  });

  describe("conversationKey send path disk-view regression", () => {
    test("first send on a fresh conversationKey creates disk-view dir and writes user+assistant records", async () => {
      const conversationKey = `fresh-conv-key-${crypto.randomUUID()}`;
      const content = "Please persist this first turn.";

      const response = await callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async (conversationId: string) =>
                getOrCreateFakeConversation(conversationId),
              assistantEventHub: new AssistantEventHub(),
              resolveAttachments: () => [],
            },
          }),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-principal-type": authContext.principalType,
          },
          body: JSON.stringify({
            conversationKey,
            content,
            sourceChannel: "cadet",
            interface: "macos",
          }),
        }),
        undefined,
        202,
      );

      expect(response.status).toBe(202);
      const body = acceptedConversationSchema.parse(await response.json());
      expect(body.accepted).toBe(true);
      expect(body.conversationId).toBeDefined();
      expect(body.messageId).toBeDefined();

      // Verify the real key store mapping is reused after the first send.
      const mapping = getOrCreateConversationMapping(conversationKey);
      expect(mapping.created).toBe(false);
      expect(mapping.conversationId).toBe(body.conversationId);
      expect(getConversationByKey(conversationKey)?.conversationId).toBe(
        body.conversationId,
      );

      const conversationRow = getConversation(body.conversationId);
      expect(conversationRow).not.toBeNull();
      const conversationDir = getConversationDirPath(
        body.conversationId,
        conversationRow!.createdAt,
      );
      const metaPath = join(conversationDir, "meta.json");
      const messagesPath = join(conversationDir, "messages.jsonl");

      expect(existsSync(conversationDir)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);

      const lines = await waitFor(() => {
        if (!existsSync(messagesPath)) {
          return undefined;
        }
        const raw = readFileSync(messagesPath, "utf-8").trim();
        if (!raw) {
          return undefined;
        }
        const parsed = raw
          .split("\n")
          .map((line) => persistedMessageSchema.parse(JSON.parse(line)));
        return parsed.length >= 2 ? parsed : undefined;
      });

      expect(lines[0]?.role).toBe("user");
      expect(lines[0]?.content).toBe(content);
      expect(lines[1]?.role).toBe("assistant");
      expect(lines[1]?.content).toBe("Synthetic assistant reply");
    });
  });

  // A turn clears `preactivatedSkillIds` when it ends, so the per-turn host-proxy
  // setup has to run for whichever turn this send actually drives. Under
  // `interrupt-on-send` that is a replacement turn on a conversation that was busy
  // when the request arrived, and a setup keyed on "was idle on arrival" would
  // hand a host-capable macOS client a turn with no `computer-use` tool.
  describe("host-proxy preactivation across an interrupt", () => {
    /** A conversation mid-turn whose abort releases the lock, as a loop does. */
    function busyConversation(conversationId: string): FakeConversation {
      const conv = getOrCreateFakeConversation(conversationId);
      conv.processing = true;
      conv.owner = 1;
      const controller = new AbortController();
      controller.signal.addEventListener("abort", () => {
        conv.processing = false;
        conv.owner = 0;
      });
      conv.abortController = controller;
      return conv;
    }

    async function sendMacosMessage(
      conversationKey: string,
      content: string,
      clientMessageId?: string,
    ) {
      return callHandler(
        (args) =>
          handleSendMessage(args, {
            sendMessageDeps: {
              getOrCreateConversation: async (conversationId: string) =>
                getOrCreateFakeConversation(conversationId),
              assistantEventHub: new AssistantEventHub(),
              resolveAttachments: () => [],
            },
          }),
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-cadet-principal-type": authContext.principalType,
          },
          body: JSON.stringify({
            conversationKey,
            content,
            sourceChannel: "cadet",
            interface: "macos",
            ...(clientMessageId ? { clientMessageId } : {}),
          }),
        }),
        undefined,
        202,
      );
    }

    test("the replacement turn gets the proxies and the skill preactivation", async () => {
      // `macos` natively supports `host_cu`, so the real attachment gate says
      // yes to it without a connected client to stand in for.
      const conversationKey = `macos-interrupt-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const conv: Conversation & {
        hostCuProxy?: unknown;
        preactivatedSkillIds?: string[];
      } = busyConversation(conversationId);

      const response = await sendMacosMessage(
        conversationKey,
        "stop and tell me the time",
      );

      expect(response.status).toBe(202);
      const body = sendMessageResponseSchema.parse(await response.json());
      expect(body.queued).toBeUndefined();

      // The response lands before the handover: the abort, the wait for the turn
      // to release and finalize, the repair and the dispatch all run off the
      // request, so the per-turn setup arrives shortly after the 202.
      await waitFor(() =>
        conv.preactivatedSkillIds?.length
          ? conv.preactivatedSkillIds
          : undefined,
      );

      // The natively supported capabilities only. Pointing (`host_cu_annotate`)
      // is absent by design: it is negotiated on a client's connection rather
      // than implied by the interface, and this turn has no connected client
      // advertising it.
      expect(conv.preactivatedSkillIds ?? []).toEqual(["computer-use"]);
      expect(conv.hostCuProxy).toBeDefined();
    });

    test("answers the request before the handover settles", async () => {
      // `POST /v1/messages` is fire-and-forget. The handover is bounded by the
      // abort budget plus the turn-boundary commit wait, which is far longer than
      // a send may hold a request open, and a client that timed out would retry a
      // message the daemon is still placing. So the abort, the wait, the repair,
      // the persist and the dispatch all run off the response.
      const conversationKey = `macos-async-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const conv = getOrCreateFakeConversation(conversationId);
      conv.processing = true;
      conv.owner = 1;
      // A turn that does not release on the abort, so the handover is still
      // waiting out its budget when the response has to be back.
      let aborted = false;
      const controller = new AbortController();
      controller.signal.addEventListener("abort", () => {
        aborted = true;
      });
      conv.abortController = controller;

      const startedAt = Date.now();
      const response = await sendMacosMessage(
        conversationKey,
        "stop and answer",
      );
      const elapsedMs = Date.now() - startedAt;

      // The load-bearing assertion. Awaiting the handover would spend the abort
      // release budget here before answering (the fake conversation caps its
      // `waitForIdle` at 250 ms; in production it is `ABORT_RELEASE_WAIT_MS`,
      // 7 s, plus the commit wait). Answering off the handover costs neither.
      expect(elapsedMs).toBeLessThan(100);
      expect(response.status).toBe(202);
      const body = sendMessageResponseSchema.parse(await response.json());
      expect(body.accepted).toBe(true);
      // The id the row will be written with, so the client can correlate.
      expect(typeof body.requestId).toBe("string");
      // And `messageId`, because the response contract is not suspended for an
      // interrupt: `postChatMessage` rejects an accepted, non-queued response
      // without one and the client drops the optimistic row. Same value, since a
      // user turn persists its row under its `requestId`.
      expect(body.messageId).toBe(body.requestId);
      expect(body.queued).toBeUndefined();
      // The conversation is still mid-handover: the turn never released, so the
      // request cannot have waited for it.
      expect(aborted).toBe(true);
      expect(conv.isProcessing()).toBe(true);

      // Let the handover give up and fall back to the queue rather than leaking
      // its timer into the next test.
      conv.processing = false;
      conv.owner = 0;
    });

    test("tells the sender when the queue fallback is rejected after acceptance", async () => {
      // The 202 has already gone out, so `queueSend`'s own 429 answers nobody.
      // Without an event the message is accepted and then silently gone.
      const conversationKey = `macos-qfull-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const conv = getOrCreateFakeConversation(conversationId);
      conv.processing = true;
      conv.owner = 1;
      // A turn that never releases, so the handover gives up and falls back to
      // the queue, which is full.
      conv.abortController = new AbortController();
      let enqueuedRequestId: string | undefined;
      conv.enqueueMessage = (options: EnqueueMessageOptions) => {
        enqueuedRequestId = options.requestId;
        // What the real `enqueueMessage` does on a refusal: announce it on the
        // sender's sink as a generic, uncorrelated `queue_full` error. Whether
        // that reaches the wire is the sink's decision, which is what this test
        // is about.
        options.onEvent?.({
          type: "error",
          conversationId,
          message: "The assistant is busy and cannot accept more messages.",
          category: "queue_full",
        });
        return {
          queued: false,
          requestId: options.requestId ?? crypto.randomUUID(),
          rejected: true,
        };
      };

      const events: AssistantEventEnvelope[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "client",
        clientId: `queue-full-watcher-${crypto.randomUUID()}`,
        interfaceId: "macos",
        capabilities: [],
        callback: (event) => {
          events.push(event);
        },
      });

      const response = await sendMacosMessage(conversationKey, "please answer");
      expect(response.status).toBe(202);

      // The hub wraps each event in an envelope; the payload is `message`.
      const accepted = sendMessageResponseSchema.parse(await response.json());
      const reported = await waitFor(() => {
        for (const envelope of events) {
          const message = envelope.message;
          if (message?.type === "error" && message.code === "QUEUE_FULL") {
            return message;
          }
        }
        return undefined;
      });
      // Correlated by the id the 202 carried, so the client can fail the
      // optimistic row it is already showing and offer the retry. The fallback
      // must not mint an id of its own: the client was told this one.
      expect(reported.requestId).toBe(accepted.requestId);
      expect(reported.category).toBe("queue_drain_failed");
      // And ONLY that one. `enqueueMessage` also announces a refused enqueue as a
      // generic uncorrelated `queue_full` error, which a client reads as the
      // running turn failing and tears that turn down over: a turn this send does
      // not own. It must not reach the wire on a fallback.
      const uncorrelated = events.filter((envelope) => {
        const message = envelope.message;
        return message?.type === "error" && message.category === "queue_full";
      });
      expect(uncorrelated).toEqual([]);
      // The fallback enqueue must carry the id the 202 handed out, not one of its
      // own: the row it persists and the queue events it emits are what the
      // client correlates against what it was told.
      expect(enqueuedRequestId).toBe(accepted.requestId);

      subscription.dispose();
      conv.processing = false;
      conv.owner = 0;
    });

    test("disarms the activity bridge when the send starts no turn", async () => {
      // A deduplicated persist answers without starting a loop, and several slash
      // commands do the same. Nothing would consume the armed
      // `message_interrupted` transition on those, so the next ordinary turn on
      // this conversation would emit one belonging to an interrupt long over.
      const conversationKey = `macos-nobridge-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const clientMessageId = `cmid-${crypto.randomUUID()}`;
      await addMessage(conversationId, "user", "already sent", {
        clientMessageId,
      });
      const conv: Conversation & {
        pendingInterruptActivityBridge: boolean;
      } = getOrCreateFakeConversation(conversationId);
      // Armed as a completed interrupt would leave it, on an idle conversation so
      // the send takes `completeSend` directly and dedups without a turn.
      conv.pendingInterruptActivityBridge = true;

      await sendMacosMessage(conversationKey, "already sent", clientMessageId);

      expect(conv.pendingInterruptActivityBridge).toBe(false);
    });

    test("a retry in the pre-persist window leaves its own turn alone", async () => {
      // A turn arms its abort controller and takes the lock before it inserts its
      // row, so for that window a retry finds a busy conversation and no row. It
      // must not abort there: it would kill the turn its own original request
      // started, then dedup against the row landing a moment later and start
      // nothing, leaving the send answered by neither.
      const conversationKey = `macos-prepersist-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const clientMessageId = `cmid-${crypto.randomUUID()}`;
      const conv: Conversation & {
        currentTurnClientMessageId?: string;
        currentRequestId?: string;
      } = busyConversation(conversationId);
      // The turn is armed and holding the lock, but its row is not inserted yet.
      conv.currentTurnClientMessageId = clientMessageId;
      conv.currentRequestId = "in-flight-req";
      expect(
        findMessageIdByClientMessageId(conversationId, clientMessageId),
      ).toBeUndefined();

      const response = await sendMacosMessage(
        conversationKey,
        "the original send",
        clientMessageId,
      );

      expect(response.status).toBe(202);
      const body = sendMessageResponseSchema.parse(await response.json());
      expect(body.queued).toBeUndefined();
      // `messageId` too, or the client rejects the acceptance and drops the
      // optimistic row, which loses the send to its own retry. It is the running
      // turn's request id, which is what that turn persists its row under.
      expect(body.messageId).toBe("in-flight-req");
      expect(body.requestId).toBe("in-flight-req");
      // Untouched: no abort, and the turn still holds the conversation.
      expect(conv.isProcessing()).toBe(true);
    });

    test("reports a queue rejection from inside the detached send too", async () => {
      // `completeSend` has its own queue fallbacks, for losing the lock race
      // after the handover. Running detached, their return value reaches nobody
      // either, so a refused enqueue there has to be reported the same way.
      const conversationKey = `macos-lockrace-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const conv = busyConversation(conversationId);
      // The handover succeeds (the interrupt takes the lock for its repair and
      // gives it back), then another claim owns the conversation by the time the
      // send tries to take it, and the queue it falls back to is full.
      let claims = 0;
      conv.acquireProcessingFenced = async () => {
        claims += 1;
        return claims === 1 ? 99 : null;
      };
      conv.enqueueMessage = () => ({
        queued: false,
        requestId: crypto.randomUUID(),
        rejected: true,
      });

      const events: AssistantEventEnvelope[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "client",
        clientId: `lock-race-watcher-${crypto.randomUUID()}`,
        interfaceId: "macos",
        capabilities: [],
        callback: (event) => {
          events.push(event);
        },
      });

      const response = await sendMacosMessage(
        conversationKey,
        "/definitelynotarealcommand",
      );
      expect(response.status).toBe(202);

      const reported = await waitFor(() => {
        for (const envelope of events) {
          const message = envelope.message;
          if (message?.type === "error" && message.code === "QUEUE_FULL") {
            return message;
          }
        }
        return undefined;
      });
      expect(reported.category).toBe("queue_drain_failed");

      subscription.dispose();
    });

    test("a canned slash reply persists under the id the acceptance advertised", async () => {
      // An interrupting send is answered `202` carrying `messageId` before the
      // slash branches run, and those branches persist the user row themselves.
      // Minting an id there would advertise a row that never exists, so the
      // client's optimistic row could never be reconciled against it.
      const conversationKey = `macos-slash-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      busyConversation(conversationId);

      // `/compact` with an argument is the cheapest route to the canned
      // unknown-command branch, which answers with a card and starts no turn.
      const response = await sendMacosMessage(
        conversationKey,
        "/compact nonsense",
      );
      expect(response.status).toBe(202);
      const body = sendMessageResponseSchema.parse(await response.json());
      expect(typeof body.messageId).toBe("string");

      // The handover and the canned branch both run off the response.
      const row = await waitFor(() =>
        body.messageId
          ? (readPersistedMessages(conversationId).find(
              (m) => m.id === body.messageId,
            ) ?? undefined)
          : undefined,
      );
      expect(row.role).toBe("user");
    });

    test("a retransmit during an accepted handover answers with the first send's id", async () => {
      // The interrupt answers `202` and then does the abort, the waits, the
      // repair and the persist off the response. For that whole stretch a second
      // copy of the same send finds no running turn of its own and no row yet, so
      // without a reservation both would race the unique `clientMessageId` insert
      // and one would lose.
      const conversationKey = `macos-inflight-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const clientMessageId = `cmid-${crypto.randomUUID()}`;
      const conv = getOrCreateFakeConversation(conversationId);
      conv.processing = true;
      conv.owner = 1;
      // A turn that does not release, so the first send is still mid-handover
      // when the retransmission arrives.
      conv.abortController = new AbortController();

      const first = await sendMacosMessage(
        conversationKey,
        "answer me",
        clientMessageId,
      );
      const firstBody = sendMessageResponseSchema.parse(await first.json());
      expect(typeof firstBody.requestId).toBe("string");
      expect(conv.inFlightSendRequestIds.get(clientMessageId)).toBe(
        firstBody.requestId,
      );

      const retry = await sendMacosMessage(
        conversationKey,
        "answer me",
        clientMessageId,
      );
      const retryBody = sendMessageResponseSchema.parse(await retry.json());

      // The same id both times, so the client's single optimistic row is
      // reconciled against one row rather than two racing inserts.
      expect(retryBody.requestId).toBe(firstBody.requestId);
      expect(retryBody.messageId).toBe(firstBody.requestId);

      conv.processing = false;
      conv.owner = 0;
    });

    test("a retransmit answers with the accepted send's id after the turn releases", async () => {
      // The interrupted turn releases the processing lock partway through the
      // handover, well before `completeSend` writes the row, so a retransmission
      // arriving in that window finds an idle conversation and no row to
      // recognise. Read only on the busy path, the reservation missed it: the
      // retry skipped every duplicate check, started a second `completeSend`, and
      // could win persistence under its own id, leaving the id the first 202
      // advertised naming no row at all.
      const conversationKey = `macos-released-inflight-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const clientMessageId = `cmid-${crypto.randomUUID()}`;
      const conv = getOrCreateFakeConversation(conversationId);
      const reservedRequestId = crypto.randomUUID();
      conv.inFlightSendRequestIds.set(clientMessageId, reservedRequestId);
      // The lock is already back; the accepted send is still mid-handover.
      expect(conv.isProcessing()).toBe(false);

      const retry = await sendMacosMessage(
        conversationKey,
        "answer me",
        clientMessageId,
      );
      const body = sendMessageResponseSchema.parse(await retry.json());

      // The id the first 202 advertised, so the client reconciles its single
      // optimistic row against the row that send is about to write.
      expect(body.requestId).toBe(reservedRequestId);
      expect(body.messageId).toBe(reservedRequestId);
      // And nothing of its own: no second row racing the insert, no turn.
      expect(readPersistedMessages(conversationId)).toHaveLength(0);
      expect(conv.isProcessing()).toBe(false);
    });

    test("a retransmitted send answers from the existing row instead of interrupting", async () => {
      // A network retry of an already-accepted POST must not stop the turn its
      // own original request started. The idempotent insert settles duplicates,
      // but it settles them by returning the existing row and exiting without
      // starting a turn, which is too late once the abort has fired: the user's
      // answer would be cancelled for good.
      const conversationKey = `macos-dup-${crypto.randomUUID()}`;
      const { conversationId } =
        getOrCreateConversationMapping(conversationKey);
      const clientMessageId = `cmid-${crypto.randomUUID()}`;
      const existing = await addMessage(
        conversationId,
        "user",
        "the original send",
        {
          clientMessageId,
        },
      );
      const conv = busyConversation(conversationId);

      const response = await sendMacosMessage(
        conversationKey,
        "the original send",
        clientMessageId,
      );

      expect(response.status).toBe(202);
      const body = sendMessageResponseSchema.parse(await response.json());
      // Answered from the row the first request wrote, and the turn that request
      // started is still running.
      expect(body.messageId).toBe(existing.id);
      expect(body.queued).toBeUndefined();
      expect(conv.isProcessing()).toBe(true);
    });
  });
});
