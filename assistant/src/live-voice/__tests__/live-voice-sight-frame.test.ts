/**
 * Ambient camera frames kept mid-call (`sight_frame`).
 *
 * The behaviour under test is the keep-stream rule: a kept frame persists
 * immediately as its own tagged user message and dispatches no turn, so the
 * transcript is the record of what the assistant saw and the model correlates
 * a frame with speech by adjacency.
 *
 * The two neighbouring contracts are pinned by their own suites: a deliberate
 * snap persists standalone and untagged (`live-voice-attach-image.test.ts`), a
 * parked frame persists nothing and rides the next turn
 * (`live-voice-attach-frame.test.ts`). One photo case does live here, because
 * it pins the edge of something this suite owns: the refusal's attachment
 * echo, which is the keep stream's alone.
 */
import { describe, expect, mock, test } from "bun:test";

import {
  createMockProvider,
  textResponse,
} from "../../__tests__/helpers/mock-provider.js";
import { setConfig } from "../../__tests__/helpers/set-config.js";
import { waitFor } from "../../__tests__/helpers/wait-for.js";

setConfig("memory", { enabled: false });

import { Conversation } from "../../daemon/conversation.js";
import {
  deleteConversation,
  findConversation,
  setConversation,
} from "../../daemon/conversation-registry.js";
import {
  evictConversationsForReload,
  getOrCreateConversation,
} from "../../daemon/conversation-store.js";
import {
  attachmentExists,
  getAttachmentsForMessage,
  uploadAttachment,
} from "../../persistence/attachments-store.js";
import {
  createConversation,
  getMessages,
} from "../../persistence/conversation-crud.js";
import { initializeDb } from "../../persistence/db-init.js";
import type {
  StreamingTranscriber,
  SttStreamServerEvent,
} from "../../stt/types.js";
import {
  LiveVoiceSession,
  type LiveVoiceTurnStarter,
} from "../live-voice-session.js";
import type { LiveVoiceSessionFactoryContext } from "../live-voice-session-manager.js";
import {
  createLiveVoiceServerFrameSequencer,
  type LiveVoiceServerFrame,
  validateLiveVoiceClientFrame,
} from "../protocol.js";

await initializeDb();

const IMAGE_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk";

class MockStreamingTranscriber implements StreamingTranscriber {
  readonly providerId = "deepgram" as const;
  readonly boundaryId = "daemon-streaming" as const;
  private onEvent: ((event: SttStreamServerEvent) => void) | null = null;

  async start(onEvent: (event: SttStreamServerEvent) => void): Promise<void> {
    this.onEvent = onEvent;
  }

  sendAudio(): void {}

  stop(): void {
    this.onEvent?.({ type: "closed" });
  }
}

/** A real attachment row, so the arrival-time existence check has one to find. */
async function uploadFrame(): Promise<string> {
  const attachment = await uploadAttachment(
    "frame.png",
    "image/png",
    IMAGE_BASE64,
  );
  return attachment.id;
}

/**
 * A session bound to a live conversation, so a kept frame has somewhere real
 * to land. Returns a `dispose` that unregisters it.
 */
function createSessionHarness(
  title: string,
  options?: {
    startVoiceTurn?: LiveVoiceTurnStarter;
  },
) {
  const conversation = createConversation(title);
  const { provider } = createMockProvider([textResponse("")]);
  const activeConversation = new Conversation(
    conversation.id,
    provider,
    "system prompt",
    () => {},
    "/tmp",
    { maxTokens: 4096 },
  );
  activeConversation.setTrustContext({
    trustClass: "guardian",
    sourceChannel: "cadet",
  });
  setConversation(conversation.id, activeConversation);

  const sequencer = createLiveVoiceServerFrameSequencer();
  const frames: LiveVoiceServerFrame[] = [];
  const context: LiveVoiceSessionFactoryContext = {
    sessionId: "session-sight-frame",
    startFrame: {
      type: "start",
      conversationId: conversation.id,
      audio: { mimeType: "audio/pcm", sampleRate: 24_000, channels: 1 },
    },
    sendFrame: mock(async (payload) => {
      const frame = sequencer.next(payload);
      frames.push(frame);
      return frame;
    }),
  };

  const startVoiceTurn = mock(
    options?.startVoiceTurn ??
      (async () => ({
        turnId: "bridge-turn-1",
        abort: mock(() => {}),
      })),
  ) satisfies LiveVoiceTurnStarter;

  const session = new LiveVoiceSession(context, {
    resolveTranscriber: mock(async () => new MockStreamingTranscriber()),
    startVoiceTurn,
    createTurnId: () => "live-turn-1",
    emitMetrics: false,
  });

  return {
    activeConversation,
    conversationId: conversation.id,
    frames,
    session,
    startVoiceTurn,
    dispose: () => {
      deleteConversation(conversation.id);
      activeConversation.dispose();
    },
  };
}

describe("live-voice sight_frame frame", () => {
  test("accepts camera lifecycle start, frame, and end", () => {
    expect(
      validateLiveVoiceClientFrame({
        type: "sight_start",
        cameraEpoch: 7,
        source: "ambient",
      }),
    ).toEqual({
      ok: true,
      frame: { type: "sight_start", cameraEpoch: 7, source: "ambient" },
    });
    expect(
      validateLiveVoiceClientFrame({
        type: "sight_frame",
        attachmentId: "att-1",
        cameraEpoch: 7,
        source: "ambient",
      }),
    ).toEqual({
      ok: true,
      frame: {
        type: "sight_frame",
        attachmentId: "att-1",
        cameraEpoch: 7,
        source: "ambient",
      },
    });
    expect(
      validateLiveVoiceClientFrame({ type: "sight_end", cameraEpoch: 7 }),
    ).toEqual({
      ok: true,
      frame: { type: "sight_end", cameraEpoch: 7 },
    });
  });

  test("rejects invalid epochs, sources, and source without an epoch", () => {
    for (const frame of [
      { type: "sight_start", cameraEpoch: 0 },
      { type: "sight_start", cameraEpoch: 1.5 },
      { type: "sight_start", cameraEpoch: 1, source: "screen" },
      { type: "sight_end", cameraEpoch: Number.MAX_SAFE_INTEGER + 1 },
      { type: "sight_frame", attachmentId: "att-1", source: "live" },
    ]) {
      expect(validateLiveVoiceClientFrame(frame).ok).toBe(false);
    }
  });

  test("accepts a well-formed frame", () => {
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: "att-1",
    });
    expect(result).toEqual({
      ok: true,
      frame: { type: "sight_frame", attachmentId: "att-1" },
    });
  });

  test("rejects a missing attachmentId, naming the frame", () => {
    const result = validateLiveVoiceClientFrame({ type: "sight_frame" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("missing_required_field");
      expect(result.error.field).toBe("attachmentId");
      expect(result.error.frameType).toBe("sight_frame");
    }
  });

  test("rejects an empty attachmentId, distinctly from a missing one", () => {
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_field");
      expect(result.error.field).toBe("attachmentId");
      expect(result.error.frameType).toBe("sight_frame");
    }
  });

  test("rejects a null attachmentId", () => {
    // `attach_frame` reads null as an unpark. A keep has nothing staged to
    // give up, so null is simply malformed here.
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_field");
      expect(result.error.frameType).toBe("sight_frame");
    }
  });

  test("rejects a non-string attachmentId", () => {
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: 7,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_field");
      expect(result.error.frameType).toBe("sight_frame");
    }
  });

  test("carries the client's timing through as sent", () => {
    const timing = {
      reason: "forced",
      armToKeepMs: 40,
      keepToEncodedMs: 30,
      encodedToUploadedMs: 200,
      uploadedToSentMs: 0,
      bytes: 12345,
    };
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: "att-1",
      timing,
    });
    expect(result).toEqual({
      ok: true,
      frame: { type: "sight_frame", attachmentId: "att-1", timing },
    });
  });

  test("an ambient keep's timing has no arm", () => {
    const timing = {
      reason: "novel",
      keepToEncodedMs: 30,
      encodedToUploadedMs: 200,
      uploadedToSentMs: 12,
      bytes: 12345,
    };
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: "att-1",
      timing,
    });
    expect(result).toEqual({
      ok: true,
      frame: { type: "sight_frame", attachmentId: "att-1", timing },
    });
  });

  test("rejects a timing with a negative or fractional duration, naming the field", () => {
    for (const bad of [
      { keepToEncodedMs: -1 },
      { encodedToUploadedMs: 1.5 },
      { uploadedToSentMs: "0" },
      { armToKeepMs: -5 },
      { bytes: null },
      { reason: "" },
    ]) {
      const result = validateLiveVoiceClientFrame({
        type: "sight_frame",
        attachmentId: "att-1",
        timing: {
          reason: "novel",
          keepToEncodedMs: 30,
          encodedToUploadedMs: 200,
          uploadedToSentMs: 0,
          bytes: 1,
          ...bad,
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("invalid_field");
        expect(result.error.field).toBe("timing");
        expect(result.error.frameType).toBe("sight_frame");
      }
    }
  });

  test("rejects a timing that is not an object", () => {
    const result = validateLiveVoiceClientFrame({
      type: "sight_frame",
      attachmentId: "att-1",
      timing: "fast",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.field).toBe("timing");
    }
  });
});

describe("live-voice camera frames kept mid-call", () => {
  test("keeps one canonical conversation across reload and camera restarts", async () => {
    const harness = createSessionHarness("Sight frames across reload");
    try {
      await harness.session.start();
      await harness.session.handleClientFrame({
        type: "sight_start",
        cameraEpoch: 41,
        source: "live",
      });
      const firstAttachmentId = await uploadFrame();
      await harness.session.handleClientFrame({
        type: "sight_frame",
        attachmentId: firstAttachmentId,
        cameraEpoch: 41,
        source: "live",
      });
      await waitFor(() => getMessages(harness.conversationId).length === 1);

      evictConversationsForReload();
      await harness.session.handleClientFrame({
        type: "sight_end",
        cameraEpoch: 41,
      });

      expect(await getOrCreateConversation(harness.conversationId)).toBe(
        harness.activeConversation,
      );

      await harness.session.handleClientFrame({
        type: "sight_start",
        cameraEpoch: 42,
        source: "ambient",
      });
      const secondAttachmentId = await uploadFrame();
      await harness.session.handleClientFrame({
        type: "sight_frame",
        attachmentId: secondAttachmentId,
        cameraEpoch: 42,
        source: "ambient",
      });
      await waitFor(() => getMessages(harness.conversationId).length === 2);

      await harness.session.handleClientFrame({
        type: "text",
        text: "Describe the current view.",
      });
      await waitFor(() => harness.startVoiceTurn.mock.calls.length === 1);

      await harness.session.handleClientFrame({
        type: "sight_end",
        cameraEpoch: 42,
      });
      await harness.session.close("client_end");
      evictConversationsForReload();
      expect(findConversation(harness.conversationId)).toBeUndefined();
    } finally {
      harness.dispose();
    }
  });

  test("saves an admitted frame after stop while rejecting a frame delivered after stop", async () => {
    const harness = createSessionHarness("Sight admitted frame drain");
    const processing = harness.activeConversation.acquireProcessing();
    expect(processing).not.toBeNull();
    try {
      await harness.session.start();
      await harness.session.handleClientFrame({
        type: "sight_start",
        cameraEpoch: 61,
        source: "live",
      });
      const accepted = await uploadFrame();
      await harness.session.handleClientFrame({
        type: "sight_frame",
        attachmentId: accepted,
        cameraEpoch: 61,
        source: "live",
      });
      await harness.session.handleClientFrame({
        type: "sight_end",
        cameraEpoch: 61,
      });
      const late = await uploadFrame();
      await harness.session.handleClientFrame({
        type: "sight_frame",
        attachmentId: late,
        cameraEpoch: 61,
        source: "live",
      });
      expect(attachmentExists(late)).toBe(false);
      expect(getMessages(harness.conversationId)).toHaveLength(0);
      await harness.session.close("client_end");
      harness.activeConversation.releaseProcessing(processing!);
      await waitFor(
        () =>
          getMessages(harness.conversationId).length === 1 &&
          !harness.activeConversation.hasInFlightWork(),
      );
      const row = getMessages(harness.conversationId)[0]!;
      expect(getAttachmentsForMessage(row.id)).toHaveLength(1);
      expect(attachmentExists(accepted)).toBe(true);
      expect(
        harness.frames.filter((frame) => frame.type === "error"),
      ).toMatchObject([{ frameType: "sight_frame", attachmentId: late }]);
    } finally {
      harness.activeConversation.releaseProcessing(processing!);
      await harness.session.close("client_end");
      harness.dispose();
    }
  });
});
