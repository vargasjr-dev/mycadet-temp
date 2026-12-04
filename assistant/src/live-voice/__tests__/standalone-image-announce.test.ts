import { describe, expect, mock, spyOn, test } from "bun:test";

import {
  createMockProvider,
  textResponse,
} from "../../__tests__/helpers/mock-provider.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { waitFor } from "../../__tests__/helpers/wait-for.js";

setConfig("memory", { enabled: false });

import { UserMessageEchoEventSchema } from "../../api/events/user-message-echo.js";
import type { AssistantEventEnvelope } from "../../api/index.js";
import { Conversation } from "../../daemon/conversation.js";
import * as conversationMessaging from "../../daemon/conversation-messaging.js";
import {
  deleteConversation,
  setConversation,
} from "../../daemon/conversation-registry.js";
import { conversationMessagesSyncTag } from "../../daemon/message-types/sync.js";
import { uploadAttachment } from "../../persistence/attachments-store.js";
import * as conversationCrud from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import { assistantEventHub } from "../../runtime/assistant-event-hub.js";
import {
  _drainFrameReclaimRechecksForTests,
  _pendingFrameReclaimCountForTests,
  persistAmbientSightFrame,
  persistLiveVoicePhoto,
} from "../live-voice-photo.js";
import { LiveVoiceSession } from "../live-voice-session.js";
import { createLiveVoiceServerFrameSequencer } from "../protocol.js";

await initializeDb();

function createHarness() {
  const row = conversationCrud.createConversation("Camera frame echo");
  const { provider } = createMockProvider([textResponse("")]);
  const conversation = new Conversation(
    row.id,
    provider,
    "system prompt",
    () => {},
    "/tmp",
    { maxTokens: 4096 },
  );
  conversation.setTrustContext({
    trustClass: "guardian",
    sourceChannel: "cadet",
  });
  setConversation(row.id, conversation);

  const sequencer = createLiveVoiceServerFrameSequencer();
  const startVoiceTurn = mock(async () => ({
    turnId: "turn-123",
    abort: mock(),
  }));
  const session = new LiveVoiceSession(
    {
      sessionId: "session-123",
      startFrame: {
        type: "start",
        conversationId: row.id,
        audio: { mimeType: "audio/pcm", sampleRate: 24_000, channels: 1 },
      },
      sendFrame: async (payload) => sequencer.next(payload),
    },
    {
      resolveTranscriber: async () => ({
        providerId: "deepgram",
        boundaryId: "daemon-streaming",
        async start() {},
        sendAudio() {},
        stop() {},
      }),
      startVoiceTurn,
      emitMetrics: false,
    },
  );
  const published: {
    event: AssistantEventEnvelope;
    persistedIds: string[];
    persistedSeq: number | null;
  }[] = [];
  const subscription = assistantEventHub.subscribe({
    type: "process",
    filter: { conversationId: row.id },
    callback: (event) => {
      if (
        (event.message.type === "user_message_echo" &&
          event.message.conversationId === row.id) ||
        (event.message.type === "sync_changed" &&
          event.message.tags.includes(conversationMessagesSyncTag(row.id)))
      ) {
        published.push({
          event,
          persistedIds: conversationCrud.getMessages(row.id).map((m) => m.id),
          persistedSeq: conversationCrud.getConversationPersistedSeq(row.id),
        });
      }
    },
  });

  return {
    conversation,
    conversationId: row.id,
    session,
    startVoiceTurn,
    published,
    async dispose() {
      subscription.dispose();
      await session.close("client_end");
      deleteConversation(row.id);
      conversation.dispose();
    },
  };
}

async function uploadFrame(): Promise<string> {
  const attachment = await uploadAttachment(
    "frame.png",
    "image/png",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk",
  );
  return attachment.id;
}

/** A photo announces itself: the echo materializes the turn on every
 *  client keyed by `messageId`, then the invalidation commits the seq. */
async function expectPhotoAnnouncement(
  harness: ReturnType<typeof createHarness>,
): Promise<void> {
  await waitFor(() => harness.published.length >= 2);
  expect(harness.published.map(({ event }) => event.message.type)).toEqual([
    "user_message_echo",
    "sync_changed",
  ]);
  const [echo, sync] = harness.published;
  const message = UserMessageEchoEventSchema.parse(echo.event.message);
  const rows = conversationCrud.getMessages(harness.conversationId);
  expect(rows).toHaveLength(1);
  expect(message.messageId).toBe(rows[0].id);
  expect(echo.persistedIds).toEqual([rows[0].id]);
  expect(echo.event.seq).toBeNumber();
  expect(sync.persistedSeq).toBe(echo.event.seq!);
  expect(message.text).toBe("here's a photo:");
  expect(harness.startVoiceTurn).not.toHaveBeenCalled();
}

/** A sight frame skips the echo: its row folds into the following user
 *  message, which no echo can express — clients learn the frame from the
 *  invalidation alone and render it from the refetched authoritative row. */
async function expectFrameAnnouncement(
  harness: ReturnType<typeof createHarness>,
): Promise<void> {
  await waitFor(() => harness.published.length >= 1);
  expect(harness.published.map(({ event }) => event.message.type)).toEqual([
    "sync_changed",
  ]);
  const [sync] = harness.published;
  const rows = conversationCrud.getMessages(harness.conversationId);
  expect(rows).toHaveLength(1);
  expect(sync.persistedIds).toEqual([rows[0].id]);
  expect(sync.persistedSeq).toBeNumber();
  expect(harness.startVoiceTurn).not.toHaveBeenCalled();
}

describe("standalone image announcements", () => {
  test("a photo emits one committed row, its echo, then the history invalidation", async () => {
    const harness = createHarness();
    try {
      await harness.session.start();
      const attachmentId = await uploadFrame();
      await harness.session.handleClientFrame({
        type: "attach_image",
        attachmentId,
      });
      await expectPhotoAnnouncement(harness);
    } finally {
      await harness.dispose();
    }
  });

  test("a sight frame announces through the history invalidation alone", async () => {
    const harness = createHarness();
    try {
      await harness.session.start();
      const attachmentId = await uploadFrame();
      await harness.session.handleClientFrame({
        type: "sight_frame",
        attachmentId,
      });
      await expectFrameAnnouncement(harness);
    } finally {
      await harness.dispose();
    }
  });

  test.each([
    { kind: "sight_frame", deferred: false },
    { kind: "photo", deferred: false },
    { kind: "sight_frame", deferred: true },
  ] as const)(
    "$kind still announces when a committed write throws (deferred: $deferred)",
    async ({ kind, deferred }) => {
      const harness = createHarness();
      const realPersist = conversationMessaging.persistQueuedMessageBody;
      const realGetMessage = conversationCrud.getMessageById;
      let committed = false;
      const persist = spyOn(
        conversationMessaging,
        "persistQueuedMessageBody",
      ).mockImplementation(async (...args) => {
        await realPersist(...args);
        committed = true;
        throw new Error("Post-insert write failed");
      });
      const read = spyOn(conversationCrud, "getMessageById").mockImplementation(
        (...args) => {
          if (deferred && committed) {
            throw new Error("Store temporarily unreadable");
          }
          return realGetMessage(...args);
        },
      );
      try {
        const attachmentId = await uploadFrame();
        const result =
          kind === "sight_frame"
            ? await persistAmbientSightFrame(
                harness.conversationId,
                attachmentId,
                "voice",
              )
            : await persistLiveVoicePhoto(harness.conversationId, attachmentId);
        expect(result.ok).toBe(!deferred);
        if (deferred) {
          expect(harness.published).toHaveLength(0);
          expect(_pendingFrameReclaimCountForTests()).toBe(1);
          _drainFrameReclaimRechecksForTests();
          expect(_pendingFrameReclaimCountForTests()).toBe(1);
          read.mockRestore();
          _drainFrameReclaimRechecksForTests();
          _drainFrameReclaimRechecksForTests();
          expect(_pendingFrameReclaimCountForTests()).toBe(0);
        }
        if (kind === "sight_frame") {
          await expectFrameAnnouncement(harness);
        } else {
          await expectPhotoAnnouncement(harness);
        }
      } finally {
        persist.mockRestore();
        read.mockRestore();
        _drainFrameReclaimRechecksForTests();
        await harness.dispose();
      }
    },
  );

  test("the strict echo schema rejects unknown fields (stale markers included)", () => {
    const echo = { type: "user_message_echo", text: "hello" };
    expect(
      UserMessageEchoEventSchema.safeParse({ ...echo, cameraFrame: true })
        .success,
    ).toBe(false);
    expect(
      UserMessageEchoEventSchema.safeParse({ ...echo, cameraFrame: false })
        .success,
    ).toBe(false);
    expect(
      UserMessageEchoEventSchema.safeParse({ ...echo, unexpected: true })
        .success,
    ).toBe(false);
  });
});
