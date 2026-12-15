import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { desc, eq } from "drizzle-orm";
import { z } from "zod";

import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { requireTextBlock } from "../__tests__/helpers/require-text-block.js";
import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import type {
  TurnChannelContext,
  TurnInterfaceContext,
} from "../channels/types.js";
import type { ProviderMessageMetadata } from "../messaging/provider-message-metadata.js";
import {
  readSlackMetadata,
  type SlackMessageMetadata,
} from "../messaging/providers/slack/message-metadata.js";
import { readProviderMetadata } from "../messaging/read-provider-metadata.js";
import { SecretPrompter } from "../permissions/secret-prompter.js";
import {
  createConversation,
  ensureConversationExists,
  getMessages,
} from "../persistence/conversation-crud.js";
import { getDb } from "../persistence/db-connection.js";
import { initializeDb } from "../persistence/db-init.js";
import {
  attachments,
  conversations,
  messageAttachments,
  messages,
} from "../persistence/schema/conversations.js";
import { contentBlockArraySchema } from "../providers/content-block-schema.js";
import type { ContentBlock } from "../providers/types.js";
import { cesRecordBackend } from "../security/ces-rpc-record-backend.js";
import { credentialKey } from "../security/credential-key.js";
import * as secureKeysModule from "../security/secure-keys.js";
import * as metadataStore from "../tools/credentials/metadata-store.js";
import { INTERRUPTED_TURN_NOTE_TEXT } from "../util/abort-reasons.js";
import {
  reinjectAttachmentPathAnnotations,
  reinjectInterruptTurnNote,
} from "./conversation-lifecycle.js";
import type { MessagingConversationContext } from "./conversation-messaging.js";
import {
  buildProviderMetaForPersistence,
  CONVERSATION_BUSY_MESSAGE,
  persistQueuedMessageBody,
  persistUserMessage,
  type RedirectedSecretRecord,
  redirectToSecurePrompt,
} from "./conversation-messaging.js";
import { MessageQueue } from "./conversation-queue-manager.js";
import type { TrustContext } from "./trust-context-types.js";

// The REAL secure-keys module pinned to a live memory backend; the set spy
// is pass-through so the redirect assertions observe real calls.
const secureKeys = useMemorySecureKeyMap();
const setSpy = spyOn(secureKeysModule, "setSecureKeyAsync");
// Exercise the real metadata cache and keep its RPC reads and writes local.
const listRecords = spyOn(cesRecordBackend, "list").mockResolvedValue([]);
const writeRecord = spyOn(cesRecordBackend, "set").mockResolvedValue(true);
const upsertSpy = spyOn(metadataStore, "upsertCredentialMetadata");

afterAll(() => {
  setSpy.mockRestore();
  upsertSpy.mockRestore();
  listRecords.mockRestore();
  writeRecord.mockRestore();
  metadataStore._resetCredentialMetadataCacheForTests();
});

describe("session-messaging secret redirect", () => {
  beforeEach(() => {
    secureKeys.clear();
    setSpy.mockClear();
    upsertSpy.mockClear();
    metadataStore._resetCredentialMetadataCacheForTests();
  });

  test("maps Telegram Bot Token to canonical credential key and emits stored callback", async () => {
    const promptCalls: Array<{
      service: string;
      field: string;
      label: string;
    }> = [];
    const fakePrompter = new SecretPrompter();
    fakePrompter.prompt = (service: string, field: string, label: string) => {
      promptCalls.push({ service, field, label });
      return Promise.resolve({
        value: "123456789:ABCDefGHIJklmnopQRSTuvwxyz012345678",
        delivery: "store",
      });
    };

    let callbackRecord: RedirectedSecretRecord | undefined;

    await new Promise<void>((resolve) => {
      redirectToSecurePrompt("conv-1", fakePrompter, ["Telegram Bot Token"], {
        onStored: (record) => {
          callbackRecord = record;
          resolve();
        },
      });
    });

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toEqual({
      service: "telegram",
      field: "bot_token",
      label: "Telegram Bot Token",
    });
    expect(setSpy).toHaveBeenCalledWith(
      credentialKey("telegram", "bot_token"),
      "123456789:ABCDefGHIJklmnopQRSTuvwxyz012345678",
    );
    expect(upsertSpy).toHaveBeenCalledWith("telegram", "bot_token", {});
    expect(callbackRecord).toEqual({
      service: "telegram",
      field: "bot_token",
      label: "Telegram Bot Token",
      delivery: "store",
    });
  });

  test("prefers canonical target when one mapped type is detected alongside generic detections", async () => {
    const promptCalls: Array<{
      service: string;
      field: string;
      label: string;
    }> = [];
    const fakePrompter = new SecretPrompter();
    fakePrompter.prompt = (service: string, field: string, label: string) => {
      promptCalls.push({ service, field, label });
      return Promise.resolve({
        value: "123456789:ABCDefGHIJklmnopQRSTuvwxyz012345678",
        delivery: "store",
      });
    };

    await new Promise<void>((resolve) => {
      redirectToSecurePrompt(
        "conv-1",
        fakePrompter,
        ["Telegram Bot Token", "High-Entropy Base64 Token"],
        {
          onStored: () => resolve(),
        },
      );
    });

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toEqual({
      service: "telegram",
      field: "bot_token",
      label: "Telegram Bot Token",
    });
    expect(setSpy).toHaveBeenCalledWith(
      credentialKey("telegram", "bot_token"),
      "123456789:ABCDefGHIJklmnopQRSTuvwxyz012345678",
    );
  });

  test("maps encoded known types to canonical credential key", async () => {
    const promptCalls: Array<{
      service: string;
      field: string;
      label: string;
    }> = [];
    const fakePrompter = new SecretPrompter();
    fakePrompter.prompt = (service: string, field: string, label: string) => {
      promptCalls.push({ service, field, label });
      return Promise.resolve({
        value: "123456789:ABCDefGHIJklmnopQRSTuvwxyz012345678",
        delivery: "store",
      });
    };

    await new Promise<void>((resolve) => {
      redirectToSecurePrompt(
        "conv-1",
        fakePrompter,
        ["Telegram Bot Token (base64-encoded)"],
        {
          onStored: () => resolve(),
        },
      );
    });

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toEqual({
      service: "telegram",
      field: "bot_token",
      label: "Telegram Bot Token",
    });
    expect(setSpy).toHaveBeenCalledWith(
      credentialKey("telegram", "bot_token"),
      "123456789:ABCDefGHIJklmnopQRSTuvwxyz012345678",
    );
  });

  test("falls back to detected credential namespace for unknown secret types", async () => {
    const promptCalls: Array<{
      service: string;
      field: string;
      label: string;
    }> = [];
    const fakePrompter = new SecretPrompter();
    fakePrompter.prompt = (service: string, field: string, label: string) => {
      promptCalls.push({ service, field, label });
      return Promise.resolve({
        value: "opaque-secret",
        delivery: "store",
      });
    };

    await new Promise<void>((resolve) => {
      redirectToSecurePrompt("conv-1", fakePrompter, ["Some Unknown Secret"], {
        onStored: () => resolve(),
      });
    });

    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]).toEqual({
      service: "detected",
      field: "Some Unknown Secret",
      label: "Secure Credential Entry",
    });
    expect(setSpy).toHaveBeenCalledWith(
      credentialKey("detected", "Some Unknown Secret"),
      "opaque-secret",
    );
    expect(upsertSpy).toHaveBeenCalledWith(
      "detected",
      "Some Unknown Secret",
      {},
    );
  });
});

/**
 * Regression: re-uploading a document with the same filename must not leave
 * the model pointing at the older upload. Storage resolves the collision with
 * a -2/-3 suffix in the conversation's attachments/ directory, so the
 * LLM-facing user message (and the metadata used to rebuild it on history
 * reload) must carry the resolved stored path of every linked attachment —
 * otherwise the model's only on-disk handle is the original filename, which
 * stays bound to the oldest upload.
 */

await initializeDb();

function resetTables() {
  const db = getDb();
  db.delete(messageAttachments).run();
  db.delete(attachments).run();
  db.delete(messages).run();
  db.delete(conversations).run();
}

function makeCtx(conversationId: string): MessagingConversationContext {
  return asConversation({
    pendingInterruptNote: false,
    conversationId,
    messages: [],
    abortController: null,
    currentRequestId: undefined,
    isProcessing: () => false,
    setProcessing: () => {},
    getTurnChannelContext: () => null,
    getTurnInterfaceContext: () => null,
  });
}

const attachmentMetadataSchema = z.object({
  attachmentStoredPaths: z.record(z.string(), z.string()).optional(),
});

function textBlock(block: ContentBlock | undefined) {
  if (block?.type !== "text") {
    throw new Error("Expected a text annotation");
  }
  return block;
}

function lastAnnotationBlock(ctx: MessagingConversationContext) {
  return textBlock(ctx.messages.at(-1)?.content.at(-1));
}

function readMessage(id: string) {
  return getDb().select().from(messages).where(eq(messages.id, id)).get()!;
}

function readLatestMessage() {
  return getDb()
    .select()
    .from(messages)
    .orderBy(desc(messages.createdAt))
    .get()!;
}

describe("persistQueuedMessageBody stored path annotations", () => {
  beforeEach(resetTables);

  test("same-named re-upload annotates the resolved -2 path", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);

    // "aGVsbG8=" = "hello", "d29ybGQ=" = "world"
    const first = await persistQueuedMessageBody(ctx, {
      content: "here is my file",
      attachments: [
        { filename: "report.csv", mimeType: "text/csv", data: "aGVsbG8=" },
      ],
    });
    const second = await persistQueuedMessageBody(ctx, {
      content: "I edited it, take another look",
      attachments: [
        { filename: "report.csv", mimeType: "text/csv", data: "d29ybGQ=" },
      ],
    });

    // Second turn's persisted metadata records the collision-suffixed copy.
    const row = readMessage(second.id);
    const meta = attachmentMetadataSchema.parse(JSON.parse(row.metadata!));
    const storedPath = meta.attachmentStoredPaths!["0:report.csv"];
    expect(storedPath.endsWith("report-2.csv")).toBe(true);
    expect(readFileSync(storedPath).toString()).toBe("world");

    // The in-memory LLM message points at that copy, not the original name.
    const annotation = lastAnnotationBlock(ctx);
    expect(annotation.type).toBe("text");
    expect(annotation.text).toBe(
      `[Attachment "report.csv" is stored at: ${storedPath}]`,
    );

    // The first turn's annotation still points at the unsuffixed original.
    const firstRow = readMessage(first.id);
    const firstMeta = attachmentMetadataSchema.parse(
      JSON.parse(firstRow.metadata!),
    );
    const firstStoredPath = firstMeta.attachmentStoredPaths!["0:report.csv"];
    expect(firstStoredPath.endsWith("report.csv")).toBe(true);
    expect(firstStoredPath.endsWith("report-2.csv")).toBe(false);
    expect(readFileSync(firstStoredPath).toString()).toBe("hello");

    // History-reload parity: reinjection rebuilds the identical block.
    const rebuilt = reinjectAttachmentPathAnnotations(
      [{ type: "text", text: "I edited it, take another look" }],
      "user",
      row.metadata,
    );
    const rebuiltBlock = textBlock(rebuilt.at(-1));
    expect(rebuiltBlock.text).toBe(annotation.text);
  });

  test("offloaded oversized text records its stored path for history reload", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);
    const original = "x".repeat(8_000_001);

    await persistQueuedMessageBody(ctx, { content: original });

    const row = readLatestMessage();
    const meta = attachmentMetadataSchema.parse(JSON.parse(row.metadata!));
    const storedPaths = Object.values(meta.attachmentStoredPaths ?? {});
    expect(storedPaths).toHaveLength(1);
    const filename = basename(storedPaths[0]!);
    expect(filename.startsWith("oversized-content-")).toBe(true);
    expect(filename.endsWith(".txt")).toBe(true);
    expect(readFileSync(storedPaths[0]!).toString("utf8")).toBe(original);

    const annotation = lastAnnotationBlock(ctx);
    expect(annotation.text).toBe(
      `[Attachment "${filename}" is stored at: ${storedPaths[0]}]`,
    );

    const persisted = contentBlockArraySchema.parse(JSON.parse(row.content));
    const rebuilt = reinjectAttachmentPathAnnotations(
      persisted,
      "user",
      row.metadata,
    );
    const rebuiltBlock = textBlock(rebuilt.at(-1));
    expect(rebuiltBlock.text).toBe(annotation.text);
  });

  test("two oversized messages in one conversation get distinct filenames", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);

    await persistQueuedMessageBody(ctx, { content: "a".repeat(8_000_001) });
    await persistQueuedMessageBody(ctx, { content: "b".repeat(8_000_001) });

    const first = textBlock(ctx.messages[0].content.at(-1));
    const second = textBlock(ctx.messages[1].content.at(-1));
    expect(first.text).toContain("oversized-content-");
    expect(second.text).toContain("oversized-content-");
    expect(first.text).not.toBe(second.text);
  });

  test("display-only offload is not named on the model-facing list", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);
    const display = "y".repeat(8_000_001);

    await persistQueuedMessageBody(ctx, {
      content: "fenced model copy",
      displayContent: display,
    });

    const llmContent = ctx.messages[0].content;
    expect(JSON.stringify(llmContent)).not.toContain("oversized-content-");
    expect(JSON.stringify(llmContent)).toContain("fenced model copy");
    expect(JSON.stringify(llmContent)).not.toContain(display);

    const row = readLatestMessage();
    const meta = attachmentMetadataSchema.parse(JSON.parse(row.metadata!));
    expect(meta.attachmentStoredPaths).toBeUndefined();
  });

  test("messages without attachments get no annotation block", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);

    await persistQueuedMessageBody(ctx, { content: "just text" });

    expect(ctx.messages).toHaveLength(1);
    const content = ctx.messages[0].content;
    expect(content).toHaveLength(1);
    expect(content[0].type).toBe("text");
  });
});

const telegramInbound: ProviderMessageMetadata = {
  source: "telegram",
  conversationExternalId: "chat-42",
  messageId: "msg-100",
  threadId: "topic-7",
  actorExternalId: "user-9",
  displayName: "Alice",
  eventKind: "message",
};

describe("buildProviderMetaForPersistence", () => {
  test("a matching non-Slack turn persists an envelope the neutral reader round-trips", () => {
    const serialized = buildProviderMetaForPersistence({
      channelInbound: telegramInbound,
      turnChannel: "telegram",
    });
    expect(serialized).not.toBeNull();

    // The stored row's metadata JSON carries the envelope under the
    // `providerMeta` key; the canonical reader must resolve it.
    const rowMetadata = JSON.stringify({
      userMessageChannel: "telegram",
      providerMeta: serialized,
    });
    const read = readProviderMetadata(rowMetadata);
    expect(read).toEqual(telegramInbound);
  });

  test("a Slack turn never gains a providerMeta key", () => {
    expect(
      buildProviderMetaForPersistence({
        channelInbound: { ...telegramInbound, source: "slack" },
        turnChannel: "slack",
      }),
    ).toBeNull();
  });

  test("a turn channel that does not match the envelope's source is refused", () => {
    expect(
      buildProviderMetaForPersistence({
        channelInbound: telegramInbound,
        turnChannel: "discord",
      }),
    ).toBeNull();
    expect(
      buildProviderMetaForPersistence({
        channelInbound: telegramInbound,
        turnChannel: undefined,
      }),
    ).toBeNull();
  });

  test("an absent envelope persists nothing", () => {
    expect(
      buildProviderMetaForPersistence({
        channelInbound: undefined,
        turnChannel: "telegram",
      }),
    ).toBeNull();
  });
});

/**
 * How `persistUserMessage` takes and gives back the conversation's processing
 * flag.
 *
 * It acquires rather than sets: the read and the take are one step, and the
 * hold it takes is released only by the claim that took it. That is what keeps
 * a turn that is starting from publishing an idle conversation, and what keeps
 * an earlier holder from releasing a turn that claimed the flag away.
 *
 * A failure anywhere after the acquire must unwind the request-id and
 * abort-controller bookkeeping rather than stranding it on the conversation,
 * and a failure while releasing must not mask the original error.
 */

interface ContextBehavior {
  /** Answered in place of taking the flag. `undefined` takes it for real. */
  acquire?: () => Promise<number | null>;
  /** Runs before the release completes, so it can throw. */
  onRelease?: (owner: number) => void;
}

function makeContext(behavior: ContextBehavior = {}): {
  ctx: MessagingConversationContext;
  processing: () => boolean;
  releases: number[];
} {
  let processing = false;
  let owner = 0;
  const releases: number[] = [];
  const ctx: MessagingConversationContext = {
    conversationId: "conv-processing-ownership",
    messages: [],
    abortController: null,
    currentRequestId: undefined,
    queue: new MessageQueue(),
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    acquireProcessingFenced: async () => {
      if (behavior.acquire) {
        return behavior.acquire();
      }
      if (processing) {
        return null;
      }
      processing = true;
      owner += 1;
      return owner;
    },
    releaseProcessing: (claim: number) => {
      releases.push(claim);
      behavior.onRelease?.(claim);
      if (claim !== owner) {
        return false;
      }
      processing = false;
      return true;
    },
    getTurnChannelContext: () => null,
    getTurnInterfaceContext: () => null,
  };
  return { ctx, processing: () => processing, releases };
}

describe("persistUserMessage processing ownership", () => {
  test("unwinds its bookkeeping and its hold when the persist fails", async () => {
    // No database stands behind this context, so the body throws. The flag it
    // took has to come back with it.
    const { ctx, processing, releases } = makeContext();

    await expect(
      persistUserMessage(ctx, { content: "hello", requestId: "req-1" }),
    ).rejects.toThrow();

    expect(ctx.currentRequestId).toBeUndefined();
    expect(ctx.abortController).toBeNull();
    expect(processing()).toBe(false);
    expect(releases).toEqual([1]);
  });

  test("refuses a conversation another holder is already processing", async () => {
    const { ctx, releases } = makeContext();
    ctx.setProcessing(true);

    await expect(
      persistUserMessage(ctx, { content: "hello", requestId: "req-busy" }),
    ).rejects.toThrow(CONVERSATION_BUSY_MESSAGE);

    // Nothing was taken, so nothing is given back.
    expect(releases).toEqual([]);
  });

  test("reports busy rather than stealing a flag the acquire finds taken", async () => {
    // The acquire is the only thing that decides: a caller cannot set its way
    // past a holder.
    const { ctx, releases } = makeContext({ acquire: async () => null });

    await expect(
      persistUserMessage(ctx, { content: "hello", requestId: "req-taken" }),
    ).rejects.toThrow(CONVERSATION_BUSY_MESSAGE);

    expect(ctx.currentRequestId).toBeUndefined();
    expect(ctx.abortController).toBeNull();
    expect(releases).toEqual([]);
  });

  test("a failing release does not mask the original error", async () => {
    const { ctx } = makeContext({
      onRelease: () => {
        throw new Error("release exploded");
      },
    });

    const attempt = persistUserMessage(ctx, {
      content: "hello",
      requestId: "req-2",
    });
    await expect(attempt).rejects.not.toThrow("release exploded");

    expect(ctx.currentRequestId).toBeUndefined();
    expect(ctx.abortController).toBeNull();
  });
});

// Real rows persist across tests in a file — give every test its own
// conversation so "the last persisted row" is unambiguous.
let convSeq = 0;
let conversationId: string;

function createSlackTurnContext(): MessagingConversationContext {
  // DMs and channel messages both resolve to userMessageChannel === "slack"
  // — the chatType ("im" vs "channel") is carried on ChannelCapabilities,
  // not on the channel string itself. So the same context shape covers
  // both surfaces.
  const channel: TurnChannelContext = {
    userMessageChannel: "slack",
    assistantMessageChannel: "slack",
  };
  const iface: TurnInterfaceContext = {
    userMessageInterface: "slack",
    assistantMessageInterface: "slack",
  };
  const queueStub = new MessageQueue();
  queueStub.push = () => true;
  let processing = false;
  let owner = 0;
  return {
    conversationId,
    messages: [],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    acquireProcessingFenced: async () => {
      if (processing) {
        return null;
      }
      processing = true;
      owner += 1;
      return owner;
    },
    releaseProcessing: (claim: number) => {
      if (claim !== owner) {
        return false;
      }
      processing = false;
      return true;
    },
    abortController: null,
    queue: queueStub,
    getTurnChannelContext: () => channel,
    getTurnInterfaceContext: () => iface,
  };
}

function lastPersistedSlackMeta(): SlackMessageMetadata | null {
  const rows = getMessages(conversationId);
  expect(rows.length).toBeGreaterThan(0);
  const metadata = jsonObjectSchema.parse(JSON.parse(rows.at(-1)!.metadata!));
  const raw = metadata.slackMeta;
  if (raw === undefined) {
    return null;
  }
  expect(typeof raw).toBe("string");
  if (typeof raw !== "string") {
    throw new Error("Expected serialized Slack message metadata");
  }
  return readSlackMetadata(raw);
}

describe("Slack DM persistence parity", () => {
  beforeEach(() => {
    conversationId = `conv-dm-${++convSeq}`;
    ensureConversationExists(conversationId, "cadet");
  });

  test("DM inbound persists slackMeta with channelId/channelTs and no threadTs", async () => {
    // Simulate a Slack DM: gateway forwards `sourceMetadata.chatType: "im"`
    // and never populates `threadId` because DMs don't have threads. The
    // ingress handler builds a `slackInbound` with no `threadTs` and threads
    // it through to persistence.
    const ctx = createSlackTurnContext();
    await persistQueuedMessageBody(ctx, {
      content: "hello from DM",
      requestId: "req-dm",
      metadata: {
        slackInbound: {
          channelId: "D0123DM",
          channelTs: "1700000000.123456",
          displayName: "Alice",
        },
      },
    });

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.source).toBe("slack");
    expect(slackMeta!.eventKind).toBe("message");
    expect(slackMeta!.channelId).toBe("D0123DM");
    expect(slackMeta!.channelTs).toBe("1700000000.123456");
    expect(slackMeta!.displayName).toBe("Alice");
    // DMs have no threads — `threadTs` must be absent rather than empty.
    expect(slackMeta!.threadTs).toBeUndefined();

    // The transient `slackInbound` carrier key must not leak into the stored
    // metadata column — it's an in-memory plumbing field only.
    const persistedMeta = jsonObjectSchema.parse(
      JSON.parse(getMessages(conversationId).at(-1)!.metadata!),
    );
    expect(persistedMeta.slackInbound).toBeUndefined();
  });

  test("DM persists slackMeta even when displayName is omitted", async () => {
    // Some DM events arrive with no displayable sender label (e.g. when the
    // gateway can't resolve the user). The envelope should still be written;
    // only the optional displayName field is omitted.
    const ctx = createSlackTurnContext();
    await persistQueuedMessageBody(ctx, {
      content: "anonymous DM",
      requestId: "req-dm-anon",
      metadata: {
        slackInbound: {
          channelId: "D9999DM",
          channelTs: "1700000000.555555",
        },
      },
    });

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.channelId).toBe("D9999DM");
    expect(slackMeta!.channelTs).toBe("1700000000.555555");
    expect(slackMeta!.threadTs).toBeUndefined();
    expect(slackMeta!.displayName).toBeUndefined();
  });

  test("DM inbound persists Slack actor timezone metadata", async () => {
    const ctx = createSlackTurnContext();
    await persistQueuedMessageBody(ctx, {
      content: "hello across timezones",
      requestId: "req-dm-timezone",
      metadata: {
        slackInbound: {
          channelId: "D0123DM",
          channelTs: "1700000000.777777",
          displayName: "Alice",
          actorTimezone: "America/New_York",
          actorTimezoneLabel: "ET",
          actorTimezoneOffsetSeconds: -18000,
          timestampTimezone: "America/New_York",
          timestampTimezoneLabel: "ET",
          speakerTimezoneLabel: "ET",
        },
      },
    });

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.actorTimezone).toBe("America/New_York");
    expect(slackMeta!.actorTimezoneLabel).toBe("ET");
    expect(slackMeta!.actorTimezoneOffsetSeconds).toBe(-18000);
    expect(slackMeta!.timestampTimezone).toBe("America/New_York");
    expect(slackMeta!.timestampTimezoneLabel).toBe("ET");
    expect(slackMeta!.speakerTimezoneLabel).toBe("ET");
  });

  test("DM and channel-message envelopes differ only by threadTs", async () => {
    // Capture the channel-thread case first.
    const ctx = createSlackTurnContext();
    await persistQueuedMessageBody(ctx, {
      content: "channel thread reply",
      requestId: "req-channel",
      metadata: {
        slackInbound: {
          channelId: "C0123CHAN",
          channelTs: "1700000000.999999",
          threadTs: "1700000000.111111",
          displayName: "Bob",
        },
      },
    });
    const channelMeta = lastPersistedSlackMeta();
    expect(channelMeta).not.toBeNull();
    expect(channelMeta!.threadTs).toBe("1700000000.111111");

    // Now dispatch a DM and assert that every shared field has the same
    // shape — only `threadTs` (and the inputs themselves) differ.
    await persistQueuedMessageBody(ctx, {
      content: "DM reply",
      requestId: "req-dm-2",
      metadata: {
        slackInbound: {
          channelId: "D9999DM",
          channelTs: "1700000000.222222",
          displayName: "Carol",
        },
      },
    });
    const dmMeta = lastPersistedSlackMeta();
    expect(dmMeta).not.toBeNull();
    expect(dmMeta!.source).toBe(channelMeta!.source);
    expect(dmMeta!.eventKind).toBe(channelMeta!.eventKind);
    expect(dmMeta!.threadTs).toBeUndefined();
  });
});

function createTestContext(
  turnChannel: TurnChannelContext | null,
): MessagingConversationContext {
  const queueStub = new MessageQueue();
  queueStub.push = () => true;

  const turnIfCtx: TurnInterfaceContext | null = turnChannel
    ? {
        userMessageInterface: "slack",
        assistantMessageInterface: "slack",
      }
    : null;

  let processing = false;
  let owner = 0;
  return {
    conversationId,
    messages: [],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    acquireProcessingFenced: async () => {
      if (processing) {
        return null;
      }
      processing = true;
      owner += 1;
      return owner;
    },
    releaseProcessing: (claim: number) => {
      if (claim !== owner) {
        return false;
      }
      processing = false;
      return true;
    },
    abortController: null,
    queue: queueStub,
    getTurnChannelContext: () => turnChannel,
    getTurnInterfaceContext: () => turnIfCtx,
  };
}

function lastPersistedMetadata(): Record<string, unknown> {
  const rows = getMessages(conversationId);
  expect(rows.length).toBeGreaterThan(0);
  const metadata = rows.at(-1)!.metadata;
  expect(metadata).not.toBeNull();
  return jsonObjectSchema.parse(JSON.parse(metadata!));
}

describe("inbound Slack message metadata persistence", () => {
  beforeEach(() => {
    conversationId = `conv-slack-in-${++convSeq}`;
    ensureConversationExists(conversationId, "cadet");
  });

  test("Slack thread reply: slackMeta.threadTs reflects sourceMetadata.threadId", async () => {
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Reply inside a thread",
      requestId: "req-thread",
      metadata: {
        slackInbound: {
          channelId: "C0123CHANNEL",
          channelName: "engineering",
          channelTs: "1700000001.111111",
          threadTs: "1700000000.000001",
          displayName: "Alice",
          actorExternalUserId: "U_ALICE",
        },
      },
    });

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.source).toBe("slack");
    expect(slackMeta!.eventKind).toBe("message");
    expect(slackMeta!.channelId).toBe("C0123CHANNEL");
    expect(slackMeta!.channelName).toBe("engineering");
    expect(slackMeta!.channelTs).toBe("1700000001.111111");
    expect(slackMeta!.threadTs).toBe("1700000000.000001");
    expect(slackMeta!.displayName).toBe("Alice");
    expect(slackMeta!.actorExternalUserId).toBe("U_ALICE");
  });

  test("Slack top-level message: slackMeta has no threadTs", async () => {
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Top-level channel post",
      requestId: "req-top",
      metadata: {
        slackInbound: {
          channelId: "C0123CHANNEL",
          channelTs: "1700000010.222222",
          displayName: "Bob",
        },
      },
    });

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.channelTs).toBe("1700000010.222222");
    expect(slackMeta!.threadTs).toBeUndefined();
    expect(slackMeta!.displayName).toBe("Bob");
    expect(slackMeta!.channelName).toBeUndefined();
  });

  test("Slack normalized content is persisted with raw channelTs in slackMeta", async () => {
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "@leo can you check this?",
      requestId: "req-normalized-content",
      metadata: {
        slackInbound: {
          channelId: "C0123CHANNEL",
          channelTs: "1700000015.123456",
          displayName: "Alice",
        },
      },
    });

    expect(getMessages(conversationId).at(-1)!.content).toEqual([
      { type: "text", text: "@leo can you check this?" },
    ]);

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.channelTs).toBe("1700000015.123456");
    expect(slackMeta!.displayName).toBe("Alice");
  });

  test("Slack message without displayName omits the field", async () => {
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Anonymous channel post",
      requestId: "req-anon",
      metadata: {
        slackInbound: {
          channelId: "C0123CHANNEL",
          channelTs: "1700000020.333333",
        },
      },
    });

    const slackMeta = lastPersistedSlackMeta();
    expect(slackMeta).not.toBeNull();
    expect(slackMeta!.displayName).toBeUndefined();
  });

  test("non-Slack channel (telegram): no slackMeta key in persisted metadata", async () => {
    const ctx = createTestContext({
      userMessageChannel: "telegram",
      assistantMessageChannel: "telegram",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Telegram message",
      requestId: "req-tg",
    });

    const metadata = lastPersistedMetadata();
    expect("slackMeta" in metadata).toBe(false);
    expect(metadata.userMessageChannel).toBe("telegram");
  });

  test("non-Slack channel (telegram) ignores stale slackInbound carrier", async () => {
    // Defense-in-depth: even if a caller mistakenly forwards `slackInbound`
    // alongside a non-Slack channel, persistence must not emit `slackMeta`.
    // The carrier field itself is stripped from the persisted metadata.
    const ctx = createTestContext({
      userMessageChannel: "telegram",
      assistantMessageChannel: "telegram",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Telegram message with stray slackInbound",
      requestId: "req-tg-stray",
      metadata: {
        slackInbound: {
          channelId: "C0_DOES_NOT_APPLY",
          channelTs: "1700000030.444444",
        },
      },
    });

    const metadata = lastPersistedMetadata();
    expect("slackMeta" in metadata).toBe(false);
    expect("slackInbound" in metadata).toBe(false);
  });

  test("Slack channel without slackInbound: no slackMeta key", async () => {
    // A Slack-originated turn that lacked the inbound metadata (e.g. a
    // signal-injected wake) must not emit a `slackMeta` field — readers
    // already tolerate its absence (the renderer's legacy fallback).
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Slack wake without inbound metadata",
      requestId: "req-no-slack-inbound",
    });

    const metadata = lastPersistedMetadata();
    expect("slackMeta" in metadata).toBe(false);
  });

  test("Slack channel with malformed slackInbound (missing channelTs): no slackMeta", async () => {
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Malformed inbound payload",
      requestId: "req-malformed",
      metadata: {
        slackInbound: {
          // channelTs intentionally missing — simulates a bug upstream.
          channelId: "C0123CHANNEL",
        },
      },
    });

    const metadata = lastPersistedMetadata();
    expect("slackMeta" in metadata).toBe(false);
  });

  test("transient slackInbound carrier never appears in persisted metadata", async () => {
    const ctx = createTestContext({
      userMessageChannel: "slack",
      assistantMessageChannel: "slack",
    });

    await persistQueuedMessageBody(ctx, {
      content: "Verify carrier is stripped",
      requestId: "req-strip",
      metadata: {
        slackInbound: {
          channelId: "C0123CHANNEL",
          channelTs: "1700000040.555555",
        },
      },
    });

    const metadata = lastPersistedMetadata();
    expect("slackInbound" in metadata).toBe(false);
    expect("slackMeta" in metadata).toBe(true);
  });
});

describe("interrupted-turn note on the interrupting message", () => {
  beforeEach(resetTables);

  test("rides on the LLM-facing content while the persisted row stays clean", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);
    ctx.pendingInterruptNote = true;

    const persisted = await persistQueuedMessageBody(ctx, {
      content: "wait, quick one first: what is 31 times 12?",
    });

    const llmContent = ctx.messages[0].content;
    expect(llmContent.at(-1)).toEqual({
      type: "text",
      text: INTERRUPTED_TURN_NOTE_TEXT,
    });
    expect(llmContent[0]).toEqual({
      type: "text",
      text: "wait, quick one first: what is 31 times 12?",
    });

    const row = readMessage(persisted.id);
    expect(row.content).not.toContain("interrupted_turn");
    expect(JSON.parse(row.content)).toEqual([
      { type: "text", text: "wait, quick one first: what is 31 times 12?" },
    ]);
    expect(JSON.parse(row.metadata!).interruptedPriorTurn).toBe(true);
  });

  test("history reload rebuilds the identical block", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);
    ctx.pendingInterruptNote = true;

    const persisted = await persistQueuedMessageBody(ctx, {
      content: "hold on",
    });
    const live = ctx.messages[0].content.at(-1);

    const row = readMessage(persisted.id);
    const rebuilt = reinjectInterruptTurnNote(
      contentBlockArraySchema.parse(JSON.parse(row.content)),
      "user",
      row.metadata,
    );

    expect(rebuilt.at(-1)).toEqual(live);
    expect(rebuilt).toHaveLength(2);
  });

  test("an ordinary send carries no note", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);

    const persisted = await persistQueuedMessageBody(ctx, {
      content: "just a message",
    });

    const llmContent = ctx.messages[0].content;
    expect(llmContent).toHaveLength(1);

    const row = readMessage(persisted.id);
    expect(
      JSON.parse(row.metadata ?? "{}").interruptedPriorTurn,
    ).toBeUndefined();
    expect(
      reinjectInterruptTurnNote(
        contentBlockArraySchema.parse(JSON.parse(row.content)),
        "user",
        row.metadata,
      ),
    ).toHaveLength(1);
  });

  test("the flag is consumed once, so the next message is untouched", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);
    ctx.pendingInterruptNote = true;

    await persistQueuedMessageBody(ctx, { content: "first" });
    await persistQueuedMessageBody(ctx, { content: "second" });

    expect(ctx.pendingInterruptNote).toBe(false);
    expect(ctx.messages[0].content).toHaveLength(2);
    expect(ctx.messages[1].content).toHaveLength(1);
  });

  test("the note sits after the attachment annotations, live and reloaded", async () => {
    const conv = createConversation();
    const ctx = makeCtx(conv.id);
    ctx.pendingInterruptNote = true;

    // "aGVsbG8=" = "hello"
    const persisted = await persistQueuedMessageBody(ctx, {
      content: "look at this instead",
      attachments: [
        { filename: "report.csv", mimeType: "text/csv", data: "aGVsbG8=" },
      ],
    });

    const llmContent = ctx.messages[0].content;
    const note = requireTextBlock(llmContent.at(-1));
    const annotation = requireTextBlock(llmContent.at(-2));
    expect(note).toHaveProperty("text", INTERRUPTED_TURN_NOTE_TEXT);
    expect(annotation).toHaveProperty(
      "text",
      expect.stringContaining("is stored at:"),
    );

    const row = readMessage(persisted.id);
    expect(row.content).not.toContain("interrupted_turn");
    expect(JSON.parse(row.metadata!).interruptedPriorTurn).toBe(true);
  });

  test("an assistant row is never annotated", () => {
    expect(
      reinjectInterruptTurnNote(
        [{ type: "text", text: "on it." }],
        "assistant",
        JSON.stringify({ interruptedPriorTurn: true }),
      ),
    ).toHaveLength(1);
  });
});

/**
 * Verifies how `persistQueuedMessageBody` resolves the `scripted` marker onto
 * `messages.metadata.scripted`, which `turn-events-store` forwards to
 * `TurnTelemetryEvent.scripted`.
 *
 * `scripted` is what lets activation metrics exclude auto-sent onboarding
 * turns for EVERY owner, rather than only those who opted into diagnostics
 * (ANT-10). Its contract is three-state and the states are not
 * interchangeable:
 *
 *   true    - auto-sent on the user's behalf
 *   false   - a genuine typed user message
 *   absent  - UNKNOWN
 *
 * The absent case is the one worth protecting: downstream falls back to the
 * legacy trace-text classifier when the flag is missing, but TRUSTS an
 * explicit `false`. So a spurious `false` is strictly worse than no value:
 * it re-inflates activation past the point where the fallback can catch it.
 */

function createContext(): MessagingConversationContext {
  const channel: TurnChannelContext = {
    userMessageChannel: "cadet",
    assistantMessageChannel: "cadet",
  };
  const iface: TurnInterfaceContext = {
    userMessageInterface: "web",
    assistantMessageInterface: "web",
  };
  const queueStub = new MessageQueue();
  queueStub.push = () => true;
  let processing = false;
  let owner = 0;
  return {
    conversationId,
    messages: [],
    isProcessing: () => processing,
    setProcessing: (value: boolean) => {
      processing = value;
    },
    acquireProcessingFenced: async () => {
      if (processing) {
        return null;
      }
      processing = true;
      owner += 1;
      return owner;
    },
    releaseProcessing: (claim: number) => {
      if (claim !== owner) {
        return false;
      }
      processing = false;
      return true;
    },
    abortController: null,
    queue: queueStub,
    clientOs: undefined,
    getTurnChannelContext: () => channel,
    getTurnInterfaceContext: () => iface,
  };
}

function lastUserMetadata(): Record<string, unknown> {
  const rows = getMessages(conversationId);
  expect(rows.length).toBeGreaterThan(0);
  const metadata = rows.at(-1)!.metadata;
  expect(metadata).not.toBeNull();
  return jsonObjectSchema.parse(JSON.parse(metadata!));
}

describe("scripted-turn metadata persistence", () => {
  beforeEach(() => {
    conversationId = `conv-scripted-${++convSeq}`;
    ensureConversationExists(conversationId, "cadet");
  });

  test("stamps the typed option", async () => {
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "[User action on choice surface: Work]",
      requestId: "req-option-true",
      scripted: true,
    });

    expect(lastUserMetadata().scripted).toBe(true);
  });

  test("carries the flag through the metadata bag for queued sends", async () => {
    // The queue round-trips `metadata` but not `PersistMessageOptions`, so a
    // surface action that was enqueued while a turn was in flight can only
    // deliver its marker this way. If this regresses, queued surface actions
    // silently become "unknown" while direct ones stay marked.
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "[User action on app: Answer Selected]",
      requestId: "req-metadata-true",
      metadata: { scripted: true },
    });

    expect(lastUserMetadata().scripted).toBe(true);
  });

  test("treats `automated` as implying scripted", async () => {
    // Machine-authored by definition, so it is not a turn the user typed.
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "automated skill message",
      requestId: "req-automated",
      metadata: { automated: true },
    });

    expect(lastUserMetadata().scripted).toBe(true);
  });

  test("lets an explicit option override the automated default", async () => {
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "automated but counts as a real turn",
      requestId: "req-automated-override",
      metadata: { automated: true },
      scripted: false,
    });

    expect(lastUserMetadata().scripted).toBe(false);
  });

  test("defaults an ordinary send to false, asserting a typed turn", async () => {
    // The default is what makes activation MEASURABLE: absent would mean
    // "unknown", which is strictly worse information than a truthful false.
    // Safe only because every auto-send path is marked at its source (web
    // onboarding flows, surface synthetics, `automated`).
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "a message the user actually typed",
      requestId: "req-ordinary",
    });

    expect(lastUserMetadata().scripted).toBe(false);
  });

  test("falls back to the default for a non-boolean `scripted` in the bag", async () => {
    // Guards against a truthy string ("true", "1") from an untyped caller
    // being read as a scripted assertion. It must not survive the metadata
    // spread either: sqlite would store the string verbatim and the store's
    // narrowing turns anything that isn't 1 into `false`, so a leaked "true"
    // would invert into "the user typed this".
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-bogus",
      metadata: { scripted: "true" },
    });

    expect(lastUserMetadata().scripted).toBe(false);
  });

  test("stamps false when the caller explicitly asserts a typed turn", async () => {
    const ctx = createContext();
    await persistQueuedMessageBody(ctx, {
      content: "hello",
      requestId: "req-explicit-false",
      scripted: false,
    });

    expect(lastUserMetadata().scripted).toBe(false);
  });
});

describe("author contact id on a persisted user message", () => {
  const sender: TrustContext = {
    sourceChannel: "slack",
    trustClass: "trusted_contact",
    requesterContactId: "contact-alice",
  };

  beforeEach(() => {
    conversationId = `conv-scripted-${++convSeq}`;
    ensureConversationExists(conversationId, "cadet");
  });

  test("a message relayed from the sender names them as its author", async () => {
    await persistQueuedMessageBody(createContext(), {
      content: "the export endpoint needs a scoped token",
      requestId: "req-author-typed",
      trustContext: sender,
      author: sender,
    });

    expect(lastUserMetadata().provenanceContactId).toBe("contact-alice");
  });

  test("a row persisted under the sender's trust but not relayed from them names no author", async () => {
    // Machine-authored rows (ACP and subagent notifications, pointer turns)
    // share this writer and the conversation's trust; only an explicit
    // author names one.
    await persistQueuedMessageBody(createContext(), {
      content: "the delegated task finished",
      requestId: "req-author-machine",
      trustContext: sender,
      metadata: { acpNotification: { acpSessionId: "acp-session-1" } },
    });

    expect(lastUserMetadata().provenanceContactId).toBeUndefined();
  });

  test.each([
    ["scripted", { scripted: true }],
    ["automated", { metadata: { automated: true } }],
    ["hidden", { metadata: { hidden: true } }],
    [
      "ACP notification",
      { metadata: { acpNotification: { acpSessionId: "acp-session-1" } } },
    ],
    [
      "subagent notification",
      {
        metadata: {
          subagentNotification: {
            subagentId: "subagent-1",
            label: "Research",
            status: "completed",
          },
        },
      },
    ],
  ] as const)(
    "a %s row speaks in their voice without naming them",
    async (kind, extra) => {
      await persistQueuedMessageBody(createContext(), {
        content: "sent on the sender's behalf",
        requestId: `req-author-${kind}`,
        trustContext: sender,
        author: sender,
        ...extra,
      });

      expect(lastUserMetadata().provenanceContactId).toBeUndefined();
    },
  );
});
