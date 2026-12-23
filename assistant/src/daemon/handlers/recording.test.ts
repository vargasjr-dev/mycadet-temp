import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { eq } from "drizzle-orm";

import { getDb } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import {
  attachments,
  conversations,
  messages,
} from "../../persistence/schema/conversations.js";
import { setBroadcastOverrideForTesting } from "../../runtime/assistant-event-hub.js";
import type { RecordingStatus } from "../message-types/computer-use.js";
import {
  __resetRecordingState,
  handleRecordingStart,
  handleRecordingStatusCore,
  handleRecordingStop,
} from "./recording.js";

await initializeDb();
const home = process.env.HOME;
let recordingsDir: string;
let tempHome: string;
beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "recording-test-"));
  process.env.HOME = tempHome;
  recordingsDir = join(
    process.env.HOME,
    "Library/Application Support/mycadet/recordings",
  );
  mkdirSync(recordingsDir, { recursive: true });
  __resetRecordingState();
});
afterEach(() => {
  if (home === undefined) {
    delete process.env.HOME;
  } else {
    process.env.HOME = home;
  }
  rmSync(tempHome, { recursive: true, force: true });
  getDb().delete(attachments).run();
});
afterAll(() => setBroadcastOverrideForTesting());
function createRecording(filename: string, size: number) {
  const path = join(recordingsDir, filename);
  writeFileSync(path, Buffer.alloc(size));
  return path;
}
function seedConversation(id: string) {
  getDb()
    .insert(conversations)
    .values({ id, createdAt: 1, updatedAt: 1 })
    .run();
  return id;
}
function storedMessages(id: string) {
  return getDb()
    .select()
    .from(messages)
    .where(eq(messages.conversationId, id))
    .all();
}
function storedAttachments() {
  return getDb().select().from(attachments).all();
}
// Capture broadcastMessage calls
const broadcastedMessages: Array<{ type: string; [k: string]: unknown }> = [];
setBroadcastOverrideForTesting((msg) => {
  broadcastedMessages.push(msg);
});

// ─── Test helpers ───────────────────────────────────────────────────────────

function createSent(): Array<{ type: string; [k: string]: unknown }> {
  broadcastedMessages.length = 0;
  return broadcastedMessages;
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("handleRecordingStart", () => {
  test("sends recording_start event and returns a UUID", () => {
    const sent = createSent();
    const conversationId = "conv-1";

    const recordingId = handleRecordingStart(conversationId, undefined);

    expect(recordingId).not.toBeNull();
    // UUID v4 format
    expect(recordingId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("recording_start");
    expect(sent[0].recordingId).toBe(recordingId);
    expect(sent[0].attachToConversationId).toBe(conversationId);
  });

  test("passes recording options through", () => {
    const sent = createSent();
    const options = { captureScope: "window" as const, includeAudio: true };

    handleRecordingStart("conv-2", options);

    expect(sent[0].options).toEqual(options);
  });

  test("returns null when recording already active and sends no messages", () => {
    const sent = createSent();

    const id1 = handleRecordingStart("conv-3", undefined);
    expect(id1).toBeTruthy();

    const id2 = handleRecordingStart("conv-3", undefined);

    // Should return null (callers handle messaging)
    expect(id2).toBeNull();
    // Only the first call sends recording_start — the duplicate sends nothing
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("recording_start");
    expect(sent[0].recordingId).toBe(id1);
  });

  test("returns null when a different conversation already has an active recording (global guard)", () => {
    const sent = createSent();

    const id1 = handleRecordingStart("conv-global-a", undefined);
    expect(id1).toBeTruthy();

    // A second start from a different conversation should be rejected
    const id2 = handleRecordingStart("conv-global-b", undefined);
    expect(id2).toBeNull();

    // Only the first call sends recording_start
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("recording_start");
    expect(sent[0].recordingId).toBe(id1);
  });
});

describe("handleRecordingStop", () => {
  test("sends recording_stop for an active recording", () => {
    const sent = createSent();
    const conversationId = "conv-stop-1";

    // Start a recording first
    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0; // Clear the start message

    const result = handleRecordingStop(conversationId);

    expect(result).toBe(recordingId!);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("recording_stop");
    expect(sent[0].recordingId).toBe(recordingId!);
  });

  test("returns undefined when no active recording exists", () => {
    createSent();

    const result = handleRecordingStop("conv-no-recording");

    expect(result).toBeUndefined();
  });

  test("resolves to globally active recording from a different conversation", () => {
    const sent = createSent();
    const convA = "conv-owner";
    const convB = "conv-stopper";

    // Bind socket to conv-A (the owning conversation)

    // Start a recording on conv-A
    const recordingId = handleRecordingStart(convA, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    // Stop from conv-B — should resolve to the globally active recording on conv-A
    const result = handleRecordingStop(convB);

    expect(result).toBe(recordingId!);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("recording_stop");
    expect(sent[0].recordingId).toBe(recordingId!);
  });

  test("returns recordingId when stopped via broadcast", () => {
    createSent();
    const conversationId = "conv-broadcast-stop";

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();

    const result = handleRecordingStop(conversationId);

    // Broadcast-based stop always returns the recordingId
    expect(result).toBe(recordingId!);
  });
});

describe("handleRecordingStatusCore", () => {
  test("handles started status without errors", async () => {
    createSent();
    const conversationId = seedConversation("conv-status-1");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "started",
    };

    // Should not throw
    await handleRecordingStatusCore(statusMsg);
  });

  test("handles stopped status with file — creates attachment and notifies client", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-stopped");

    // Bind socket

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    // Even with an existing assistant message, a NEW one should be created
    getDb()
      .insert(messages)
      .values({
        conversationId,
        createdAt: 1,
        id: "existing-msg",
        role: "assistant",
        content: "Hello",
      })
      .run();

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "stopped",
      filePath: createRecording("recording.mov", 1024),
      durationMs: 5000,
    };

    await handleRecordingStatusCore(statusMsg);

    // Should have sent assistant_text_delta and message_complete
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    const completes = sent.filter((m) => m.type === "message_complete");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(completes.length).toBeGreaterThanOrEqual(1);

    // The message_complete should include attachment info
    const completeMsg = completes[0];
    expect(completeMsg.conversationId).toBe(conversationId);

    // Attachment should have been created
    expect(storedAttachments().length).toBe(1);
    expect(storedAttachments()[0].mimeType).toBe("video/quicktime");
    expect(storedAttachments()[0].sizeBytes).toBe(1024);

    // A new assistant message should have been created (not reuse existing-msg)
    const createdMsg = storedMessages(conversationId).find(
      (m) => m.id !== "existing-msg" && m.role === "assistant",
    );
    expect(createdMsg).toBeTruthy();
  });

  test("handles stopped status and creates assistant message when none exists", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-no-msg");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    // No existing messages, handler should create one

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "stopped",
      filePath: createRecording("recording.mp4", 1024),
      durationMs: 3000,
    };

    await handleRecordingStatusCore(statusMsg);

    // An assistant message should have been created via addMessage
    expect(storedMessages(conversationId).length).toBeGreaterThanOrEqual(1);
    const createdMsg = storedMessages(conversationId).find(
      (m) => m.role === "assistant",
    );
    expect(createdMsg).toBeTruthy();
  });

  test("handles stopped status when file does not exist — notifies client", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-no-file");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "stopped",
      filePath: `${recordingsDir}/nonexistent.mov`,
      durationMs: 1000,
    };

    // Should not throw — the handler logs the error and notifies the client
    await handleRecordingStatusCore(statusMsg);

    // No attachment should have been created
    expect(storedAttachments().length).toBe(0);

    // Client should be notified that the recording failed to save
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain("Recording failed to save");

    const completes = sent.filter((m) => m.type === "message_complete");
    expect(completes.length).toBeGreaterThanOrEqual(1);
    expect(completes[0].conversationId).toBe(conversationId);
  });

  test("handles stopped status with zero-length file — treated as failure", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-zero-file");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "stopped",
      filePath: createRecording("recording-empty.mov", 0),
      durationMs: 2000,
    };

    await handleRecordingStatusCore(statusMsg);

    // No attachment should have been created for a zero-length file
    expect(storedAttachments().length).toBe(0);

    // Client should be told the recording failed to save
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain("Recording failed to save");

    // Should NOT contain the success message
    const hasSuccessMessage = textDeltas.some(
      (m) =>
        typeof m.text === "string" && m.text.includes("recording complete"),
    );
    expect(hasSuccessMessage).toBe(false);

    const completes = sent.filter((m) => m.type === "message_complete");
    expect(completes.length).toBeGreaterThanOrEqual(1);
    expect(completes[0].conversationId).toBe(conversationId);
  });

  test("successful finalization — attachment created and success message sent", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-success");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "stopped",
      filePath: createRecording("recording-good.mov", 4096),
      durationMs: 5000,
    };

    await handleRecordingStatusCore(statusMsg);

    // Attachment should have been created
    expect(storedAttachments().length).toBe(1);
    expect(storedAttachments()[0].sizeBytes).toBe(4096);

    // Success message should be present
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain("Screen recording complete");

    // Should NOT contain failure message
    const hasFailureMessage = textDeltas.some(
      (m) => typeof m.text === "string" && m.text.includes("Recording failed"),
    );
    expect(hasFailureMessage).toBe(false);
  });

  test("rejects file path outside allowed directory", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-outside-dir");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "stopped",
      filePath: "/tmp/evil.mov",
      durationMs: 5000,
    };

    await handleRecordingStatusCore(statusMsg);

    // No attachment should have been created — path is outside allowlist
    expect(storedAttachments().length).toBe(0);

    // Client should be told the recording is unavailable
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain(
      "Recording file is unavailable or expired",
    );

    const completes = sent.filter((m) => m.type === "message_complete");
    expect(completes.length).toBeGreaterThanOrEqual(1);
    expect(completes[0].conversationId).toBe(conversationId);
  });

  test("failed finalization — failure status sent and no success message", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-fail-final");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    // Client reports failure (writer finalization error)
    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "failed",
      error: "Video writer finished with non-completed status 3",
    };

    await handleRecordingStatusCore(statusMsg);

    // No attachment should have been created
    expect(storedAttachments().length).toBe(0);

    // Should send failure message, not success
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain("Recording failed");

    // Should NOT contain the success message
    const hasSuccessMessage = textDeltas.some(
      (m) =>
        typeof m.text === "string" && m.text.includes("recording complete"),
    );
    expect(hasSuccessMessage).toBe(false);
  });

  test("handles failed status and notifies client", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-failed");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "failed",
      error: "Permission denied",
    };

    await handleRecordingStatusCore(statusMsg);

    // Should send error notification
    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain("Recording failed");
    expect(textDeltas[0].text).toContain("Permission denied");

    const completes = sent.filter((m) => m.type === "message_complete");
    expect(completes.length).toBeGreaterThanOrEqual(1);
  });

  test("handles failed status with no error message", async () => {
    const sent = createSent();
    const conversationId = seedConversation("conv-status-failed-no-err");

    const recordingId = handleRecordingStart(conversationId, undefined);
    expect(recordingId).not.toBeNull();
    sent.length = 0;

    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: recordingId!,
      status: "failed",
    };

    await handleRecordingStatusCore(statusMsg);

    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
    expect(textDeltas[0].text).toContain("unknown error");
  });

  test("handles status with attachToConversationId fallback", async () => {
    const sent = createSent();
    const conversationId = "conv-fallback";

    // Send a recording_status directly with attachToConversationId
    // without having started a recording through handleRecordingStart
    const statusMsg: RecordingStatus = {
      type: "recording_status",
      conversationId: "unknown-recording-id",
      status: "failed",
      error: "Something went wrong",
      attachToConversationId: conversationId,
    };

    // Should not throw — uses attachToConversationId as fallback
    await handleRecordingStatusCore(statusMsg);

    const textDeltas = sent.filter((m) => m.type === "assistant_text_delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(1);
  });
});
