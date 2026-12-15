import assert from "node:assert/strict";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import type { Conversation } from "../daemon/conversation.js";
import type { UserMessageAttachment } from "../daemon/message-types/shared.js";
import { ensureConversationExists } from "../persistence/conversation-crud.js";
import { initializeDb } from "../persistence/db-init.js";
import { setBroadcastOverrideForTesting } from "../runtime/assistant-event-hub.js";
import type { AssistantEvent } from "./index.js";
import {
  CardSurfaceDataSchema,
  DocumentPreviewSurfaceDataSchema,
  FileUploadSurfaceData,
  FileUploadSurfaceDataSchema,
  safeParseSurfaceData,
  SurfaceType,
} from "./surfaces.js";

beforeAll(async () => {
  await initializeDb();
  setBroadcastOverrideForTesting((msg: AssistantEvent) =>
    broadcastedMessages.push(msg),
  );
});

afterAll(() => {
  setBroadcastOverrideForTesting();
});

let broadcastedMessages: AssistantEvent[] = [];

// These surfaces are shown live and asserted through their client messages, so
// history holds nothing — the real store starts empty too.

const { createSurfaceMutex, handleSurfaceAction, surfaceProxyResolver } =
  await import("../daemon/conversation-surfaces.js");

function findSurfaceShow(events: AssistantEvent[]) {
  const show = events.find((message) => message.type === "ui_surface_show");
  assert(show, "Expected a surface show event");
  return show;
}

function findSurfaceComplete(surfaceId: string) {
  return broadcastedMessages.find(
    (
      message,
    ): message is Extract<AssistantEvent, { type: "ui_surface_complete" }> =>
      message.type === "ui_surface_complete" && message.surfaceId === surfaceId,
  );
}

interface ProcessMessageCall {
  content: string;
  attachments: UserMessageAttachment[];
  requestId?: string;
  activeSurfaceId?: string;
  displayContent?: string;
  sourceActorPrincipalId?: string;
}

function makeContext(sent: AssistantEvent[] = []): Conversation & {
  processMessageCalls: ProcessMessageCall[];
} {
  const processMessageCalls: ProcessMessageCall[] = [];
  return asConversation({
    conversationId: "conv-1",
    sendToClient: (msg: AssistantEvent) => sent.push(msg),
    emit: (msg: AssistantEvent) => sent.push(msg),
    pendingSurfaceActions: new Map<string, { surfaceType: SurfaceType }>(),
    lastSurfaceAction: new Map<
      string,
      { actionId: string; data?: Record<string, unknown> }
    >(),
    surfaceState: new Map(),
    surfaceUndoStacks: new Map<string, string[]>(),
    accumulatedSurfaceState: new Map<string, Record<string, unknown>>(),
    surfaceActionRequestIds: new Set<string>(),
    currentTurnSurfaces: [],
    isProcessing: () => false,
    enqueueMessage: () => ({ queued: false, requestId: "req-1" }),
    getQueueDepth: () => 0,
    processMessage: async (options) => {
      processMessageCalls.push({
        content: options.content,
        attachments: options.attachments,
        requestId: options.requestId,
        activeSurfaceId: options.activeSurfaceId,
        displayContent: options.displayContent,
        sourceActorPrincipalId: options.sourceActorPrincipalId,
      });
      return "msg-1";
    },
    withSurface: createSurfaceMutex(),
    processMessageCalls,
  });
}

describe("surface action delivery to assistant", () => {
  beforeEach(() => {
    // The completion path reads/writes the REAL store; keep the row present
    // (real rows persist across tests — idempotent reseed).
    ensureConversationExists("conv-1", "cadet");
    broadcastedMessages = [];
  });

  test("table action button click triggers processMessage with action content", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    // Step 1: Show a table surface with actions
    const showResult = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "table",
      title: "Newsletters",
      data: {
        columns: [
          { id: "sender", label: "Sender" },
          { id: "count", label: "Count" },
        ],
        rows: [
          { id: "row-1", cells: { sender: "Newsletter A", count: "5" } },
          { id: "row-2", cells: { sender: "Newsletter B", count: "3" } },
        ],
        selectionMode: "multiple",
      },
      actions: [
        { id: "archive", label: "Archive", style: "primary" },
        { id: "unsubscribe", label: "Unsubscribe", style: "destructive" },
      ],
    });

    expect(showResult.isError).toBe(false);
    expect(showResult.yieldToUser).toBe(true);

    // Verify surface was shown and pending action was registered
    const showMessage = findSurfaceShow(sent);
    expect(showMessage).toBeDefined();
    const surfaceId = showMessage.surfaceId;
    expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(true);
    expect(ctx.surfaceState.has(surfaceId)).toBe(true);

    // Step 2: Simulate user clicking "Archive" with selected rows
    const actionData = {
      selectedIds: ["row-1", "row-2"],
    };

    await handleSurfaceAction(ctx, surfaceId, "archive", actionData);

    // Step 3: Verify processMessage was called
    expect(ctx.processMessageCalls.length).toBe(1);
    const call = ctx.processMessageCalls[0];
    expect(call.content).toContain("[User action on table surface:");
    expect(call.content).toContain("archive");
    expect(call.content).toContain("selectedIds");
    expect(call.content).toContain("row-1");
    expect(call.content).toContain("row-2");
    expect(call.activeSurfaceId).toBe(surfaceId);
    expect(call.requestId).toBeDefined();

    // Verify pending action was cleared
    expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(false);

    // Verify the requestId was tracked as a surface action
    expect(ctx.surfaceActionRequestIds.size).toBe(1);
  });

  test("idle pending follow-up path threads submitter principal into processMessage", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "table",
      title: "Items",
      data: {
        columns: [{ id: "name", label: "Name" }],
        rows: [{ id: "r1", cells: { name: "Item 1" } }],
      },
      actions: [{ id: "archive", label: "Archive" }],
    });

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;

    await handleSurfaceAction(
      ctx,
      surfaceId,
      "archive",
      { selectedIds: ["r1"] },
      "principal-committer",
    );

    expect(ctx.processMessageCalls.length).toBe(1);
    expect(ctx.processMessageCalls[0].sourceActorPrincipalId).toBe(
      "principal-committer",
    );
  });

  test("idle history-restored path threads submitter principal into processMessage", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    // History-restored surface: surfaceState exists, pendingSurfaceActions
    // does not — exercises the immediate (idle) fallthrough.
    ctx.surfaceState.set("hist-surface-p", {
      surfaceType: "table",
      data: {
        columns: [{ id: "col", label: "Col" }],
        rows: [],
      },
      title: "History Table",
      actions: [{ id: "delete", label: "Delete" }],
    });

    await handleSurfaceAction(
      ctx,
      "hist-surface-p",
      "delete",
      { selectedIds: ["row-1"] },
      "principal-committer",
    );

    expect(ctx.processMessageCalls.length).toBe(1);
    expect(ctx.processMessageCalls[0].sourceActorPrincipalId).toBe(
      "principal-committer",
    );
  });

  test("table action without selection data still triggers processMessage", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    // Show table surface
    await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "table",
      title: "Emails",
      data: {
        columns: [{ id: "subject", label: "Subject" }],
        rows: [{ id: "r1", cells: { subject: "Hello" } }],
      },
      actions: [{ id: "archive", label: "Archive" }],
    });

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;

    // Click action WITHOUT selection data (data is undefined)
    await handleSurfaceAction(ctx, surfaceId, "archive", undefined);

    // processMessage must still be called
    expect(ctx.processMessageCalls.length).toBe(1);
    expect(ctx.processMessageCalls[0].content).toContain(
      "[User action on table surface:",
    );
  });

  test("history-restored relay action uses stored prompt data and can complete the surface", async () => {
    const ctx = makeContext();
    const surfaceId = "max-token-surface";
    ctx.surfaceState.set(surfaceId, {
      surfaceType: "card",
      data: {
        title: "Response limit reached",
        body: "Continue from where the assistant stopped.",
      },
      actions: [
        {
          id: "relay_prompt",
          label: "Continue",
          style: "primary",
          data: {
            prompt: "Continue from where you stopped.",
            _completeSurface: true,
            _completionSummary: "Continue",
          },
        },
      ],
    });

    await handleSurfaceAction(ctx, surfaceId, "relay_prompt");

    expect(ctx.processMessageCalls).toHaveLength(1);
    expect(ctx.processMessageCalls[0]!.content).toBe(
      "Continue from where you stopped.",
    );
    expect(
      broadcastedMessages.some(
        (msg) =>
          msg.type === "ui_surface_complete" &&
          msg.surfaceId === surfaceId &&
          msg.summary === "Continue",
      ),
    ).toBe(true);
    expect(
      broadcastedMessages.some(
        (msg) =>
          msg.type === "user_message_echo" &&
          msg.text === "Continue from where you stopped.",
      ),
    ).toBe(true);
  });

  test("action on history-restored surface (no pending) still processes", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    // Simulate a history-restored surface: surfaceState exists, but
    // pendingSurfaceActions does NOT have an entry.
    ctx.surfaceState.set("hist-surface-1", {
      surfaceType: "table",
      data: {
        columns: [{ id: "col", label: "Col" }],
        rows: [],
      },
      title: "History Table",
      actions: [{ id: "delete", label: "Delete" }],
    });

    // Click the action — should go through the history-restored path
    await handleSurfaceAction(ctx, "hist-surface-1", "delete", {
      selectedIds: ["row-1"],
    });

    // processMessage should still be called
    expect(ctx.processMessageCalls.length).toBe(1);
    expect(ctx.processMessageCalls[0].content).toContain(
      "[User action on app:",
    );
  });

  test("confirmation surface broadcasts ui_surface_complete on action", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const showResult = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "confirmation",
      title: "Delete files?",
      data: {
        message: "This will permanently delete 3 files.",
        confirmLabel: "Delete",
        cancelLabel: "Keep",
      },
    });

    expect(showResult.isError).toBe(false);
    expect(showResult.yieldToUser).toBe(true);

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;
    expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(true);

    await handleSurfaceAction(ctx, surfaceId, "confirm", {});

    const completeMsg = findSurfaceComplete(surfaceId);
    expect(completeMsg).toBeDefined();
    expect(completeMsg?.conversationId).toBe("conv-1");
    expect(completeMsg?.summary).toContain("Delete");
  });

  test("file_upload surface broadcasts ui_surface_complete on action", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const showResult = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "file_upload",
      title: "Upload documents",
      data: { accept: ".pdf,.docx", maxFiles: 5 },
    });

    expect(showResult.isError).toBe(false);
    expect(showResult.yieldToUser).toBe(true);

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;
    expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(true);

    await handleSurfaceAction(ctx, surfaceId, "submit", {
      files: [
        {
          filename: "doc.pdf",
          mimeType: "application/pdf",
          data: "base64encodedcontent",
        },
      ],
    });

    const completeMsg = findSurfaceComplete(surfaceId);
    expect(completeMsg).toBeDefined();
    expect(completeMsg?.conversationId).toBe("conv-1");
  });

  test("file_upload completion event does not include base64 file blobs", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "file_upload",
      title: "Upload",
      data: { accept: "*" },
    });

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;

    const largeBase64 = "A".repeat(10_000);
    await handleSurfaceAction(ctx, surfaceId, "submit", {
      files: [
        {
          filename: "big.pdf",
          mimeType: "application/pdf",
          data: largeBase64,
        },
      ],
    });

    const completeMsg = findSurfaceComplete(surfaceId);
    expect(completeMsg).toBeDefined();

    const submittedData = completeMsg?.submittedData;
    // The files array with base64 blobs should be stripped from the
    // completion event — only the sanitized payload (without files) is sent.
    expect(submittedData?.files).toBeUndefined();
    // The raw base64 content should not appear anywhere in the event
    expect(JSON.stringify(completeMsg)).not.toContain(largeBase64);
  });

  test("choice surface broadcasts ui_surface_complete on action", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const showResult = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "choice",
      title: "Pick an outcome",
      data: {
        options: [
          { id: "inbox", title: "Clean up my inbox" },
          { id: "calendar", title: "Plan my week" },
        ],
      },
    });

    expect(showResult.isError).toBe(false);
    expect(showResult.yieldToUser).toBe(true);

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;
    expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(true);

    await handleSurfaceAction(ctx, surfaceId, "inbox", {
      choiceId: "inbox",
      choiceTitle: "Clean up my inbox",
      selectedIds: ["inbox"],
      selectedTitles: ["Clean up my inbox"],
    });

    const completeMsg = findSurfaceComplete(surfaceId);
    expect(completeMsg).toBeDefined();
    expect(completeMsg?.conversationId).toBe("conv-1");
    expect(completeMsg?.summary).toBe('User chose: "Clean up my inbox"');
    expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(false);
  });

  test("table surface does NOT broadcast ui_surface_complete (not one-shot)", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "table",
      title: "Items",
      data: {
        columns: [{ id: "name", label: "Name" }],
        rows: [{ id: "r1", cells: { name: "Item 1" } }],
      },
      actions: [{ id: "select", label: "Select" }],
    });

    const showMessage = findSurfaceShow(sent);
    const surfaceId = showMessage.surfaceId;

    broadcastedMessages = [];
    await handleSurfaceAction(ctx, surfaceId, "select", {
      selectedIds: ["r1"],
    });

    const completeMsg = broadcastedMessages.find(
      (m) => m.type === "ui_surface_complete",
    );
    expect(completeMsg).toBeUndefined();
  });
});

// The wire keeps surface `data` opaque and the stream drops events that fail to
// parse, so the canonical card schema must never reject a real payload: every
// field is optional and unknown keys are stripped. The daemon's `ui_show`
// normalizer parses against this schema and logs the stripped keys — that is
// how unsupported shapes are surfaced rather than silently swallowed.
describe("CardSurfaceDataSchema", () => {
  test("parses an empty object", () => {
    expect(CardSurfaceDataSchema.safeParse({}).success).toBe(true);
  });

  test("parses a title-less card and strips unknown keys", () => {
    const parsed = CardSurfaceDataSchema.safeParse({
      body: "hi",
      surfaceWidgetHint: "ignored",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data).toEqual({ body: "hi" });
    }
  });

  test("a body-less, title-only card is still valid (renders its title)", () => {
    expect(CardSurfaceDataSchema.safeParse({ title: "Heads up" }).success).toBe(
      true,
    );
  });

  test("coerces primitive metadata values to strings", () => {
    const parsed = CardSurfaceDataSchema.safeParse({
      metadata: [
        { label: "Docs", value: 12 },
        { label: "Passed", value: true },
        { label: "Status", value: "OK" },
      ],
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.metadata).toEqual([
        { label: "Docs", value: "12" },
        { label: "Passed", value: "true" },
        { label: "Status", value: "OK" },
      ]);
    }
  });

  test("the schema's keys define what the normalizer supports", () => {
    expect(Object.keys(CardSurfaceDataSchema.shape).sort()).toEqual([
      "body",
      "metadata",
      "subtitle",
      "template",
      "templateData",
      "title",
    ]);
  });
});

describe("safeParseSurfaceData", () => {
  test("parses a known surface type through its canonical schema", () => {
    expect(safeParseSurfaceData("copy_block", { text: "hello" })).toEqual({
      text: "hello",
    });
  });

  test("returns undefined (never throws) for an out-of-enum surface type", () => {
    const unknownType = "future_widget";
    expect(() =>
      safeParseSurfaceData(unknownType, { any: "data" }),
    ).not.toThrow();
    expect(safeParseSurfaceData(unknownType, { any: "data" })).toBeUndefined();
  });
});

describe("DocumentPreviewSurfaceDataSchema", () => {
  test("models the content/mimeType the client renderer reads", () => {
    const parsed = DocumentPreviewSurfaceDataSchema.parse({
      title: "Notes",
      surfaceId: "doc-real",
      subtitle: "Document",
      content: "# Heading\n\nbody",
      mimeType: "text/markdown",
    });

    expect(parsed).toEqual({
      title: "Notes",
      surfaceId: "doc-real",
      subtitle: "Document",
      content: "# Heading\n\nbody",
      mimeType: "text/markdown",
    });
  });

  test("content/mimeType are optional (a bare preview still parses)", () => {
    const parsed = DocumentPreviewSurfaceDataSchema.parse({
      title: "Notes",
      surfaceId: "doc-real",
    });

    expect(parsed.content).toBeUndefined();
    expect(parsed.mimeType).toBeUndefined();
  });
});

describe("FileUploadSurfaceData shape", () => {
  test("accepts an object with prompt, acceptedTypes, and maxFiles", () => {
    const data: FileUploadSurfaceData = {
      prompt: "Please share the design file",
      acceptedTypes: ["image/*", "application/pdf"],
      maxFiles: 3,
    };

    expect(data.prompt).toBe("Please share the design file");
    expect(data.acceptedTypes).toEqual(["image/*", "application/pdf"]);
    expect(data.maxFiles).toBe(3);
  });

  test("acceptedTypes and maxFiles are optional", () => {
    const data: FileUploadSurfaceData = {
      prompt: "Upload a file",
    };

    expect(data.prompt).toBe("Upload a file");
    expect(data.acceptedTypes).toBeUndefined();
    expect(data.maxFiles).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// FileUploadSurfaceDataSchema coercion
// ---------------------------------------------------------------------------
//
// `acceptedTypes` is contractually a string[], but the model frequently emits a
// comma-joined string or a bare string. The renderer calls `.join`/`.some` on
// it, so the schema coerces every shape to the array contract.

describe("FileUploadSurfaceDataSchema coercion", () => {
  test("passes a well-formed payload through unchanged", () => {
    expect(
      FileUploadSurfaceDataSchema.parse({
        prompt: "Share the receipt PDF",
        acceptedTypes: ["image/*", "application/pdf"],
        maxFiles: 3,
      }),
    ).toEqual({
      prompt: "Share the receipt PDF",
      acceptedTypes: ["image/*", "application/pdf"],
      maxFiles: 3,
    });
  });

  test("coerces a comma-joined acceptedTypes string into an array", () => {
    expect(
      FileUploadSurfaceDataSchema.parse({
        prompt: "p",
        acceptedTypes: "image/*, application/pdf",
      }).acceptedTypes,
    ).toEqual(["image/*", "application/pdf"]);
  });

  test("wraps a single acceptedTypes string into a one-element array", () => {
    expect(
      FileUploadSurfaceDataSchema.parse({ acceptedTypes: "application/pdf" })
        .acceptedTypes,
    ).toEqual(["application/pdf"]);
  });

  test("the parsed acceptedTypes always supports .join", () => {
    const parsed = FileUploadSurfaceDataSchema.parse({
      acceptedTypes: "image/*,application/pdf",
    });
    // `.join` is the call the renderer makes on `acceptedTypes`.
    expect(parsed.acceptedTypes?.join(",")).toBe("image/*,application/pdf");
  });

  test("drops blanks and non-string entries from an array", () => {
    expect(
      FileUploadSurfaceDataSchema.parse({
        acceptedTypes: [" application/pdf ", "", null, 42, {}],
      }).acceptedTypes,
    ).toEqual(["application/pdf", "42"]);
  });

  test("treats a non-string, non-array acceptedTypes as absent", () => {
    expect(
      FileUploadSurfaceDataSchema.parse({ acceptedTypes: { pdf: true } })
        .acceptedTypes,
    ).toBeUndefined();
    expect(
      FileUploadSurfaceDataSchema.parse({ acceptedTypes: null }).acceptedTypes,
    ).toBeUndefined();
  });

  test("coerces numeric-string maxFiles and drops invalid numbers", () => {
    const parsed = FileUploadSurfaceDataSchema.parse({
      maxFiles: "2",
      maxSizeBytes: "not-a-number",
    });
    expect(parsed.maxFiles).toBe(2);
    expect(parsed.maxSizeBytes).toBeUndefined();
  });

  test("never rejects a fully malformed payload", () => {
    expect(
      FileUploadSurfaceDataSchema.safeParse({
        prompt: 5,
        acceptedTypes: 99,
        maxFiles: -1,
      }).success,
    ).toBe(true);
  });
});
