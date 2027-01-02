import assert from "node:assert/strict";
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

import pino from "pino";
import { z } from "zod";

import {
  clearHubClients,
  registerHubClient,
} from "../__tests__/helpers/hub-clients.js";
import { jsonObjectSchema } from "../__tests__/helpers/json-object-schema.js";
import { mockAuthContext } from "../__tests__/helpers/mock-actor-context.js";
import {
  createMockProvider,
  textResponse,
} from "../__tests__/helpers/mock-provider.js";
import { seedApp } from "../__tests__/helpers/seed-app.js";
import { OpenConversationEventSchema } from "../api/events/open-conversation.js";
import type { UISurfaceCompleteEvent } from "../api/events/ui-surface-complete.js";
import { UISurfaceUpdateEvent } from "../api/events/ui-surface-update.js";
import type { AssistantEvent, AssistantEventEnvelope } from "../api/index.js";
import {
  CardSurfaceData,
  ChoiceSurfaceDataSchema,
  DynamicPagePreviewSchema,
  ListSurfaceData,
  SurfaceType,
  TableColumn,
  TableRow,
  TableSurfaceData,
} from "../api/surfaces.js";
import { dispatchDesktopAction } from "../clients/desktop.js";
import { POINT_AT_PROXY_TOOL } from "../clients/target.js";
import {
  addMessage,
  ensureConversationExists,
  getMessageById,
  reserveMessage,
} from "../persistence/conversation-crud.js";
import { initializeDb } from "../persistence/db-init.js";
import { contentBlockArraySchema } from "../providers/content-block-schema.js";
import type { ContentBlock } from "../providers/types.js";
import { setHubPublishOverrideForTesting } from "../runtime/assistant-event-hub.js";
import {
  assistantEventHub,
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../runtime/assistant-event-hub.js";
import { InteractiveUiResult } from "../runtime/interactive-ui-types.js";
import { getObjectProperty } from "../util/object.js";
import type { Conversation } from "./conversation.js";
import type {
  EventHandlerDeps,
  EventHandlerState,
} from "./conversation-agent-loop-handlers.js";
import {
  buildPersistedAssistantContent,
  createEventHandlerState,
  handleToolResult,
} from "./conversation-agent-loop-handlers.js";
import type { SurfaceShowPair } from "./conversation-surface-state.js";
import { restoreSurfaceStateEntry } from "./conversation-surface-state.js";
import { HostCuProxy } from "./host-cu-proxy.js";
import { UiSurfaceShow } from "./message-types/surfaces.js";
import type { TrustContext } from "./trust-context-types.js";

// The surface module captures its logger on import. Observe queue rejections
// without replacing logging for the host proxy or other dependencies.
let loggedWarnings: Array<{ fields: unknown; msg: string }> = [];
const logger = await import("../util/logger.js");
const realGetLogger = logger.getLogger;
const surfaceLogger = pino({ enabled: false });
surfaceLogger.warn = (fields: unknown, msg?: string) => {
  if (msg) {
    loggedWarnings.push({ fields, msg });
  }
};
const loggerSpy = spyOn(logger, "getLogger").mockImplementation((name) =>
  name === "conversation-surfaces" ? surfaceLogger : realGetLogger(name),
);
const crudModule = await import("../persistence/conversation-crud.js");
const { asConversation, mockChannelCapabilities } =
  await import("../__tests__/helpers/mock-conversation.js");
const {
  buildAppOpenPreview,
  buildCompletionSummary,
  buildDeselectionDescription,
  canShowInteractiveUi,
  cancelPendingSurfaceDataPersists,
  cleanupStandaloneSurface,
  completeSurfaceAndNotify,
  createSurfaceMutex,
  describeTableRow,
  findPersistedSurfaceInfo,
  flushPendingSurfaceDataPersists,
  flushSurfaceDataPersist,
  formatDeselectionList,
  handleSurfaceAction,
  markSurfaceCompleted,
  scheduleSurfaceDataPersist,
  settleRunningTaskProgressSurfaces,
  showStandaloneSurface,
  surfaceProxyResolver,
} = await import("./conversation-surfaces.js");
loggerSpy.mockRestore();
const processMessage = await import("./process-message.js");
const conversationStore = await import("./conversation-store.js");
const keyStore = await import("../persistence/conversation-key-store.js");

interface ContextOptions {
  hasNoClient?: boolean;
  channelCapabilities?: { channel: string; supportsDynamicUi: boolean };
}

function makeContext(
  sent: AssistantEvent[] = [],
  options: ContextOptions = {},
): Conversation {
  return asConversation({
    conversationId: "session-1",
    hasNoClient: options.hasNoClient,
    channelCapabilities:
      options.channelCapabilities &&
      mockChannelCapabilities(options.channelCapabilities),
    emit: (msg) => sent.push(msg),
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
    processMessage: async () => "ok",
    withSurface: createSurfaceMutex(),
  });
}

describe("app_open render-capability gate", () => {
  test("returns an error without broadcasting on a clientless turn", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent, { hasNoClient: true });

    const result = await surfaceProxyResolver(ctx, "app_open", {
      app_id: "app-1",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toContain("connected client");
    expect(sent).toHaveLength(0);
  });

  test("returns an error on a channel without dynamic UI (e.g. Slack)", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent, {
      channelCapabilities: { channel: "slack", supportsDynamicUi: false },
    });

    const result = await surfaceProxyResolver(ctx, "app_open", {
      app_id: "app-1",
    });

    expect(result.isError).toBe(true);
    expect(sent).toHaveLength(0);
  });
});

describe("buildAppOpenPreview — app-name default vs supplied preview", () => {
  const dflt = { title: "My App", subtitle: "An app that does things" };
  // Inputs are passed through the same schema the app_open path uses, so these
  // exercise the real parse → merge flow (the parse fills `title: ""` for an
  // omitted title, which the merge must not let clobber the app name).
  const parse = (raw: Record<string, unknown>) =>
    DynamicPagePreviewSchema.parse(raw);

  test("no preview keeps the app name and description", () => {
    expect(buildAppOpenPreview(dflt, undefined, null)).toEqual({
      title: "My App",
      subtitle: "An app that does things",
    });
  });

  test("a supplied non-empty title wins over the default", () => {
    const preview = parse({ title: "Custom Title", subtitle: "Custom sub" });
    expect(buildAppOpenPreview(dflt, preview, null)).toMatchObject({
      title: "Custom Title",
      subtitle: "Custom sub",
    });
  });

  test("a preview that omits the title falls back to the app name (not blank)", () => {
    // Parsing `{ subtitle }` yields `title: ""` via `z.string().catch("")`.
    const preview = parse({ subtitle: "Only a subtitle" });
    expect(preview.title).toBe(""); // precondition: the parse fills it blank
    const merged = buildAppOpenPreview(dflt, preview, null);
    expect(merged.title).toBe("My App");
    expect(merged.subtitle).toBe("Only a subtitle");
  });

  test("an explicit empty-string title falls back to the app name", () => {
    const preview = parse({ title: "" });
    expect(buildAppOpenPreview(dflt, preview, null).title).toBe("My App");
  });

  test("a stored preview image always wins", () => {
    const preview = parse({ title: "T", previewImage: "caller-supplied" });
    expect(
      buildAppOpenPreview(dflt, preview, "generated-image").previewImage,
    ).toBe("generated-image");
  });
});

describe("createSurfaceMutex cleanup", () => {
  test("map entry is removed after the queue drains", async () => {
    const mutex = createSurfaceMutex();
    await mutex("surface-1", () => "done");
    // Allow the cleanup microtask to run
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(0);
  });

  test("map entry persists while operations are queued", async () => {
    const mutex = createSurfaceMutex();
    let resolveBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      resolveBlocker = r;
    });

    // Start a blocking operation
    const p1 = mutex("surface-1", () => blocker);
    // Queue a second operation behind it
    const p2 = mutex("surface-1", () => "second");

    // Map should have an entry while ops are in flight
    expect(mutex.size).toBe(1);

    resolveBlocker();
    await p1;
    await p2;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(0);
  });

  test("many distinct surfaces are cleaned up after draining", async () => {
    const mutex = createSurfaceMutex();
    const count = 200;

    const promises: Promise<unknown>[] = [];
    for (let i = 0; i < count; i++) {
      promises.push(mutex(`surface-${i}`, () => i));
    }
    await Promise.all(promises);
    // Allow cleanup microtasks to settle
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(0);
  });

  test("cleanup does not remove entry if a new operation was queued", async () => {
    const mutex = createSurfaceMutex();
    let resolveFirst!: () => void;
    const firstBlocker = new Promise<void>((r) => {
      resolveFirst = r;
    });

    const p1 = mutex("surface-1", () => firstBlocker);

    // Resolve first op — its cleanup microtask will schedule
    resolveFirst();
    await p1;

    // Queue a new operation before the cleanup microtask runs.
    // We use a blocking promise to keep the chain alive.
    let resolveSecond!: () => void;
    const secondBlocker = new Promise<void>((r) => {
      resolveSecond = r;
    });
    const p2 = mutex("surface-1", () => secondBlocker);

    // Let microtasks settle — the first cleanup should see a different tail
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(1);

    resolveSecond();
    await p2;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(0);
  });

  test("error in operation does not prevent cleanup", async () => {
    const mutex = createSurfaceMutex();
    try {
      await mutex("surface-1", () => {
        throw new Error("boom");
      });
    } catch {
      // expected
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(0);
  });

  test("concurrent surfaces are tracked independently", async () => {
    const mutex = createSurfaceMutex();
    let resolveA!: () => void;
    let resolveB!: () => void;
    const blockerA = new Promise<void>((r) => {
      resolveA = r;
    });
    const blockerB = new Promise<void>((r) => {
      resolveB = r;
    });

    const pA = mutex("a", () => blockerA);
    const pB = mutex("b", () => blockerB);

    expect(mutex.size).toBe(2);

    resolveA();
    await pA;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Only 'a' should be cleaned up
    expect(mutex.size).toBe(1);

    resolveB();
    await pB;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutex.size).toBe(0);
  });
});

describe("Surface data persistence", () => {
  beforeAll(() => {
    setBroadcastOverrideForTesting(() => {});
  });
  afterAll(() => setBroadcastOverrideForTesting());

  beforeAll(async () => {
    await initializeDb();
  });

  // The surface helpers write through the REAL persistence layer. Observe the
  // writes with a pass-through spy on the real module namespace: call counts
  // stay visible (the debounced-write tests pin them) while every write still
  // lands in SQLite.

  const realUpdateMessageContent = crudModule.updateMessageContent;
  let writes: Array<{ id: string; content: unknown }> = [];
  beforeAll(() => {
    spyOn(crudModule, "updateMessageContent").mockImplementation(
      (messageId: string, newContent: string, metadataUpdates?) => {
        writes.push({ id: messageId, content: JSON.parse(newContent) });
        return realUpdateMessageContent(messageId, newContent, metadataUpdates);
      },
    );
  });
  afterAll(() => mock.restore());

  /** Seed real message rows so the surface lookup has something to find. */
  async function seedRows(
    rows: Array<{ id: string; content: unknown }>,
    conversationId = "conv-persist-1",
  ): Promise<void> {
    ensureConversationExists(conversationId, "cadet");
    for (const r of rows) {
      const blocks = objectListSchema.parse(
        typeof r.content === "string"
          ? [{ type: "text", text: r.content }]
          : r.content,
      );
      // Production rows always pair cards with a model-readable sibling (the
      // persistence layer's visibility guard throws otherwise) — declare the
      // same assumption for card-only fixtures.
      if (
        blocks.length > 0 &&
        blocks.every((b) => getObjectProperty(b, "type") === "ui_surface")
      ) {
        blocks.push({
          type: "text",
          text: "[surface]",
          _surfaceFallback: true,
        });
      }
      await addMessage(conversationId, "assistant", JSON.stringify(blocks), {
        id: r.id,
      });
    }
  }

  const objectListSchema = z.array(jsonObjectSchema);

  function makeContext(sent: AssistantEvent[] = []): Conversation {
    return asConversation({
      conversationId: "conv-persist-1",
      emit: (msg) => sent.push(msg),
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
      pendingStandaloneSurfaces: new Map(),
      recentlyCompletedStandaloneSurfaces: new Map(),
      isProcessing: () => false,
      enqueueMessage: () => ({ queued: false, requestId: "req-1" }),
      getQueueDepth: () => 0,
      processMessage: async () => "ok",
      withSurface: createSurfaceMutex(),
    });
  }

  describe("ui_surface_update persistence", () => {
    beforeEach(() => {
      writes = [];
      // Make sure module-level pending timers from a previous test don't
      // leak into this one.
      cancelPendingSurfaceDataPersists();
    });

    afterEach(() => {
      cancelPendingSurfaceDataPersists();
    });

    test("ui_update schedules a debounced DB write that lands within ~600ms", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      // Seed an existing in-memory surface and a persisted message that
      // contains the matching ui_surface block.
      const surfaceId = "surface-debounced-1";
      const initial: CardSurfaceData = {
        title: "Health check",
        body: "",
        template: "task_progress",
        templateData: { status: "in_progress", steps: [] },
      };
      ctx.surfaceState.set(surfaceId, { surfaceType: "card", data: initial });
      await seedRows([
        {
          id: "msg-1",
          content: [
            { type: "text", text: "running" },
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "card",
              data: initial,
            },
          ],
        },
      ]);

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: surfaceId,
        data: { templateData: { status: "completed" } },
      });
      expect(result.isError).toBe(false);

      // Write must not have happened synchronously.
      expect(writes).toHaveLength(0);

      // After the debounce window the write lands.
      await new Promise((r) => setTimeout(r, 600));
      expect(writes).toHaveLength(1);
      expect(writes[0].id).toBe("msg-1");
      const persistedBlocks = objectListSchema.parse(writes[0].content);
      const persistedSurface = persistedBlocks.find(
        (b) => b.type === "ui_surface",
      );
      expect(persistedSurface).toBeDefined();
      const persistedData = jsonObjectSchema.parse(persistedSurface!.data);
      expect(jsonObjectSchema.parse(persistedData.templateData).status).toBe(
        "completed",
      );
    });

    test("multiple rapid updates collapse to a single DB write", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const surfaceId = "surface-debounced-2";
      const initial: CardSurfaceData = {
        title: "Health check",
        body: "",
        template: "task_progress",
        templateData: { status: "in_progress", steps: [] },
      };
      ctx.surfaceState.set(surfaceId, { surfaceType: "card", data: initial });
      await seedRows([
        {
          id: "msg-2",
          content: [
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "card",
              data: initial,
            },
          ],
        },
      ]);

      for (const status of ["a", "b", "c", "d"]) {
        // Patches arrive faster than the debounce window.
        await surfaceProxyResolver(ctx, "ui_update", {
          surface_id: surfaceId,
          data: { templateData: { status } },
        });
        await new Promise((r) => setTimeout(r, 50));
      }

      // Wait past the debounce window after the LAST update.
      await new Promise((r) => setTimeout(r, 600));

      expect(writes).toHaveLength(1);
      const persistedSurface = objectListSchema
        .parse(writes[0].content)
        .find((b) => b.type === "ui_surface");
      const persistedData = jsonObjectSchema.parse(persistedSurface!.data);
      expect(jsonObjectSchema.parse(persistedData.templateData).status).toBe(
        "d",
      );
    });

    test("markSurfaceCompleted force-flushes any pending debounced write", async () => {
      const surfaceId = "surface-flush-1";
      const initial: CardSurfaceData = {
        title: "x",
        body: "",
        template: "task_progress",
        templateData: { status: "in_progress" },
      };
      await seedRows([
        {
          id: "msg-flush",
          content: [
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "card",
              data: initial,
            },
          ],
        },
      ]);

      // Schedule a debounced persist directly.
      scheduleSurfaceDataPersist("conv-persist-1", surfaceId, {
        ...initial,
        templateData: { status: "completed" },
      });

      expect(writes).toHaveLength(0);

      // Calling markSurfaceCompleted should immediately flush the pending
      // data persist AND apply its own completion patch — two writes
      // against the same row, with the completion landing last.
      markSurfaceCompleted(
        { conversationId: "conv-persist-1" },
        surfaceId,
        "ok",
      );

      expect(writes.length).toBeGreaterThanOrEqual(2);
      const finalBlocks = objectListSchema.parse(
        writes[writes.length - 1].content,
      );
      const finalSurface = finalBlocks.find((b) => b.type === "ui_surface")!;
      expect(finalSurface.completed).toBe(true);
      expect(finalSurface.completionSummary).toBe("ok");
    });

    test("flushSurfaceDataPersist fires the latest data immediately", async () => {
      const surfaceId = "surface-flush-2";
      await seedRows([
        {
          id: "msg-flush-2",
          content: [
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "card",
              data: { title: "x", body: "" },
            },
          ],
        },
      ]);
      scheduleSurfaceDataPersist("conv-persist-1", surfaceId, {
        title: "x",
        body: "later",
      });

      expect(writes).toHaveLength(0);
      flushSurfaceDataPersist(surfaceId);
      expect(writes).toHaveLength(1);
      const block = objectListSchema
        .parse(writes[0].content)
        .find((b) => b.type === "ui_surface");
      expect(jsonObjectSchema.parse(block!.data).body).toBe("later");
    });

    test("update arriving before the message is persisted is safely skipped", async () => {
      const surfaceId = "surface-orphan-1";
      // No rows seeded — simulates mid-stream before message_complete persists.
      await seedRows([]);

      scheduleSurfaceDataPersist("conv-persist-1", surfaceId, {
        title: "x",
        body: "",
      });

      await new Promise((r) => setTimeout(r, 600));

      // No write — and no crash.
      expect(writes).toHaveLength(0);
    });

    test("cancelPendingSurfaceDataPersists clears scoped timers without firing", async () => {
      const surfaceId = "surface-cancel-1";
      await seedRows([
        {
          id: "msg-cancel",
          content: [
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "card",
              data: { title: "x", body: "" },
            },
          ],
        },
      ]);

      scheduleSurfaceDataPersist("conv-persist-1", surfaceId, {
        title: "x",
        body: "queued",
      });

      cancelPendingSurfaceDataPersists("conv-persist-1");
      await new Promise((r) => setTimeout(r, 600));

      expect(writes).toHaveLength(0);
    });

    test("flushPendingSurfaceDataPersists writes pending updates synchronously and clears timers", async () => {
      const surfaceId = "surface-flush-pending-1";
      await seedRows([
        {
          id: "msg-flush-pending",
          content: [
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "card",
              data: { title: "x", body: "" },
            },
          ],
        },
      ]);

      scheduleSurfaceDataPersist("conv-persist-1", surfaceId, {
        title: "x",
        body: "shutdown-flush",
      });

      // Write should not have fired yet (debounce hasn't elapsed).
      expect(writes).toHaveLength(0);

      flushPendingSurfaceDataPersists("conv-persist-1");

      // Synchronous flush — write lands immediately with the latest data.
      expect(writes).toHaveLength(1);
      expect(writes[0].id).toBe("msg-flush-pending");
      const block = objectListSchema
        .parse(writes[0].content)
        .find((b) => b.type === "ui_surface")!;
      expect(jsonObjectSchema.parse(block.data).body).toBe("shutdown-flush");

      // Timer is cleared — waiting past the debounce window doesn't fire again.
      await new Promise((r) => setTimeout(r, 600));
      expect(writes).toHaveLength(1);
    });

    test("flushPendingSurfaceDataPersists scoped to one conversation leaves other conversations' timers alone", async () => {
      const surfaceA = "surface-flush-scoped-a";
      const surfaceB = "surface-flush-scoped-b";
      await seedRows([
        {
          id: "msg-scoped-a",
          content: [
            {
              type: "ui_surface",
              surfaceId: surfaceA,
              surfaceType: "card",
              data: { title: "x", body: "" },
            },
          ],
        },
      ]);
      await seedRows(
        [
          {
            id: "msg-scoped-b",
            content: [
              {
                type: "ui_surface",
                surfaceId: surfaceB,
                surfaceType: "card",
                data: { title: "x", body: "" },
              },
            ],
          },
        ],
        "conv-other",
      );

      scheduleSurfaceDataPersist("conv-persist-1", surfaceA, {
        title: "x",
        body: "a",
      });
      scheduleSurfaceDataPersist("conv-other", surfaceB, {
        title: "x",
        body: "b",
      });

      flushPendingSurfaceDataPersists("conv-persist-1");

      // Only conv-persist-1's surface flushed; conv-other's still pending.
      expect(writes).toHaveLength(1);
      expect(writes[0].id).toBe("msg-scoped-a");

      // Cleanup the other conversation's timer.
      cancelPendingSurfaceDataPersists("conv-other");
    });
  });

  describe("ui_dismiss persisted-state convergence", () => {
    beforeEach(() => {
      writes = [];
      cancelPendingSurfaceDataPersists();
    });

    afterEach(() => {
      cancelPendingSurfaceDataPersists();
    });

    test("passive dismiss drops the surface from the turn snapshot and strips the persisted block", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const surfaceId = "surface-dismiss-1";
      // A progress card the model marked `completed` while leaving step 4 spinning.
      const data: CardSurfaceData = {
        title: "Refreshing dashboard",
        body: "",
        template: "task_progress",
        templateData: {
          status: "completed",
          steps: [{ label: "Surface today's numbers", status: "in_progress" }],
        },
      };
      ctx.surfaceState.set(surfaceId, { surfaceType: "card", data });
      ctx.currentTurnSurfaces.push({ surfaceId, surfaceType: "card", data });
      await seedRows([
        {
          id: "msg-dismiss",
          content: [
            { type: "text", text: "done" },
            { type: "ui_surface", surfaceId, surfaceType: "card", data },
          ],
        },
      ]);

      const result = await surfaceProxyResolver(ctx, "ui_dismiss", {
        surface_id: surfaceId,
      });
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Surface dismissed");

      // Removed from the pending turn snapshot so turn completion never re-appends it.
      expect(
        ctx.currentTurnSurfaces.find((s) => s.surfaceId === surfaceId),
      ).toBeUndefined();

      // The already-persisted block is stripped; the sibling text block survives.
      expect(writes).toHaveLength(1);
      const blocks = objectListSchema.parse(writes[0].content);
      expect(blocks.find((b) => b.type === "ui_surface")).toBeUndefined();
      expect(blocks.find((b) => b.type === "text")).toBeDefined();

      // A passive dismiss event (not a completion) was emitted to the client.
      expect(sent.some((m) => m.type === "ui_surface_dismiss")).toBe(true);
      expect(sent.some((m) => m.type === "ui_surface_complete")).toBe(false);
    });

    test("dismiss cancels a pending debounced persist so a stale update cannot re-add the block", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const surfaceId = "surface-dismiss-2";
      const data: CardSurfaceData = {
        title: "x",
        body: "",
        template: "task_progress",
        templateData: { status: "in_progress" },
      };
      ctx.surfaceState.set(surfaceId, { surfaceType: "card", data });
      await seedRows([
        {
          id: "msg-dismiss-2",
          content: [
            { type: "ui_surface", surfaceId, surfaceType: "card", data },
          ],
        },
      ]);

      // A final ui_update is still inside the debounce window when dismiss fires.
      scheduleSurfaceDataPersist("conv-persist-1", surfaceId, {
        ...data,
        templateData: { status: "completed" },
      });

      await surfaceProxyResolver(ctx, "ui_dismiss", { surface_id: surfaceId });
      const writeCountAfterDismiss = writes.length;

      // The cancelled debounce must not fire a write that resurrects the block.
      await new Promise((r) => setTimeout(r, 600));
      expect(writes).toHaveLength(writeCountAfterDismiss);
    });
  });

  describe("standalone surface DB persistence", () => {
    beforeEach(() => {
      writes = [];
      cancelPendingSurfaceDataPersists();
    });

    afterEach(() => {
      cancelPendingSurfaceDataPersists();
    });

    test("standalone surface action persists completed state to DB", async () => {
      const ctx = makeContext();
      const surfaceId = "standalone-persist-1";

      await seedRows([
        {
          id: "msg-standalone",
          content: [
            { type: "text", text: "confirm this" },
            {
              type: "ui_surface",
              surfaceId,
              surfaceType: "confirmation",
              data: { message: "Proceed?" },
            },
          ],
        },
      ]);

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "conv-persist-1",
          surfaceType: "confirmation",
          data: { message: "Proceed?" },
          timeoutMs: 60_000,
        },
        surfaceId,
      );

      await handleSurfaceAction(ctx, surfaceId, "confirm", {});
      const result = await resultPromise;
      expect(result.status).toBe("submitted");

      expect(writes.length).toBeGreaterThanOrEqual(1);
      const finalBlocks = objectListSchema.parse(
        writes[writes.length - 1].content,
      );
      const surfaceBlock = finalBlocks.find((b) => b.type === "ui_surface")!;
      expect(surfaceBlock.completed).toBe(true);
      expect(surfaceBlock.completionSummary).toBe("Confirmed");
    });
  });
});

describe("Deselection descriptions", () => {
  const cols: TableColumn[] = [
    { id: "sender", label: "Sender" },
    { id: "count", label: "Emails Found" },
  ];

  function makeTableState(rows: TableRow[]): SurfaceShowPair {
    const data: TableSurfaceData = {
      columns: cols,
      rows,
      selectionMode: "multiple",
    };
    return { surfaceType: "table", data };
  }

  function makeListState(items: ListSurfaceData["items"]): SurfaceShowPair {
    const data: ListSurfaceData = { items, selectionMode: "multiple" };
    return { surfaceType: "list", data };
  }

  describe("describeTableRow", () => {
    test("extracts plain string cell value", () => {
      const row: TableRow = {
        id: "r1",
        cells: { sender: "Acme Corp", count: "5" },
      };
      expect(describeTableRow(row, cols)).toBe("Acme Corp");
    });

    test("extracts text from rich cell value object", () => {
      const row: TableRow = {
        id: "r2",
        cells: {
          sender: {
            text: "Newsletter Inc",
            icon: "envelope",
            iconColor: "muted",
          },
          count: "12",
        },
      };
      expect(describeTableRow(row, cols)).toBe("Newsletter Inc");
    });

    test("falls back to row id when columns are empty", () => {
      const row: TableRow = { id: "r3", cells: { sender: "X" } };
      expect(describeTableRow(row, [])).toBe("r3");
    });

    test("falls back to row id when first column cell is missing", () => {
      const row: TableRow = { id: "r4", cells: { count: "3" } };
      expect(describeTableRow(row, cols)).toBe("r4");
    });
  });

  describe("formatDeselectionList", () => {
    test("formats labels as bullet list", () => {
      const result = formatDeselectionList(["Alpha", "Beta"]);
      expect(result).toBe("- Alpha\n- Beta");
    });

    test("returns empty string for empty list", () => {
      expect(formatDeselectionList([])).toBe("");
    });

    test("truncates at 20 items with suffix", () => {
      const labels = Array.from({ length: 25 }, (_, i) => `Item ${i + 1}`);
      const result = formatDeselectionList(labels);
      const lines = result.split("\n");
      expect(lines).toHaveLength(21); // 20 items + 1 "(and 5 more)"
      expect(lines[20]).toBe("(and 5 more)");
      expect(lines[0]).toBe("- Item 1");
      expect(lines[19]).toBe("- Item 20");
    });
  });

  describe("buildDeselectionDescription", () => {
    test("table with deselections includes deselected labels", () => {
      const state = makeTableState([
        { id: "r1", cells: { sender: "Keep Me", count: "2" } },
        { id: "r2", cells: { sender: "Archive Me", count: "10" } },
        { id: "r3", cells: { sender: "Also Keep", count: "1" } },
      ]);
      const result = buildDeselectionDescription("table", state, ["r2"]);
      expect(result).toContain("Deselected items (user chose NOT to include):");
      expect(result).toContain("- Keep Me");
      expect(result).toContain("- Also Keep");
      expect(result).not.toContain("Archive Me");
    });

    test("list with deselections includes deselected titles", () => {
      const state = makeListState([
        { id: "i1", title: "Important" },
        { id: "i2", title: "Spam Newsletter" },
        { id: "i3", title: "Another Important" },
      ]);
      const result = buildDeselectionDescription("list", state, ["i2"]);
      expect(result).toContain("Deselected items (user chose NOT to include):");
      expect(result).toContain("- Important");
      expect(result).toContain("- Another Important");
      expect(result).not.toContain("Spam Newsletter");
    });

    test("all selected — no deselection text", () => {
      const state = makeTableState([
        { id: "r1", cells: { sender: "A", count: "1" } },
        { id: "r2", cells: { sender: "B", count: "2" } },
      ]);
      const result = buildDeselectionDescription("table", state, ["r1", "r2"]);
      expect(result).toBe("");
    });

    test("non-selectable rows excluded from deselection list", () => {
      const state = makeTableState([
        {
          id: "r1",
          cells: { sender: "Selectable", count: "3" },
          selectable: true,
        },
        {
          id: "r2",
          cells: { sender: "Not Selectable", count: "5" },
          selectable: false,
        },
        { id: "r3", cells: { sender: "Also Selectable", count: "1" } },
      ]);
      // Only r1 is selected — r2 is non-selectable so should not appear as deselected, r3 should
      const result = buildDeselectionDescription("table", state, ["r1"]);
      expect(result).toContain("- Also Selectable");
      expect(result).not.toContain("Not Selectable");
    });

    test("rich cell values (objects with text field) handled correctly", () => {
      const state = makeTableState([
        {
          id: "r1",
          cells: {
            sender: {
              text: "Elevate (invoices)",
              icon: "doc",
              iconColor: "muted",
            },
            count: "7",
          },
        },
        {
          id: "r2",
          cells: {
            sender: {
              text: "Promo Blast",
              icon: "megaphone",
              iconColor: "warning",
            },
            count: "20",
          },
        },
      ]);
      const result = buildDeselectionDescription("table", state, ["r2"]);
      expect(result).toContain("- Elevate (invoices)");
      expect(result).not.toContain("Promo Blast");
    });

    test('truncation at 20 items with "(and N more)" suffix', () => {
      const rows: TableRow[] = Array.from({ length: 25 }, (_, i) => ({
        id: `r${i}`,
        cells: { sender: `Sender ${i}`, count: "1" },
      }));
      const state = makeTableState(rows);
      // Select none — all 25 are deselected
      const result = buildDeselectionDescription("table", state, []);
      expect(result).toContain("(and 5 more)");
      // Should have exactly 20 bullet items
      const bullets = result.match(/^- /gm);
      expect(bullets).toHaveLength(20);
    });

    test("returns empty for undefined surface state", () => {
      expect(buildDeselectionDescription("table", undefined, ["r1"])).toBe("");
    });

    test("returns empty for mismatched surface type", () => {
      const state = makeTableState([
        { id: "r1", cells: { sender: "A", count: "1" } },
      ]);
      // Pass 'list' type but table state
      expect(buildDeselectionDescription("list", state, [])).toBe("");
    });
  });
});

describe("History and completion", () => {
  /** Interleaved record of persist writes and broadcasts, for ordering asserts. */
  let callOrder: string[] = [];

  let broadcastedMessages: AssistantEvent[] = [];
  beforeAll(() => {
    setBroadcastOverrideForTesting((msg: AssistantEvent) => {
      callOrder.push(`broadcast:${msg.type}`);
      broadcastedMessages.push(msg);
    });
  });
  afterAll(() => setBroadcastOverrideForTesting());

  // Stand-in for the persisted message store: `getMessages` reads it and
  // `updateMessageContent` writes back through JSON, so a read after a write
  // sees exactly what a client's turn-end history reseed would fetch.
  type StoredRow = {
    id: string;
    conversationId: string;
    role: string;
    content: Array<Record<string, unknown>>;
    createdAt: number;
    metadata: string | null;
  };
  let storedRows: StoredRow[] = [];
  let contentWrites: Array<{
    id: string;
    blocks: Array<Record<string, unknown>>;
  }> = [];
  /**
   * Full-history scans this action cost. `getMessages` is the dominant per-turn
   * main-thread cost on large conversations, so the counts are pinned.
   */
  let getMessagesCalls = 0;
  /** When set, every persisted write throws it, standing in for a SQLite lock. */
  let persistError: Error | null = null;

  // Limit the in-memory store to completion tests. Other suites use SQLite.
  const store: {
    getMessages(id: string): unknown[];
    updateMessageContent: typeof crudModule.updateMessageContent;
  } = crudModule;
  beforeAll(() => {
    spyOn(store, "getMessages").mockImplementation((conversationId: string) => {
      getMessagesCalls++;
      // Fresh copies per call, like the real row mapper: a hit held across a
      // write must not alias the store.
      return storedRows
        .filter((r) => r.conversationId === conversationId)
        .map((r) => ({ ...r, content: structuredClone(r.content) }));
    });
    spyOn(store, "updateMessageContent").mockImplementation(
      (id: string, content: string) => {
        if (persistError) {
          throw persistError;
        }
        const blocks = z.array(jsonObjectSchema).parse(JSON.parse(content));
        callOrder.push("persist");
        contentWrites.push({ id, blocks });
        const row = storedRows.find((r) => r.id === id);
        if (row) {
          row.content = blocks;
        }
      },
    );
  });
  afterAll(() => mock.restore());

  function resetSurfaceState(): void {
    broadcastedMessages = [];
    contentWrites = [];
    storedRows = [];
    callOrder = [];
    loggedWarnings = [];
    getMessagesCalls = 0;
    persistError = null;
  }

  const CONVERSATION_ID = "conv-history-restored-1";

  /** The trust the surface-action route stamps on for a local guardian caller. */
  const GUARDIAN_TRUST: TrustContext = {
    trustClass: "guardian",
    sourceChannel: "cadet",
  };

  type EnqueueResult = {
    queued: boolean;
    requestId: string;
    rejected?: boolean;
  };

  function makeContext(
    enqueueResult: EnqueueResult = { queued: false, requestId: "req-1" },
    overrides: {
      trustContext?: TrustContext;
      queueDepth?: number;
      emit?: (msg: AssistantEvent) => void;
    } = {},
  ): Conversation & { enqueuedContents: string[] } {
    const enqueuedContents: string[] = [];
    return asConversation({
      conversationId: CONVERSATION_ID,
      trustContext: overrides.trustContext ?? GUARDIAN_TRUST,
      emit: overrides.emit ?? (() => {}),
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
      pendingStandaloneSurfaces: new Map(),
      recentlyCompletedStandaloneSurfaces: new Map(),
      isProcessing: () => false,
      enqueueMessage: (options) => {
        enqueuedContents.push(options.content);
        return enqueueResult;
      },
      getQueueDepth: () => overrides.queueDepth ?? 0,
      processMessage: async () => "msg-1",
      withSurface: createSurfaceMutex(),
      enqueuedContents,
    });
  }

  function seedSurfaceRow(
    surfaceId: string,
    surfaceType: string,
    metadata: string | null = null,
  ): void {
    storedRows = [
      {
        id: "msg-with-surface",
        conversationId: CONVERSATION_ID,
        role: "assistant",
        content: [
          { type: "text", text: "Which one?" },
          {
            type: "ui_surface",
            surfaceId,
            surfaceType,
            data: {
              options: [
                { id: "inbox", title: "Clean up my inbox" },
                { id: "calendar", title: "Plan my week" },
              ],
            },
          },
        ],
        createdAt: 0,
        metadata,
      },
    ];
  }

  function seedConfirmationRow(
    surfaceId: string,
    data: Record<string, unknown>,
  ): void {
    storedRows = [
      {
        id: "msg-with-confirmation",
        conversationId: CONVERSATION_ID,
        role: "assistant",
        content: [
          { type: "text", text: "Are you sure?" },
          { type: "ui_surface", surfaceId, surfaceType: "confirmation", data },
        ],
        createdAt: 0,
        metadata: null,
      },
    ];
  }

  /**
   * Re-read the persisted block the way a history reseed would. Newest row
   * first, matching the production scan.
   */
  function readPersistedSurface(
    surfaceId: string,
  ): Record<string, unknown> | undefined {
    for (let i = storedRows.length - 1; i >= 0; i--) {
      const block = storedRows[i].content.find(
        (b) => b.type === "ui_surface" && b.surfaceId === surfaceId,
      );
      if (block) {
        return block;
      }
    }
    return undefined;
  }

  function completionBroadcasts(surfaceId: string): UISurfaceCompleteEvent[] {
    return broadcastedMessages.filter(
      (m): m is UISurfaceCompleteEvent =>
        m.type === "ui_surface_complete" && m.surfaceId === surfaceId,
    );
  }

  // The payload the web client posts when a user picks an option.
  const CHOICE_PAYLOAD = {
    choiceId: "inbox",
    choiceTitle: "Clean up my inbox",
    selectedIds: ["inbox"],
    selectedTitles: ["Clean up my inbox"],
  };

  describe("history-restored surface completion", () => {
    beforeEach(resetSurfaceState);

    test("one-shot choice surface with no in-memory state is completed and persisted", async () => {
      const surfaceId = "surface-choice-history-1";
      seedSurfaceRow(surfaceId, "choice");
      // Neither live map holds anything, so the type can only come from history.
      const ctx = makeContext();

      // The history-restored branch signals acceptance by returning nothing; the
      // HTTP route maps that to `{ ok: true }`.
      const result = await handleSurfaceAction(
        ctx,
        surfaceId,
        "inbox",
        CHOICE_PAYLOAD,
      );
      expect(result).toBeUndefined();

      // The turn is still enqueued.
      expect(ctx.enqueuedContents).toHaveLength(1);

      // A re-read of persisted history reports the surface as answered, which is
      // exactly what the client's turn-end reseed fetches.
      const persisted = readPersistedSurface(surfaceId);
      expect(persisted?.completed).toBe(true);
      expect(persisted?.completionSummary).toBe(
        'User chose: "Clean up my inbox"',
      );

      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      expect(completions[0].summary).toBe('User chose: "Clean up my inbox"');
    });

    test("a history-restored confirmation quotes its persisted confirmLabel", async () => {
      const surfaceId = "surface-confirm-history-1";
      seedConfirmationRow(surfaceId, {
        message: "Delete this project?",
        confirmLabel: "Delete forever",
        cancelLabel: "Keep it",
      });
      // Neither live map holds anything, so the labels come from history.
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "confirm", {});

      expect(readPersistedSurface(surfaceId)?.completionSummary).toBe(
        'User chose: "Delete forever"',
      );
      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      expect(completions[0].summary).toBe('User chose: "Delete forever"');
    });

    test("a history-restored confirmation quotes its persisted cancelLabel", async () => {
      const surfaceId = "surface-confirm-history-2";
      seedConfirmationRow(surfaceId, {
        message: "Delete this project?",
        confirmLabel: "Delete forever",
        cancelLabel: "Keep it",
      });
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "cancel", {});

      expect(readPersistedSurface(surfaceId)?.completionSummary).toBe(
        'User chose: "Keep it"',
      );
    });

    test("in-memory surface state supplies the type when it is still present", async () => {
      const surfaceId = "surface-choice-history-2";
      // Nothing persisted: the type can only come from the live entry.
      storedRows = [];
      const ctx = makeContext();
      ctx.surfaceState.set(surfaceId, {
        surfaceType: "choice",
        data: {
          options: [{ id: "inbox", title: "Clean up my inbox" }],
          selectionMode: "single",
        },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      expect(completions[0].summary).toBe('User chose: "Clean up my inbox"');
    });

    test("a non-one-shot persisted surface type is not auto-completed", async () => {
      const surfaceId = "surface-page-history-1";
      seedSurfaceRow(surfaceId, "dynamic_page");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "answer_selected", {
        choiceId: "inbox",
      });

      expect(ctx.enqueuedContents).toHaveLength(1);
      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();
      expect(contentWrites).toHaveLength(0);
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
    });

    test("a rejected enqueue leaves the surface answerable", async () => {
      const surfaceId = "surface-choice-history-3";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext({
        queued: false,
        requestId: "req-rejected",
        rejected: true,
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();
      expect(contentWrites).toHaveLength(0);
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
      expect(ctx.surfaceActionRequestIds.size).toBe(0);
    });

    test("an explicit _completeSurface request completes a non-one-shot surface", async () => {
      const surfaceId = "surface-page-history-2";
      seedSurfaceRow(surfaceId, "dynamic_page");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "answer_selected", {
        _completeSurface: true,
        _completionSummary: "Answered",
      });

      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);
      expect(readPersistedSurface(surfaceId)?.completionSummary).toBe(
        "Answered",
      );
      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      expect(completions[0].summary).toBe("Answered");
    });

    test("the pending branch completes a one-shot surface too", async () => {
      const surfaceId = "surface-choice-pending-1";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();
      ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "choice" });
      ctx.surfaceState.set(surfaceId, {
        surfaceType: "choice",
        data: {
          options: [
            { id: "inbox", title: "Clean up my inbox" },
            { id: "calendar", title: "Plan my week" },
          ],
          selectionMode: "single",
        },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(ctx.enqueuedContents).toHaveLength(1);
      expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(false);
      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);

      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      const completion = completions[0];
      expect(completion.summary).toBe('User chose: "Clean up my inbox"');
      // The pending branch carries the submitted payload on the broadcast.
      expect(completion.submittedData).toEqual(CHOICE_PAYLOAD);
    });

    test("the history-restored branch carries the submitted payload too", async () => {
      const surfaceId = "surface-choice-history-4";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(completionBroadcasts(surfaceId)[0].submittedData).toEqual(
        CHOICE_PAYLOAD,
      );
    });

    test("the completion omits submittedData entirely when there is none", async () => {
      const surfaceId = "surface-confirm-history-3";
      seedConfirmationRow(surfaceId, { message: "Delete?" });
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "confirm");

      expect(completionBroadcasts(surfaceId)[0]).not.toHaveProperty(
        "submittedData",
      );
    });

    test("the completion is persisted before it is broadcast", async () => {
      const surfaceId = "surface-choice-history-5";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      // A broadcast that outran a failed persist would leave the client showing
      // a completed card the next reseed reverts.
      expect(callOrder).toEqual(["persist", "broadcast:ui_surface_complete"]);
    });
  });

  describe("history-restored surface completion: requester provenance", () => {
    beforeEach(resetSurfaceState);

    test("the type-driven rule does not read a guardian-provenance surface for an untrusted requester", async () => {
      const surfaceId = "surface-choice-guardian-1";
      seedSurfaceRow(
        surfaceId,
        "choice",
        JSON.stringify({ provenanceTrustClass: "guardian" }),
      );
      const ctx = makeContext(undefined, {
        trustContext: { trustClass: "unknown", sourceChannel: "cadet" },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      // The live path hides this row from this actor, so the persisted fallback
      // must not hand back its type or its labels. The filter covers that read
      // only: an explicit `_completeSurface` request skips it, and the write
      // scan is unfiltered.
      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();
      expect(contentWrites).toHaveLength(0);
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
    });

    test("an untrusted requester completes a contact-provenance surface", async () => {
      const surfaceId = "surface-choice-contact-1";
      seedSurfaceRow(
        surfaceId,
        "choice",
        JSON.stringify({ provenanceTrustClass: "trusted_contact" }),
      );
      const ctx = makeContext(undefined, {
        trustContext: { trustClass: "unknown", sourceChannel: "cadet" },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);
      expect(completionBroadcasts(surfaceId)).toHaveLength(1);
    });
  });

  describe("history-restored surface completion: scan cost", () => {
    beforeEach(resetSurfaceState);

    test("a one-shot action with no live state costs two full scans", async () => {
      const surfaceId = "surface-scan-1";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      // One read to resolve the type and the labels, then the write's own scan.
      // The write scans unfiltered while the read is provenance-filtered, so
      // each resolves its own row rather than sharing one.
      expect(getMessagesCalls).toBe(2);
      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);
    });

    test("an explicit completion request with no live state costs one full scan", async () => {
      const surfaceId = "surface-scan-2";
      seedSurfaceRow(surfaceId, "dynamic_page");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "answer_selected", {
        _completeSurface: true,
        _completionSummary: "Answered",
      });

      // The request carries its own summary, so only the write scans.
      expect(getMessagesCalls).toBe(1);
      expect(readPersistedSurface(surfaceId)?.completionSummary).toBe(
        "Answered",
      );
    });

    test("a non-one-shot action with live state costs no scan at all", async () => {
      const surfaceId = "surface-scan-3";
      seedSurfaceRow(surfaceId, "dynamic_page");
      const ctx = makeContext();
      ctx.surfaceState.set(surfaceId, {
        surfaceType: "dynamic_page",
        data: { html: "<p>page</p>" },
      });

      await handleSurfaceAction(ctx, surfaceId, "answer_selected", {
        choiceId: "inbox",
      });

      expect(getMessagesCalls).toBe(0);
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
    });

    test("a non-one-shot action with no live state costs one decisive scan", async () => {
      const surfaceId = "surface-scan-4";
      seedSurfaceRow(surfaceId, "dynamic_page");
      const ctx = makeContext();

      await handleSurfaceAction(ctx, surfaceId, "answer_selected", {
        choiceId: "inbox",
      });

      // The persisted type is the only thing that can rule out completion here,
      // so this read is the decision input, not a discarded one.
      expect(getMessagesCalls).toBe(1);
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
      expect(contentWrites).toHaveLength(0);
    });

    test("a rejected action scans nothing", async () => {
      const surfaceId = "surface-scan-5";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext({
        queued: false,
        requestId: "req-rejected",
        rejected: true,
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(getMessagesCalls).toBe(0);
    });

    test("a pending one-shot action costs one full scan", async () => {
      const surfaceId = "surface-scan-6";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();
      ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "choice" });
      ctx.surfaceState.set(surfaceId, {
        surfaceType: "choice",
        data: {
          options: [{ id: "inbox", title: "Clean up my inbox" }],
          selectionMode: "single",
        },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      // The pending entry supplies the type, so only the write scans.
      expect(getMessagesCalls).toBe(1);
      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);
    });
  });

  describe("surface action queue rejection", () => {
    beforeEach(resetSurfaceState);

    test("a rejected history-restored action is refused and logged with queue depth", async () => {
      const surfaceId = "surface-rejected-1";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext(
        { queued: false, requestId: "req-rejected", rejected: true },
        { queueDepth: 7 },
      );

      const result = await handleSurfaceAction(
        ctx,
        surfaceId,
        "inbox",
        CHOICE_PAYLOAD,
      );

      // The route turns a refusal into an error response, which is what keeps
      // the client from optimistically completing a card whose action was never
      // queued. A bare return here would read as accepted.
      expect(result).toEqual({ accepted: false, error: "queue_full" });

      const rejection = loggedWarnings.find((w) =>
        w.msg.startsWith("Surface action rejected by the message queue"),
      );
      expect(rejection).toBeDefined();
      expect(rejection?.fields).toMatchObject({
        conversationId: CONVERSATION_ID,
        surfaceId,
        actionId: "inbox",
        queueDepth: 7,
      });
    });

    test("a rejected pending action is refused and logged with queue depth", async () => {
      const surfaceId = "surface-rejected-2";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext(
        { queued: false, requestId: "req-rejected", rejected: true },
        { queueDepth: 3 },
      );
      ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "choice" });

      const result = await handleSurfaceAction(
        ctx,
        surfaceId,
        "inbox",
        CHOICE_PAYLOAD,
      );

      expect(result).toEqual({ accepted: false, error: "queue_full" });

      const rejection = loggedWarnings.find((w) =>
        w.msg.startsWith("Surface action rejected by the message queue"),
      );
      expect(rejection?.fields).toMatchObject({
        surfaceId,
        actionId: "inbox",
        surfaceType: "choice",
        queueDepth: 3,
      });
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
    });
  });

  describe("surfaces completed without ever awaiting an action", () => {
    beforeEach(resetSurfaceState);

    test("a one-shot surface shown with await_action false completes on its first action", async () => {
      const ctx = makeContext();

      const shown = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "choice",
        await_action: false,
        title: "Pick one",
        data: {
          options: [
            { id: "inbox", title: "Clean up my inbox" },
            { id: "calendar", title: "Plan my week" },
          ],
        },
      });
      expect(shown.isError).toBe(false);
      const { surfaceId } = z
        .looseObject({ surfaceId: z.string() })
        .parse(JSON.parse(shown.content));

      // `ui_show` registers no pending entry when it is not awaiting an action,
      // so the action lands on the no-pending branch.
      expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(false);
      expect(ctx.surfaceState.has(surfaceId)).toBe(true);

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      expect(completions[0].summary).toBe('User chose: "Clean up my inbox"');
    });

    test("a retried action after a pending completion completes the surface again", async () => {
      const surfaceId = "surface-retry-1";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();
      ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "choice" });
      ctx.surfaceState.set(surfaceId, {
        surfaceType: "choice",
        data: {
          options: [{ id: "inbox", title: "Clean up my inbox" }],
          selectionMode: "single",
        },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);
      // The pending entry is consumed, but `surfaceState` survives, so a
      // duplicate POST re-runs the completion instead of being dropped.
      expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(false);

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(completionBroadcasts(surfaceId)).toHaveLength(2);
      expect(contentWrites).toHaveLength(2);
      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);
    });
  });

  describe("markSurfaceCompleted in-memory patching", () => {
    beforeEach(resetSurfaceState);

    test("marks only the newest in-memory copy of a duplicated surfaceId", () => {
      const surfaceId = "surface-duplicated-1";
      const older: Record<string, unknown> = { type: "ui_surface", surfaceId };
      const newer: Record<string, unknown> = { type: "ui_surface", surfaceId };
      const messages = [{ content: [older] }, { content: [newer] }];

      markSurfaceCompleted(
        { conversationId: CONVERSATION_ID, messages },
        surfaceId,
        "Done",
      );

      // The DB half patches the newest row only; marking every in-memory copy
      // would make a reseed revert the extras.
      expect(newer.completed).toBe(true);
      expect(newer.completionSummary).toBe("Done");
      expect(older.completed).toBeUndefined();
    });

    test("leaves in-memory messages pending when the persisted write throws", () => {
      const surfaceId = "surface-rollback-1";
      seedSurfaceRow(surfaceId, "choice");
      const block: Record<string, unknown> = { type: "ui_surface", surfaceId };
      persistError = new Error("database is locked");

      expect(
        markSurfaceCompleted(
          { conversationId: CONVERSATION_ID, messages: [{ content: [block] }] },
          surfaceId,
          "Done",
        ),
      ).toBe(false);

      // A patched in-memory block over a pending DB row is the same divergence
      // the completion write exists to close.
      expect(block.completed).toBeUndefined();
      expect(block.completionSummary).toBeUndefined();
      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();
    });

    test("patches in-memory messages when there is no persisted block to write", () => {
      const surfaceId = "surface-memory-only-1";
      const block: Record<string, unknown> = { type: "ui_surface", surfaceId };

      expect(
        markSurfaceCompleted(
          { conversationId: CONVERSATION_ID, messages: [{ content: [block] }] },
          surfaceId,
          "Done",
        ),
      ).toBe(true);

      expect(block.completed).toBe(true);
      expect(block.completionSummary).toBe("Done");
    });
  });

  describe("completion summary sourcing", () => {
    beforeEach(resetSurfaceState);

    test("keeps live surface data when the persisted block carries none", async () => {
      const surfaceId = "surface-live-data-1";
      storedRows = [
        {
          id: "msg-typed-dataless",
          conversationId: CONVERSATION_ID,
          role: "assistant",
          content: [
            { type: "ui_surface", surfaceId, surfaceType: "confirmation" },
          ],
          createdAt: 0,
          metadata: null,
        },
      ];
      const ctx = makeContext();
      // `liveSurfaceType` and `liveSurfaceData` are independent inputs, so live
      // labels must survive a persisted read that only resolves the type.
      ctx.surfaceState.set(surfaceId, {
        data: { message: "Delete it?", confirmLabel: "Delete forever" },
      });

      await handleSurfaceAction(ctx, surfaceId, "confirm", {});

      expect(completionBroadcasts(surfaceId)[0].summary).toBe(
        'User chose: "Delete forever"',
      );
    });
  });

  /** The live entries a `ui_dismiss` with a recorded action tears down. */
  function seedAnsweredSurface(ctx: Conversation, surfaceId: string): void {
    ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "choice" });
    ctx.lastSurfaceAction.set(surfaceId, {
      actionId: "inbox",
      data: CHOICE_PAYLOAD,
    });
    ctx.surfaceState.set(surfaceId, {
      surfaceType: "choice",
      data: {
        options: [{ id: "inbox", title: "Clean up my inbox" }],
        selectionMode: "single",
      },
    });
    ctx.surfaceUndoStacks.set(surfaceId, ["{}"]);
    ctx.accumulatedSurfaceState.set(surfaceId, { selectedIds: ["inbox"] });
  }

  function liveSurfaceKeysRemaining(
    ctx: Conversation,
    surfaceId: string,
  ): string[] {
    return (
      [
        ["pendingSurfaceActions", ctx.pendingSurfaceActions],
        ["lastSurfaceAction", ctx.lastSurfaceAction],
        ["surfaceState", ctx.surfaceState],
        ["surfaceUndoStacks", ctx.surfaceUndoStacks],
        ["accumulatedSurfaceState", ctx.accumulatedSurfaceState],
      ] as const
    )
      .filter(([, map]) => map.has(surfaceId))
      .map(([name]) => name);
  }

  describe("surface completion when the persisted write does not land", () => {
    beforeEach(resetSurfaceState);

    test("a completion whose write throws is not broadcast", async () => {
      const surfaceId = "surface-persist-throws-1";
      seedSurfaceRow(surfaceId, "choice");
      const ctx = makeContext();
      persistError = new Error("database is locked");

      const result = await handleSurfaceAction(
        ctx,
        surfaceId,
        "inbox",
        CHOICE_PAYLOAD,
      );

      // A persistence hiccup must not fail the action or drop the user's turn.
      expect(result).toBeUndefined();
      expect(ctx.enqueuedContents).toHaveLength(1);

      // The persisted block is still pending, so a client told the card was
      // completed would watch the next reseed revert it.
      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();
      expect(completionBroadcasts(surfaceId)).toHaveLength(0);
    });

    test("a completion with no persisted block is still broadcast", async () => {
      const surfaceId = "surface-no-persisted-block-1";
      // Nothing in history: the write is a no-op because there is nothing to
      // write, and nothing can revert the client's completed card.
      const ctx = makeContext();
      ctx.surfaceState.set(surfaceId, {
        surfaceType: "choice",
        data: {
          options: [{ id: "inbox", title: "Clean up my inbox" }],
          selectionMode: "single",
        },
      });

      await handleSurfaceAction(ctx, surfaceId, "inbox", CHOICE_PAYLOAD);

      expect(readPersistedSurface(surfaceId)).toBeUndefined();
      expect(contentWrites).toHaveLength(0);
      expect(completionBroadcasts(surfaceId)).toHaveLength(1);
    });

    test("a guardian card withdrawal is announced even when its write throws", () => {
      const surfaceId = "surface-withdrawn-1";
      seedSurfaceRow(surfaceId, "confirmation");
      persistError = new Error("database is locked");

      completeSurfaceAndNotify(CONVERSATION_ID, surfaceId, "Approved");

      // The request is already resolved, so withholding the announcement would
      // strand a live, clickable approval card for a decided request.
      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();
      const completions = completionBroadcasts(surfaceId);
      expect(completions).toHaveLength(1);
      expect(completions[0].summary).toBe("Approved");
    });

    test("a ui_dismiss completion whose write throws stays retryable", async () => {
      const surfaceId = "surface-dismiss-persist-throws-1";
      seedSurfaceRow(surfaceId, "choice");
      const sentToClient: AssistantEvent[] = [];
      const ctx = makeContext(undefined, {
        emit: (msg) => {
          sentToClient.push(msg);
        },
      });
      seedAnsweredSurface(ctx, surfaceId);
      persistError = new Error("database is locked");

      const result = await surfaceProxyResolver(ctx, "ui_dismiss", {
        surface_id: surfaceId,
      });

      // Claiming success would have the model treat a card the next reseed
      // restores as gone, inviting a duplicate action.
      expect(result.isError).toBe(true);
      expect(result.content).not.toContain("completed");
      expect(
        sentToClient.filter((m) => m.type === "ui_surface_complete"),
      ).toHaveLength(0);
      expect(readPersistedSurface(surfaceId)?.completed).toBeUndefined();

      // Everything a retry needs survives.
      expect(liveSurfaceKeysRemaining(ctx, surfaceId)).toEqual([
        "pendingSurfaceActions",
        "lastSurfaceAction",
        "surfaceState",
        "surfaceUndoStacks",
        "accumulatedSurfaceState",
      ]);
    });

    test("a ui_dismiss completion that lands clears the live state", async () => {
      const surfaceId = "surface-dismiss-persist-lands-1";
      seedSurfaceRow(surfaceId, "choice");
      const sentToClient: AssistantEvent[] = [];
      const ctx = makeContext(undefined, {
        emit: (msg) => {
          sentToClient.push(msg);
        },
      });
      seedAnsweredSurface(ctx, surfaceId);

      const result = await surfaceProxyResolver(ctx, "ui_dismiss", {
        surface_id: surfaceId,
      });

      expect(result.isError).toBe(false);
      expect(result.content).toBe("Surface completed");
      expect(
        sentToClient.filter((m) => m.type === "ui_surface_complete"),
      ).toHaveLength(1);
      expect(readPersistedSurface(surfaceId)?.completed).toBe(true);
      expect(liveSurfaceKeysRemaining(ctx, surfaceId)).toEqual([]);
    });

    test("a ui_dismiss with no recorded action clears the live state even when the write throws", async () => {
      const surfaceId = "surface-dismiss-no-action-1";
      seedSurfaceRow(surfaceId, "card");
      const sentToClient: AssistantEvent[] = [];
      const ctx = makeContext(undefined, {
        emit: (msg) => {
          sentToClient.push(msg);
        },
      });
      ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "card" });
      ctx.surfaceState.set(surfaceId, { surfaceType: "card", data: {} });
      persistError = new Error("database is locked");

      const result = await surfaceProxyResolver(ctx, "ui_dismiss", {
        surface_id: surfaceId,
      });

      // The passive-dismiss branch owns its own persistence and drops the card
      // outright, so the completion gate must not hold its cleanup back.
      expect(result.isError).toBe(false);
      expect(result.content).toBe("Surface dismissed");
      expect(
        sentToClient.filter((m) => m.type === "ui_surface_dismiss"),
      ).toHaveLength(1);
      expect(liveSurfaceKeysRemaining(ctx, surfaceId)).toEqual([]);
    });
  });
});

describe("Persisted surface lookup", () => {
  beforeAll(async () => {
    await initializeDb();
  });

  /** A guardian requester: sees every row, so no provenance filtering applies. */
  const GUARDIAN = { requesterCanAccessMemory: true };
  /** An untrusted requester: only non-guardian-provenance rows are visible. */
  const UNTRUSTED = { requesterCanAccessMemory: false };

  // Real rows persist across tests in this file, and several tests pin
  // empty-conversation or unknown-surface behavior — give every test its own
  // conversation.
  let convSeq = 0;
  let conversationId: string;

  beforeEach(() => {
    conversationId = `conv-persisted-info-${++convSeq}`;
  });

  /** Seed real message rows (insertion order = read order). */
  async function seedRows(
    rows: Array<{ content: unknown[]; metadata?: string }>,
  ): Promise<void> {
    ensureConversationExists(conversationId, "cadet");
    for (const r of rows) {
      const blocks = [...r.content];
      // Production rows always pair cards with a model-readable sibling (the
      // persistence layer's visibility guard throws otherwise) — declare the
      // same assumption for card-only fixtures.
      if (
        blocks.length > 0 &&
        blocks.every((b) => getObjectProperty(b, "type") === "ui_surface")
      ) {
        blocks.push({
          type: "text",
          text: "[surface]",
          _surfaceFallback: true,
        });
      }
      await addMessage(conversationId, "assistant", JSON.stringify(blocks), {
        ...(r.metadata
          ? { metadata: jsonObjectSchema.parse(JSON.parse(r.metadata)) }
          : {}),
      });
    }
  }

  describe("findPersistedSurfaceInfo", () => {
    test("returns the surfaceType of a persisted ui_surface block", async () => {
      await seedRows([
        {
          content: [
            { type: "text", text: "pick one" },
            {
              type: "ui_surface",
              surfaceId: "surface-choice-1",
              surfaceType: "choice",
              data: { options: [] },
            },
          ],
        },
      ]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-choice-1", GUARDIAN)
          ?.surfaceType,
      ).toBe("choice");
    });

    test("returns the data of a persisted ui_surface block", async () => {
      await seedRows([
        {
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-confirm-1",
              surfaceType: "confirmation",
              data: { message: "Delete it?", confirmLabel: "Delete forever" },
            },
          ],
        },
      ]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-confirm-1", GUARDIAN)
          ?.data,
      ).toEqual({ message: "Delete it?", confirmLabel: "Delete forever" });
    });

    test("reports no data when the block carries no object data", async () => {
      await seedRows([
        {
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-dataless-1",
              surfaceType: "choice",
            },
          ],
        },
      ]);

      const info = findPersistedSurfaceInfo(
        conversationId,
        "surface-dataless-1",
        GUARDIAN,
      );
      expect(info?.surfaceType).toBe("choice");
      expect(info?.data).toBeUndefined();
    });

    test("returns undefined for an unknown surfaceId", async () => {
      await seedRows([
        {
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-choice-1",
              surfaceType: "choice",
              data: {},
            },
          ],
        },
      ]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-missing", GUARDIAN),
      ).toBeUndefined();
    });

    test("returns undefined for a conversation with no messages", async () => {
      await seedRows([]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-choice-1", GUARDIAN),
      ).toBeUndefined();
    });

    test("reaches the oldest row when the newer ones carry no surface", async () => {
      await seedRows([
        {
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-oldest-1",
              surfaceType: "choice",
              data: {},
            },
          ],
        },
        { content: [{ type: "text", text: "later" }] },
        { content: [{ type: "text", text: "later" }] },
        { content: [{ type: "text", text: "later" }] },
      ]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-oldest-1", GUARDIAN)
          ?.surfaceType,
      ).toBe("choice");
    });

    test("reports no surfaceType when the block carries no string one", async () => {
      await seedRows([
        {
          content: [
            { type: "ui_surface", surfaceId: "surface-typeless-1", data: {} },
          ],
        },
      ]);

      const info = findPersistedSurfaceInfo(
        conversationId,
        "surface-typeless-1",
        GUARDIAN,
      );
      expect(info).toBeDefined();
      expect(info?.surfaceType).toBeUndefined();
    });

    test("hides a guardian-provenance row from an untrusted requester", async () => {
      await seedRows([
        {
          metadata: JSON.stringify({ provenanceTrustClass: "guardian" }),
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-guardian-1",
              surfaceType: "confirmation",
              data: { confirmLabel: "Wire the money" },
            },
          ],
        },
      ]);

      // The same row the live history filter drops for this actor.
      expect(
        findPersistedSurfaceInfo(
          conversationId,
          "surface-guardian-1",
          UNTRUSTED,
        ),
      ).toBeUndefined();
      expect(
        findPersistedSurfaceInfo(conversationId, "surface-guardian-1", GUARDIAN)
          ?.data,
      ).toEqual({ confirmLabel: "Wire the money" });
    });

    test("hides a provenance-less row from an untrusted requester", async () => {
      await seedRows([
        {
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-unstamped-1",
              surfaceType: "choice",
              data: {},
            },
          ],
        },
      ]);

      expect(
        findPersistedSurfaceInfo(
          conversationId,
          "surface-unstamped-1",
          UNTRUSTED,
        ),
      ).toBeUndefined();
    });

    test("serves a contact-provenance row to an untrusted requester", async () => {
      await seedRows([
        {
          metadata: JSON.stringify({ provenanceTrustClass: "trusted_contact" }),
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-contact-1",
              surfaceType: "choice",
              data: { options: [] },
            },
          ],
        },
      ]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-contact-1", UNTRUSTED)
          ?.surfaceType,
      ).toBe("choice");
    });

    test("skips a filtered newer row and serves the visible older one", async () => {
      await seedRows([
        {
          metadata: JSON.stringify({ provenanceTrustClass: "trusted_contact" }),
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-dup-1",
              surfaceType: "choice",
              data: { options: [{ id: "visible" }] },
            },
          ],
        },
        {
          metadata: JSON.stringify({ provenanceTrustClass: "guardian" }),
          content: [
            {
              type: "ui_surface",
              surfaceId: "surface-dup-1",
              surfaceType: "confirmation",
              data: { options: [{ id: "hidden" }] },
            },
          ],
        },
      ]);

      expect(
        findPersistedSurfaceInfo(conversationId, "surface-dup-1", UNTRUSTED)
          ?.data,
      ).toEqual({ options: [{ id: "visible" }] });
      expect(
        findPersistedSurfaceInfo(conversationId, "surface-dup-1", GUARDIAN)
          ?.data,
      ).toEqual({ options: [{ id: "hidden" }] });
    });
  });
});

describe("Point-at step budget", () => {
  /**
   * A CU proxy that records what it was asked to account for. `recordAction` is
   * what advances `stepCount` towards `maxStepsPerSession`, so counting calls to
   * it is the same question as "did this consume the budget".
   */
  function proxyDouble() {
    const recordAction = mock(() => {});
    const request = mock(async () => ({ content: "ok", isError: false }));
    return {
      recordAction,
      request,
      proxy: Object.assign(new HostCuProxy(20), {
        isAvailable: () => true,
        recordAction,
        request,
        reset: () => {},
        endTask: () => {},
      }),
    };
  }

  const ACTOR = "actor-1";

  const context = (proxy: HostCuProxy) =>
    asConversation({
      conversationId: "conv-1",
      hostCuProxy: proxy,
      currentTurnSourceActorPrincipalId: ACTOR,
    });

  /**
   * A client that can actually draw. Pointing resolves on `host_cu_annotate`
   * and refuses outright when nothing holds it, so without this the requests
   * below would never reach the proxy and the budget would go untested.
   */
  function withAnnotationClient(): void {
    registerHubClient({
      hub: assistantEventHub,
      clientId: "mac",
      interfaceId: "macos",
      capabilities: ["host_cu", "host_cu_annotate"],
      actorPrincipalId: ACTOR,
    });
  }

  /**
   * Pointing at the screen drives nothing: the user does the acting, and a
   * walkthrough can run for many marks. Counting each one against the
   * computer-use step budget would end a long one with the unrelated
   * instruction to call `computer_use_done`.
   */
  describe("the computer-use step budget", () => {
    beforeEach(() => {
      clearHubClients(assistantEventHub);
      withAnnotationClient();
    });

    afterEach(() => {
      clearHubClients(assistantEventHub);
    });

    test("is not spent by pointing at the screen", async () => {
      const { proxy, recordAction, request } = proxyDouble();

      await dispatchDesktopAction(context(proxy), POINT_AT_PROXY_TOOL, {
        marks: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.1 }],
      });

      expect(recordAction).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(1);
    });

    test("is not spent by taking the marks down", async () => {
      const { proxy, recordAction } = proxyDouble();

      await dispatchDesktopAction(context(proxy), POINT_AT_PROXY_TOOL, {
        marks: [],
      });

      expect(recordAction).not.toHaveBeenCalled();
    });

    /**
     * Not advancing the count is only half of it: the proxy also refuses a
     * request once the count is past the limit. A conversation that had spent
     * its steps on real computer use could otherwise be left unable to take
     * down a mark it had already put on the user's screen.
     */
    test("does not stop a mark once it is spent", async () => {
      const { HostCuProxy } = await import("./host-cu-proxy.js");
      const proxy = new HostCuProxy(1);
      proxy.recordAction("computer_use_click", { element_id: 1 });
      proxy.recordAction("computer_use_click", { element_id: 2 });
      expect(proxy.stepCount).toBeGreaterThan(proxy.maxSteps);

      // The guard answers immediately; anything that gets past it goes on to
      // wait for a client, and there is none here. So "still pending" is the
      // observable difference between refused and allowed through.
      const pending = Symbol("pending");
      const settle = <T>(p: Promise<T>) =>
        Promise.race([
          p,
          new Promise((resolve) => setTimeout(() => resolve(pending), 20)),
        ]);

      const spent = await settle(
        proxy.request("computer_use_click", {}, "conv-1", proxy.stepCount),
      );
      expect(
        z.looseObject({ content: z.string().optional() }).parse(spent).content,
      ).toContain("Step limit");

      // The actor is passed so resolution finds the annotation client and the
      // step limit stays the only thing that could refuse this. Without it the
      // request is turned back for having no client to draw on, which would
      // pass this assertion for entirely the wrong reason.
      const cleared = await settle(
        proxy.request(
          POINT_AT_PROXY_TOOL,
          { marks: [] },
          "conv-1",
          proxy.stepCount,
          undefined,
          undefined,
          undefined,
          ACTOR,
        ),
      );
      expect(cleared).toBe(pending);
    });

    /** The actions it exists to bound still count. */
    test("is spent by an action that drives the machine", async () => {
      const { proxy, recordAction } = proxyDouble();

      await dispatchDesktopAction(context(proxy), "computer_use_click", {
        element_id: 3,
      });

      expect(recordAction).toHaveBeenCalledTimes(1);
    });
  });
});

describe("Point-at capability routing", () => {
  /**
   * Which capability answers a point-at request.
   *
   * Pointing rides the `computer_use_` wire so it reaches the same proxy as an
   * action, but only a client that draws the overlay can serve it. Resolving it
   * as plain `host_cu` would call a lone annotation-capable client ambiguous
   * against a helper-backed one that could never have answered, and would
   * accept an explicit helper target and forward it an action its helper does
   * not have.
   */

  const ACTOR = "actor-1";

  /** A proxy that answers, so resolution is the only thing under test. */
  function proxyDouble() {
    const request = mock(async () => ({ content: "ok", isError: false }));
    return {
      request,
      proxy: Object.assign(new HostCuProxy(20), {
        isAvailable: () => true,
        recordAction: () => {},
        request,
        reset: () => {},
        endTask: () => {},
      }),
    };
  }

  const context = (proxy: HostCuProxy) =>
    asConversation({
      conversationId: "conv-1",
      hostCuProxy: proxy,
      currentTurnSourceActorPrincipalId: ACTOR,
    });

  const MARKS = { marks: [{ x: 0.1, y: 0.1, width: 0.1, height: 0.1 }] };

  beforeEach(() => {
    clearHubClients(assistantEventHub);
  });

  afterEach(() => {
    clearHubClients(assistantEventHub);
  });

  describe("resolving a point-at request", () => {
    /**
     * The case Codex named: one client can draw and one cannot, and selecting on
     * the transport makes that pair ambiguous even though only one answer was
     * ever possible.
     */
    test("is not made ambiguous by a client that cannot draw", async () => {
      const { proxy, request } = proxyDouble();
      registerHubClient({
        hub: assistantEventHub,
        clientId: "mac",
        interfaceId: "macos",
        capabilities: ["host_cu", "host_cu_annotate"],
        actorPrincipalId: ACTOR,
      });
      registerHubClient({
        hub: assistantEventHub,
        clientId: "win",
        interfaceId: "windows",
        capabilities: ["host_cu"],
        actorPrincipalId: ACTOR,
      });

      const result = await dispatchDesktopAction(
        context(proxy),
        POINT_AT_PROXY_TOOL,
        MARKS,
      );

      expect(result.isError).toBeFalsy();
      expect(request).toHaveBeenCalledTimes(1);
    });

    /**
     * The other half: an explicit target that cannot draw is refused here rather
     * than forwarded to a helper with no such action.
     */
    test("refuses an explicit target that cannot draw", async () => {
      const { proxy, request } = proxyDouble();
      registerHubClient({
        hub: assistantEventHub,
        clientId: "win",
        interfaceId: "windows",
        capabilities: ["host_cu"],
        actorPrincipalId: ACTOR,
      });

      const result = await dispatchDesktopAction(
        context(proxy),
        POINT_AT_PROXY_TOOL,
        { ...MARKS, target_client_id: "win" },
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("host_cu_annotate");
      expect(request).not.toHaveBeenCalled();
    });

    /**
     * The annotation-capable client went away after the skill was already on the
     * surface. Nothing left can draw, so the request is refused rather than
     * broadcast: an untargeted point-at would otherwise be handed to whatever
     * host_cu client was listening, which is the mis-routing this capability
     * exists to prevent.
     */
    test("refuses rather than broadcasting when nothing can draw", async () => {
      const { proxy, request } = proxyDouble();
      registerHubClient({
        hub: assistantEventHub,
        clientId: "win",
        interfaceId: "windows",
        capabilities: ["host_cu"],
        actorPrincipalId: ACTOR,
      });

      const result = await dispatchDesktopAction(
        context(proxy),
        POINT_AT_PROXY_TOOL,
        MARKS,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("host_cu_annotate");
      expect(request).not.toHaveBeenCalled();
    });

    /** An ordinary action still resolves on the transport it always did. */
    test("leaves an ordinary computer-use action on host_cu", async () => {
      const { proxy, request } = proxyDouble();
      registerHubClient({
        hub: assistantEventHub,
        clientId: "win",
        interfaceId: "windows",
        capabilities: ["host_cu"],
        actorPrincipalId: ACTOR,
      });

      const result = await dispatchDesktopAction(
        context(proxy),
        "computer_use_click",
        { x: 10, y: 10 },
      );

      expect(result.isError).toBeFalsy();
      expect(request).toHaveBeenCalledTimes(1);
    });
  });
});

describe("Queued actions", () => {
  const CONV_ID = "surfaces-queued-emit-conv";

  /**
   * Minimal Conversation whose `enqueueMessage` behaves like the
   * real one on the queued path: it acks the accepted enqueue by emitting
   * `message_queued` on the caller-supplied `onEvent` sink, then reports
   * `queued: true`.
   */
  function makeQueuedContext(): Conversation {
    return asConversation({
      conversationId: CONV_ID,
      sendToClient: () => {},
      emit: () => {},
      pendingSurfaceActions: new Map<string, { surfaceType: SurfaceType }>(),
      lastSurfaceAction: new Map<
        string,
        { actionId: string; data?: Record<string, unknown> }
      >(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set<string>(),
      currentTurnSurfaces: [],
      isProcessing: () => true,
      enqueueMessage: (options) => {
        const requestId = options.requestId ?? "req-queued";
        options.onEvent?.({
          type: "message_queued",
          conversationId: CONV_ID,
          requestId,
          position: 1,
        });
        return { queued: true, requestId };
      },
      getQueueDepth: () => 1,
      processMessage: async () => "ok",
      withSurface: createSurfaceMutex(),
    });
  }

  describe("surface action queued path", () => {
    test("a queued surface action broadcasts exactly one message_queued", async () => {
      const ctx = makeQueuedContext();
      ctx.surfaceState.set("card-1", {
        surfaceType: "card",
        data: { title: "Test card" },
        title: "Test card",
        actions: [{ id: "confirm", label: "Confirm", style: "primary" }],
      });
      ctx.pendingSurfaceActions.set("card-1", { surfaceType: "card" });

      const received: AssistantEvent[] = [];
      const subscription = assistantEventHub.subscribe({
        type: "process",
        callback: (envelope: AssistantEventEnvelope) => {
          if (envelope.conversationId === CONV_ID) {
            received.push(envelope.message);
          }
        },
      });
      try {
        await handleSurfaceAction(ctx, "card-1", "confirm", {});
        // Hub delivery is asynchronous; give the publish chain a beat.
        await new Promise((r) => setTimeout(r, 20));

        const queuedEvents = received.filter(
          (e) => e.type === "message_queued",
        );
        expect(queuedEvents).toHaveLength(1);
        expect(queuedEvents[0]).toMatchObject({
          conversationId: CONV_ID,
          position: 1,
        });
      } finally {
        subscription.dispose();
      }
    });
  });
});

describe("Turn-end task progress", () => {
  /**
   * Tests for `settleRunningTaskProgressSurfaces`: the turn-end floor that keeps
   * a task_progress card from spinning after the turn it belonged to is over.
   *
   * Covers:
   * - A card or step still `in_progress` becomes `pending`, via a real
   *   `ui_surface_update` and the stored surface state.
   * - Steps already `completed` or `failed` keep their status; nothing is
   *   promoted to `completed`.
   * - A card in a terminal state, a card with no running step, and non-card /
   *   non-task_progress surfaces are left untouched.
   * - A card from an earlier turn (absent from `currentTurnSurfaces`) is settled
   *   too; the settle is idempotent.
   */

  const noopLogger = pino({ enabled: false });

  function makeContext(sent: AssistantEvent[] = []): Conversation {
    return asConversation({
      conversationId: "session-1",
      emit: (msg) => sent.push(msg),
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
      processMessage: async () => "ok",
      withSurface: createSurfaceMutex(),
    });
  }

  async function showTaskProgress(
    ctx: Conversation,
    templateData: Record<string, unknown>,
  ): Promise<string> {
    const result = await surfaceProxyResolver(ctx, "ui_show", {
      surface_type: "card",
      title: "Working",
      data: { template: "task_progress", templateData },
    });
    expect(result.isError).toBe(false);
    return z
      .looseObject({ surfaceId: z.string() })
      .parse(JSON.parse(result.content)).surfaceId;
  }

  function updatesFor(sent: AssistantEvent[], surfaceId: string) {
    return sent.filter(
      (msg): msg is UISurfaceUpdateEvent =>
        msg.type === "ui_surface_update" && msg.surfaceId === surfaceId,
    );
  }

  function storedTemplateData(
    ctx: Conversation,
    surfaceId: string,
  ): Record<string, unknown> {
    const stored = ctx.surfaceState.get(surfaceId);
    if (!stored || stored.surfaceType !== "card") {
      throw new Error(`no stored card for ${surfaceId}`);
    }
    return jsonObjectSchema.parse(stored.data.templateData);
  }

  describe("settleRunningTaskProgressSurfaces", () => {
    test("settles a running card and its running step to pending, keeping finished steps", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const surfaceId = await showTaskProgress(ctx, {
        title: "Send the follow-up",
        status: "in_progress",
        steps: [
          { label: "Draft email", status: "completed" },
          { label: "Send to contact", status: "in_progress" },
          { label: "Log it", status: "pending" },
          { label: "Archive", status: "failed" },
        ],
      });

      settleRunningTaskProgressSurfaces(ctx, noopLogger);

      const updates = updatesFor(sent, surfaceId);
      expect(updates).toHaveLength(1);
      const templateData = jsonObjectSchema.parse(updates[0].data.templateData);
      expect(templateData.status).toBe("pending");
      expect(templateData.steps).toEqual([
        { label: "Draft email", status: "completed" },
        { label: "Send to contact", status: "pending" },
        { label: "Log it", status: "pending" },
        { label: "Archive", status: "failed" },
      ]);
      expect(storedTemplateData(ctx, surfaceId)).toEqual(templateData);
    });

    test("settles a running step under a card whose own status is already terminal", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const surfaceId = await showTaskProgress(ctx, {
        status: "failed",
        steps: [{ label: "Only step", status: "in_progress" }],
      });

      settleRunningTaskProgressSurfaces(ctx, noopLogger);

      const templateData = storedTemplateData(ctx, surfaceId);
      expect(templateData.status).toBe("failed");
      expect(templateData.steps).toEqual([
        { label: "Only step", status: "pending" },
      ]);
    });

    test("leaves a card alone when nothing on it is running", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const completed = await showTaskProgress(ctx, {
        status: "completed",
        steps: [{ label: "Done", status: "completed" }],
      });
      const parked = await showTaskProgress(ctx, {
        status: "pending",
        steps: [{ label: "Later", status: "pending" }],
      });
      sent.length = 0;

      settleRunningTaskProgressSurfaces(ctx, noopLogger);

      expect(updatesFor(sent, completed)).toHaveLength(0);
      expect(updatesFor(sent, parked)).toHaveLength(0);
      expect(storedTemplateData(ctx, parked).status).toBe("pending");
    });

    test("ignores surfaces that are not task_progress cards", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const plainCard = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Note", body: "status: in_progress" },
      });
      const workResult = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "work_result",
        data: { status: "in_progress", summary: "Crunching" },
      });
      expect(plainCard.isError).toBe(false);
      expect(workResult.isError).toBe(false);
      sent.length = 0;

      settleRunningTaskProgressSurfaces(ctx, noopLogger);

      expect(
        sent.filter((msg) => msg.type === "ui_surface_update"),
      ).toHaveLength(0);
    });

    test("settles a card shown on an earlier turn and is idempotent", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const surfaceId = await showTaskProgress(ctx, {
        status: "in_progress",
        steps: [{ label: "Step", status: "in_progress" }],
      });
      // The prior turn's snapshot has been persisted and cleared.
      ctx.currentTurnSurfaces = [];
      sent.length = 0;

      settleRunningTaskProgressSurfaces(ctx, noopLogger);
      settleRunningTaskProgressSurfaces(ctx, noopLogger);

      expect(updatesFor(sent, surfaceId)).toHaveLength(1);
      const templateData = storedTemplateData(ctx, surfaceId);
      expect(templateData.status).toBe("pending");
      expect(templateData.steps).toEqual([
        { label: "Step", status: "pending" },
      ]);
    });

    test("a card shown with a pending status keeps it", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const surfaceId = await showTaskProgress(ctx, {
        status: "pending",
        steps: [{ label: "Step", status: "pending" }],
      });

      expect(storedTemplateData(ctx, surfaceId).status).toBe("pending");
    });
  });
});

describe("Standalone payloads", () => {
  /**
   * Regression tests locking the exact payload shapes emitted by the
   * standalone surface lifecycle (showStandaloneSurface + handleSurfaceAction).
   *
   * These tests verify that daemon-driven standalone surfaces (not LLM tool
   * invocations) produce wire messages matching the contracts that macOS/iOS/web
   * clients decode. Any payload shape drift here is a client compatibility break.
   *
   * Surface lifecycle under test:
   *   1. `ui_surface_show`    — daemon → client  (showStandaloneSurface)
   *   2. `ui_surface_action`  — client → daemon  (user click)
   *   3. `ui_surface_complete` — daemon → client (handleSurfaceAction resolving standalone)
   *
   * The Swift client decodes these via:
   *   - UiSurfaceShowMessage     (MessageTypes.swift)
   *   - UiSurfaceCompleteMessage (MessageTypes.swift)
   * and dispatches them in ChatActionHandler → ChatViewModel+SurfaceHandling.
   */

  let broadcastImpl: (msg: AssistantEvent) => void = () => {};
  beforeAll(() => {
    setBroadcastOverrideForTesting((msg: AssistantEvent) => broadcastImpl(msg));
  });
  afterAll(() => setBroadcastOverrideForTesting());

  const objectListSchema = z.array(jsonObjectSchema);

  // ── Helpers ──────────────────────────────────────────────────────────

  function createMockContext(
    overrides?: Partial<{
      hasNoClient: boolean;
      supportsDynamicUi: boolean;
      channel: string;
    }>,
  ): Conversation & {
    sentMessages: AssistantEvent[];
    enqueuedMessages: Array<{ content: string; requestId: string }>;
  } {
    const sentMessages: AssistantEvent[] = [];
    broadcastImpl = (msg: AssistantEvent) => sentMessages.push(msg);
    const enqueuedMessages: Array<{ content: string; requestId: string }> = [];

    return asConversation({
      conversationId: "payload-test-conv",
      assistantId: undefined,
      trustContext: undefined,
      channelCapabilities: overrides?.channel
        ? mockChannelCapabilities({
            channel: overrides.channel,
            supportsDynamicUi: overrides.supportsDynamicUi ?? true,
          })
        : undefined,
      sendToClient: (msg: AssistantEvent) => sentMessages.push(msg),
      emit: (msg: AssistantEvent) => sentMessages.push(msg),
      pendingSurfaceActions: new Map(),
      lastSurfaceAction: new Map(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set(),
      pendingStandaloneSurfaces: new Map(),
      currentTurnSurfaces: [],
      hostCuProxy: undefined,
      hasNoClient: overrides?.hasNoClient ?? false,
      isProcessing: () => false,
      enqueueMessage: (options) => {
        const resolvedId = options.requestId ?? "mock-request-id";
        enqueuedMessages.push({
          content: options.content,
          requestId: resolvedId,
        });
        return { queued: false, requestId: resolvedId };
      },
      getQueueDepth: () => 0,
      processMessage: async () => "msg-id",
      withSurface: createSurfaceMutex(),
      sentMessages,
      enqueuedMessages,
    });
  }

  type AnyRecord = Record<string, unknown>;

  function findByType(
    messages: AssistantEvent[],
    type: string,
  ): AnyRecord | undefined {
    return messages.find((m) => m.type === type);
  }

  function findAllByType(
    messages: AssistantEvent[],
    type: string,
  ): AnyRecord[] {
    return messages.filter((m) => m.type === type);
  }

  // ── Confirmation surface payload shapes ──────────────────────────────

  describe("standalone confirmation surface payload shapes", () => {
    test("ui_surface_show payload matches UiSurfaceShowMessage contract", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          title: "Delete project?",
          data: {
            message: "This will permanently delete the project and all data.",
            detail: "This action cannot be undone.",
            confirmLabel: "Delete",
            cancelLabel: "Keep",
            destructive: true,
          },
          actions: [
            { id: "confirm", label: "Delete", variant: "danger" },
            { id: "cancel", label: "Keep", variant: "secondary" },
          ],
          timeoutMs: 60_000,
        },
        "payload-surf-1",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      expect(showMsg).toBeDefined();

      // ── Fields the Swift UiSurfaceShowMessage struct decodes ──
      // These are the exact keys the client expects. Missing or renamed
      // keys will cause a decoding failure on the client.
      expect(showMsg!.type).toBe("ui_surface_show");
      expect(showMsg!.conversationId).toBe("payload-test-conv");
      expect(showMsg!.surfaceId).toBe("payload-surf-1");
      expect(showMsg!.surfaceType).toBe("confirmation");
      expect(showMsg!.title).toBe("Delete project?");
      expect(showMsg!.display).toBe("inline");

      // ── data field: ConfirmationSurfaceData ──
      const data = jsonObjectSchema.parse(showMsg!.data);
      expect(data.message).toBe(
        "This will permanently delete the project and all data.",
      );
      expect(data.detail).toBe("This action cannot be undone.");
      expect(data.confirmLabel).toBe("Delete");
      expect(data.cancelLabel).toBe("Keep");
      expect(data.destructive).toBe(true);

      // ── actions array: SurfaceAction[] ──
      const actions = objectListSchema.parse(showMsg!.actions);
      expect(actions).toHaveLength(2);
      expect(actions[0].id).toBe("confirm");
      expect(actions[0].label).toBe("Delete");
      expect(actions[0].style).toBe("destructive"); // "danger" maps to "destructive"
      expect(actions[1].id).toBe("cancel");
      expect(actions[1].label).toBe("Keep");
      expect(actions[1].style).toBe("secondary");

      // Resolve to avoid dangling timer
      await handleSurfaceAction(ctx, "payload-surf-1", "confirm");
      await resultPromise;
    });

    test("ui_surface_complete payload on confirm matches UiSurfaceCompleteMessage contract", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: {
            message: "Proceed with deployment?",
            confirmLabel: "Deploy",
            cancelLabel: "Abort",
          },
          timeoutMs: 60_000,
        },
        "payload-surf-2",
      );

      // Clear show messages
      ctx.sentMessages.length = 0;

      // Simulate user clicking confirm with submitted data
      await handleSurfaceAction(ctx, "payload-surf-2", "confirm", {
        environment: "production",
      });
      await resultPromise;

      const completeMsg = findByType(ctx.sentMessages, "ui_surface_complete");
      expect(completeMsg).toBeDefined();

      // ── Fields the Swift UiSurfaceCompleteMessage struct decodes ──
      expect(completeMsg!.type).toBe("ui_surface_complete");
      expect(completeMsg!.conversationId).toBe("payload-test-conv");
      expect(completeMsg!.surfaceId).toBe("payload-surf-2");
      expect(typeof completeMsg!.summary).toBe("string");
      expect(completeMsg!.summary).toBe('User chose: "Deploy"');
      // submittedData should contain the action data from the user click
      expect(completeMsg!.submittedData).toEqual({ environment: "production" });
    });

    test("ui_surface_complete payload on cancel matches UiSurfaceCompleteMessage contract", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: {
            message: "Discard changes?",
            cancelLabel: "Keep editing",
          },
          timeoutMs: 60_000,
        },
        "payload-surf-3",
      );

      ctx.sentMessages.length = 0;

      await handleSurfaceAction(ctx, "payload-surf-3", "cancel");
      await resultPromise;

      const completeMsg = findByType(ctx.sentMessages, "ui_surface_complete");
      expect(completeMsg).toBeDefined();

      expect(completeMsg!.type).toBe("ui_surface_complete");
      expect(completeMsg!.conversationId).toBe("payload-test-conv");
      expect(completeMsg!.surfaceId).toBe("payload-surf-3");
      expect(completeMsg!.summary).toBe('User chose: "Keep editing"');
      // No submittedData on cancel without explicit data
      expect(completeMsg!.submittedData).toBeUndefined();
    });

    test("ui_surface_complete on timeout matches UiSurfaceCompleteMessage contract", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: { message: "Quick confirm" },
          timeoutMs: 50,
        },
        "payload-surf-4",
      );

      await resultPromise;

      const completeMsg = findByType(ctx.sentMessages, "ui_surface_complete");
      expect(completeMsg).toBeDefined();

      expect(completeMsg!.type).toBe("ui_surface_complete");
      expect(completeMsg!.conversationId).toBe("payload-test-conv");
      expect(completeMsg!.surfaceId).toBe("payload-surf-4");
      expect(completeMsg!.summary).toBe("Timed out");
      // No submittedData on timeout
      expect(completeMsg!).not.toHaveProperty("submittedData");
    });
  });

  // ── Form surface payload shapes ──────────────────────────────────────

  describe("standalone form surface payload shapes", () => {
    test("ui_surface_show payload for form matches UiSurfaceShowMessage contract", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Configure settings",
          data: {
            description: "Adjust your preferences below.",
            fields: [
              {
                id: "name",
                type: "text",
                label: "Display Name",
                placeholder: "Enter your name",
                required: true,
              },
              {
                id: "theme",
                type: "select",
                label: "Theme",
                options: [
                  { label: "Light", value: "light" },
                  { label: "Dark", value: "dark" },
                ],
                defaultValue: "dark",
              },
              {
                id: "notifications",
                type: "toggle",
                label: "Enable notifications",
                defaultValue: true,
              },
            ],
            submitLabel: "Save",
          },
          timeoutMs: 60_000,
        },
        "payload-surf-form-1",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      expect(showMsg).toBeDefined();

      // ── Core wire fields ──
      expect(showMsg!.type).toBe("ui_surface_show");
      expect(showMsg!.conversationId).toBe("payload-test-conv");
      expect(showMsg!.surfaceId).toBe("payload-surf-form-1");
      expect(showMsg!.surfaceType).toBe("form");
      expect(showMsg!.title).toBe("Configure settings");
      expect(showMsg!.display).toBe("inline");

      // ── data field: FormSurfaceData ──
      const data = jsonObjectSchema.parse(showMsg!.data);
      expect(data.description).toBe("Adjust your preferences below.");
      expect(data.submitLabel).toBe("Save");

      const fields = objectListSchema.parse(data.fields);
      expect(fields).toHaveLength(3);

      // Text field
      expect(fields[0].id).toBe("name");
      expect(fields[0].type).toBe("text");
      expect(fields[0].label).toBe("Display Name");
      expect(fields[0].placeholder).toBe("Enter your name");
      expect(fields[0].required).toBe(true);

      // Select field
      expect(fields[1].id).toBe("theme");
      expect(fields[1].type).toBe("select");
      expect(fields[1].label).toBe("Theme");
      expect(fields[1].options).toEqual([
        { label: "Light", value: "light" },
        { label: "Dark", value: "dark" },
      ]);
      expect(fields[1].defaultValue).toBe("dark");

      // Toggle field
      expect(fields[2].id).toBe("notifications");
      expect(fields[2].type).toBe("toggle");
      expect(fields[2].label).toBe("Enable notifications");
      expect(fields[2].defaultValue).toBe(true);

      // Resolve to avoid dangling timer
      await handleSurfaceAction(ctx, "payload-surf-form-1", "submit", {
        name: "Alice",
      });
      await resultPromise;
    });

    test("ui_surface_complete payload on form submit matches UiSurfaceCompleteMessage contract", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "User info",
          data: {
            fields: [
              { id: "email", type: "text", label: "Email", required: true },
              { id: "age", type: "number", label: "Age" },
            ],
          },
          timeoutMs: 60_000,
        },
        "payload-surf-form-2",
      );

      ctx.sentMessages.length = 0;

      await handleSurfaceAction(ctx, "payload-surf-form-2", "submit", {
        email: "alice@example.com",
        age: 30,
      });
      await resultPromise;

      const completeMsg = findByType(ctx.sentMessages, "ui_surface_complete");
      expect(completeMsg).toBeDefined();

      expect(completeMsg!.type).toBe("ui_surface_complete");
      expect(completeMsg!.conversationId).toBe("payload-test-conv");
      expect(completeMsg!.surfaceId).toBe("payload-surf-form-2");
      expect(completeMsg!.summary).toBe("Submitted");
      expect(completeMsg!.submittedData).toEqual({
        email: "alice@example.com",
        age: 30,
      });
    });

    test("form dismiss action resolves as cancelled with correct payload", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          data: { fields: [{ id: "x", type: "text", label: "X" }] },
          timeoutMs: 60_000,
        },
        "payload-surf-form-3",
      );

      ctx.sentMessages.length = 0;

      await handleSurfaceAction(ctx, "payload-surf-form-3", "dismiss");
      const result = await resultPromise;

      // Standalone result
      expect(result.status).toBe("cancelled");
      expect(result.surfaceId).toBe("payload-surf-form-3");
      expect(result.actionId).toBe("dismiss");

      // Client-facing ui_surface_complete
      const completeMsg = findByType(ctx.sentMessages, "ui_surface_complete");
      expect(completeMsg).toBeDefined();
      expect(completeMsg!.surfaceId).toBe("payload-surf-form-3");
      expect(typeof completeMsg!.summary).toBe("string");
    });
  });

  // ── Cross-surface contract invariants ────────────────────────────────

  describe("standalone surface contract invariants", () => {
    test("standalone surfaces never enqueue LLM messages", async () => {
      const ctx = createMockContext();

      // Confirmation flow
      const p1 = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: { message: "Yes?" },
          timeoutMs: 60_000,
        },
        "invariant-surf-1",
      );
      await handleSurfaceAction(ctx, "invariant-surf-1", "confirm");
      await p1;

      // Form flow
      const p2 = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          data: { fields: [] },
          timeoutMs: 60_000,
        },
        "invariant-surf-2",
      );
      await handleSurfaceAction(ctx, "invariant-surf-2", "submit", {
        val: "test",
      });
      await p2;

      // No messages should have been enqueued to the LLM for standalone surfaces
      expect(ctx.enqueuedMessages).toHaveLength(0);
    });

    test("every ui_surface_show has required fields for Swift deserialization", async () => {
      const ctx = createMockContext();

      const p1 = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: { message: "A?" },
          timeoutMs: 60_000,
        },
        "schema-surf-1",
      );

      const p2 = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          data: { fields: [] },
          timeoutMs: 60_000,
        },
        "schema-surf-2",
      );

      const showMessages = findAllByType(ctx.sentMessages, "ui_surface_show");
      expect(showMessages).toHaveLength(2);

      for (const msg of showMessages) {
        // Required fields per UiSurfaceShowMessage(Decodable) in MessageTypes.swift:
        //   conversationId: String? — present (nullable but present)
        //   surfaceId: String       — required
        //   surfaceType: String     — required
        //   data: AnyCodable        — required
        expect(msg).toHaveProperty("conversationId");
        expect(typeof msg.surfaceId).toBe("string");
        expect(typeof msg.surfaceType).toBe("string");
        expect(msg.data).toBeDefined();
        expect(msg.data).not.toBeNull();
      }

      // Cleanup
      await handleSurfaceAction(ctx, "schema-surf-1", "confirm");
      await handleSurfaceAction(ctx, "schema-surf-2", "submit", {});
      await p1;
      await p2;
    });

    test("every ui_surface_complete has required fields for Swift deserialization", async () => {
      const ctx = createMockContext();

      const p1 = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: { message: "B?" },
          timeoutMs: 60_000,
        },
        "schema-surf-3",
      );
      await handleSurfaceAction(ctx, "schema-surf-3", "confirm");
      await p1;

      const p2 = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          data: { fields: [] },
          timeoutMs: 60_000,
        },
        "schema-surf-4",
      );
      await handleSurfaceAction(ctx, "schema-surf-4", "submit", { k: "v" });
      await p2;

      const completeMessages = findAllByType(
        ctx.sentMessages,
        "ui_surface_complete",
      );
      expect(completeMessages.length).toBeGreaterThanOrEqual(2);

      for (const msg of completeMessages) {
        // Required fields per UiSurfaceCompleteMessage(Decodable) in MessageTypes.swift:
        //   conversationId: String? — present (nullable but present)
        //   surfaceId: String       — required
        //   summary: String         — required
        //   submittedData: [String: AnyCodable]? — optional
        expect(msg).toHaveProperty("conversationId");
        expect(typeof msg.surfaceId).toBe("string");
        expect(typeof msg.summary).toBe("string");
        expect(msg.summary).not.toBe("");
      }
    });

    test("standalone surface cleanup leaves no stale state", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: { message: "Clean?" },
          timeoutMs: 60_000,
        },
        "cleanup-surf-1",
      );

      // Verify state exists before action
      expect(ctx.pendingStandaloneSurfaces!.has("cleanup-surf-1")).toBe(true);
      expect(ctx.surfaceState.has("cleanup-surf-1")).toBe(true);

      await handleSurfaceAction(ctx, "cleanup-surf-1", "confirm");
      await resultPromise;

      // After resolution, all related state maps should be clean
      expect(ctx.pendingStandaloneSurfaces!.has("cleanup-surf-1")).toBe(false);
      expect(ctx.surfaceState.has("cleanup-surf-1")).toBe(false);
      expect(ctx.pendingSurfaceActions.has("cleanup-surf-1")).toBe(false);
      expect(ctx.lastSurfaceAction.has("cleanup-surf-1")).toBe(false);
      expect(ctx.accumulatedSurfaceState.has("cleanup-surf-1")).toBe(false);
      expect(ctx.surfaceUndoStacks.has("cleanup-surf-1")).toBe(false);
    });

    test("action variant mapping: danger → destructive, unset → secondary", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "confirmation",
          data: { message: "Variants?" },
          actions: [
            { id: "a", label: "Primary", variant: "primary" },
            { id: "b", label: "Danger", variant: "danger" },
            { id: "c", label: "Secondary", variant: "secondary" },
            { id: "d", label: "Default" }, // no variant
          ],
          timeoutMs: 60_000,
        },
        "variant-surf-1",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      const actions = objectListSchema.parse(showMsg!.actions);

      // Verify the mapping matches what Swift SurfaceActionButton expects:
      //   "primary" → "primary"
      //   "danger" → "destructive"
      //   "secondary" → "secondary"
      //   undefined → "secondary" (default)
      expect(actions[0].style).toBe("primary");
      expect(actions[1].style).toBe("destructive");
      expect(actions[2].style).toBe("secondary");
      expect(actions[3].style).toBe("secondary");

      await handleSurfaceAction(ctx, "variant-surf-1", "a");
      await resultPromise;
    });
  });

  // ── Completion summary consistency ───────────────────────────────────

  describe("buildCompletionSummary for standalone surfaces", () => {
    test("confirmation confirm with custom label", () => {
      expect(
        buildCompletionSummary(
          "confirmation",
          "confirm",
          {},
          { confirmLabel: "Yes, proceed" },
        ),
      ).toBe('User chose: "Yes, proceed"');
    });

    test("confirmation confirm without custom label", () => {
      expect(buildCompletionSummary("confirmation", "confirm", {}, {})).toBe(
        "Confirmed",
      );
    });

    test("confirmation cancel with custom label", () => {
      expect(
        buildCompletionSummary(
          "confirmation",
          "cancel",
          {},
          { cancelLabel: "Never mind" },
        ),
      ).toBe('User chose: "Never mind"');
    });

    test("confirmation cancel without custom label", () => {
      expect(buildCompletionSummary("confirmation", "cancel", {}, {})).toBe(
        "Cancelled",
      );
    });

    test("form submit", () => {
      expect(buildCompletionSummary("form", "submit", { k: "v" })).toBe(
        "Submitted",
      );
    });

    test("confirmation deny with custom cancelLabel uses the label", () => {
      expect(
        buildCompletionSummary(
          "confirmation",
          "deny",
          {},
          { cancelLabel: "Keep" },
        ),
      ).toBe('User chose: "Keep"');
    });

    test("confirmation deny without custom label returns Denied", () => {
      expect(buildCompletionSummary("confirmation", "deny", {}, {})).toBe(
        "Denied",
      );
    });

    test("unknown action ID is passed through", () => {
      expect(buildCompletionSummary("confirmation", "reject", {}, {})).toBe(
        "User selected: reject",
      );
    });
  });

  // ── Multi-page form payload shapes ───────────────────────────────────

  describe("standalone multi-page form payload shapes", () => {
    test("multi-page form preserves pages and pageLabels in emitted payload", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Setup Wizard",
          data: {
            description: "Complete the setup steps.",
            fields: [],
            pages: [
              {
                id: "page-1",
                title: "Personal Info",
                description: "Enter your personal details.",
                fields: [
                  {
                    id: "name",
                    type: "text",
                    label: "Full Name",
                    required: true,
                  },
                  { id: "email", type: "text", label: "Email", required: true },
                ],
              },
              {
                id: "page-2",
                title: "Preferences",
                fields: [
                  {
                    id: "theme",
                    type: "select",
                    label: "Theme",
                    options: [
                      { label: "Light", value: "light" },
                      { label: "Dark", value: "dark" },
                    ],
                  },
                  {
                    id: "notifications",
                    type: "toggle",
                    label: "Enable notifications",
                  },
                ],
              },
            ],
            pageLabels: {
              next: "Continue",
              back: "Go Back",
              submit: "Finish Setup",
            },
            submitLabel: "Finish Setup",
          },
          timeoutMs: 60_000,
        },
        "payload-surf-multipage-1",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      expect(showMsg).toBeDefined();

      // Core wire fields
      expect(showMsg!.surfaceType).toBe("form");
      expect(showMsg!.title).toBe("Setup Wizard");

      // data field: FormSurfaceData with pages
      const data = jsonObjectSchema.parse(showMsg!.data);
      expect(data.description).toBe("Complete the setup steps.");
      expect(data.submitLabel).toBe("Finish Setup");

      // pages should be preserved exactly
      const pages = objectListSchema.parse(data.pages);
      expect(pages).toBeDefined();
      expect(pages).toHaveLength(2);
      expect(pages[0].id).toBe("page-1");
      expect(pages[0].title).toBe("Personal Info");
      expect(pages[0].description).toBe("Enter your personal details.");
      expect(objectListSchema.parse(pages[0].fields)).toHaveLength(2);
      expect(pages[1].id).toBe("page-2");
      expect(pages[1].title).toBe("Preferences");
      expect(objectListSchema.parse(pages[1].fields)).toHaveLength(2);

      // pageLabels should be preserved exactly
      const pageLabels = jsonObjectSchema.parse(data.pageLabels);
      expect(pageLabels).toBeDefined();
      expect(pageLabels.next).toBe("Continue");
      expect(pageLabels.back).toBe("Go Back");
      expect(pageLabels.submit).toBe("Finish Setup");

      // fields should still be a valid array (defensive normalization)
      expect(Array.isArray(data.fields)).toBe(true);

      // Resolve to avoid dangling timer
      await handleSurfaceAction(ctx, "payload-surf-multipage-1", "submit", {
        name: "Alice",
        email: "alice@example.com",
        theme: "dark",
        notifications: true,
      });
      await resultPromise;
    });

    test("pages-only form (no top-level fields) normalizes fields to empty array", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Wizard",
          data: {
            pages: [
              {
                id: "p1",
                title: "Step 1",
                fields: [{ id: "x", type: "text", label: "X" }],
              },
            ],
            pageLabels: { next: "Next", submit: "Done" },
          },
          timeoutMs: 60_000,
        },
        "payload-surf-pages-only",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      const data = jsonObjectSchema.parse(showMsg!.data);

      // pages should be preserved
      expect(data.pages).toBeDefined();
      expect(objectListSchema.parse(data.pages)).toHaveLength(1);

      // pageLabels should be preserved
      expect(data.pageLabels).toEqual({ next: "Next", submit: "Done" });

      // fields should default to empty array (defensive normalization)
      expect(data.fields).toEqual([]);

      // Resolve to avoid dangling timer
      await handleSurfaceAction(ctx, "payload-surf-pages-only", "submit", {
        x: "val",
      });
      await resultPromise;
    });

    test("multi-page form submit resolves correctly end-to-end", async () => {
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Multi-Step",
          data: {
            pages: [
              {
                id: "p1",
                title: "Step 1",
                fields: [{ id: "a", type: "text", label: "A" }],
              },
              {
                id: "p2",
                title: "Step 2",
                fields: [{ id: "b", type: "number", label: "B" }],
              },
            ],
            pageLabels: { next: "Next", back: "Previous", submit: "Complete" },
          },
          timeoutMs: 60_000,
        },
        "payload-surf-multipage-submit",
      );

      ctx.sentMessages.length = 0;

      await handleSurfaceAction(
        ctx,
        "payload-surf-multipage-submit",
        "submit",
        {
          a: "hello",
          b: 42,
        },
      );
      const result = await resultPromise;

      // Result should be submitted with the form data
      expect(result.status).toBe("submitted");
      expect(result.submittedData).toEqual({ a: "hello", b: 42 });

      // ui_surface_complete should have been emitted
      const completeMsg = findByType(ctx.sentMessages, "ui_surface_complete");
      expect(completeMsg).toBeDefined();
      expect(completeMsg!.summary).toBe("Submitted");
      expect(completeMsg!.submittedData).toEqual({ a: "hello", b: 42 });
    });
  });

  // ── Forward-compatible additive keys (regression) ────────────────────

  describe("standalone form forward-compatible payload preservation", () => {
    test("additive keys not in FormSurfaceData are preserved through the pipeline", async () => {
      // Regression test: the form surface pipeline must preserve all keys from
      // the input data — including ones not declared in FormSurfaceData (e.g.
      // keys added in newer protocol versions) — so that forward-compatible
      // clients can consume them.
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Future Form",
          data: {
            description: "A form with future keys.",
            fields: [{ id: "f1", type: "text", label: "Field 1" }],
            submitLabel: "Go",
            // Hypothetical future keys that the protocol may add
            futureStringField: "hello",
            futureNumberField: 99,
            futureBooleanField: true,
            futureObjectField: { nested: "value", count: 3 },
            futureArrayField: ["a", "b", "c"],
          },
          timeoutMs: 60_000,
        },
        "payload-surf-forward-compat",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      const data = jsonObjectSchema.parse(showMsg!.data);

      // Known FormSurfaceData fields should be present
      expect(data.description).toBe("A form with future keys.");
      expect(data.submitLabel).toBe("Go");
      expect(objectListSchema.parse(data.fields)).toHaveLength(1);

      // Future additive keys must NOT be dropped
      expect(data.futureStringField).toBe("hello");
      expect(data.futureNumberField).toBe(99);
      expect(data.futureBooleanField).toBe(true);
      expect(data.futureObjectField).toEqual({ nested: "value", count: 3 });
      expect(data.futureArrayField).toEqual(["a", "b", "c"]);

      // Resolve to avoid dangling timer
      await handleSurfaceAction(
        ctx,
        "payload-surf-forward-compat",
        "submit",
        {},
      );
      await resultPromise;
    });

    test("existing single-page form behavior is unchanged", async () => {
      // Ensure the refactored code does not regress the basic single-page
      // form path that existed before the pages/pageLabels fix.
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Simple Form",
          data: {
            description: "A basic form.",
            fields: [
              { id: "name", type: "text", label: "Name", required: true },
              { id: "age", type: "number", label: "Age" },
            ],
            submitLabel: "Submit",
          },
          timeoutMs: 60_000,
        },
        "payload-surf-simple-form",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      const data = jsonObjectSchema.parse(showMsg!.data);

      expect(data.description).toBe("A basic form.");
      expect(data.submitLabel).toBe("Submit");
      expect(objectListSchema.parse(data.fields)).toHaveLength(2);
      expect(objectListSchema.parse(data.fields)[0].id).toBe("name");
      expect(objectListSchema.parse(data.fields)[0].required).toBe(true);
      expect(objectListSchema.parse(data.fields)[1].id).toBe("age");

      // pages/pageLabels should not be present for single-page forms
      expect(data.pages).toBeUndefined();
      expect(data.pageLabels).toBeUndefined();

      // Resolve to avoid dangling timer
      await handleSurfaceAction(ctx, "payload-surf-simple-form", "submit", {
        name: "Bob",
        age: 25,
      });
      await resultPromise;
    });

    test("form with neither fields nor pages normalizes fields to empty array", async () => {
      // Defensive normalization: an empty/missing form payload should still
      // produce a valid FormSurfaceData with an empty fields array rather
      // than undefined or a missing key.
      const ctx = createMockContext();

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "payload-test-conv",
          surfaceType: "form",
          title: "Empty Form",
          data: {
            description: "No fields at all.",
          },
          timeoutMs: 60_000,
        },
        "payload-surf-empty-form",
      );

      const showMsg = findByType(ctx.sentMessages, "ui_surface_show");
      const data = jsonObjectSchema.parse(showMsg!.data);

      expect(data.description).toBe("No fields at all.");
      // fields must always be a valid array — never undefined
      expect(Array.isArray(data.fields)).toBe(true);
      expect(data.fields).toEqual([]);

      // Resolve to avoid dangling timer
      await handleSurfaceAction(ctx, "payload-surf-empty-form", "submit", {});
      await resultPromise;
    });
  });
});

describe("Standalone surfaces", () => {
  let broadcastImpl: (msg: AssistantEvent) => void = () => {};
  beforeAll(() => {
    setBroadcastOverrideForTesting((msg: AssistantEvent) => broadcastImpl(msg));
  });
  afterAll(() => setBroadcastOverrideForTesting());

  // ── Helpers ──────────────────────────────────────────────────────────

  /**
   * Build a minimal Conversation stub for testing standalone
   * surface lifecycle. Only the fields accessed by the standalone surface
   * functions are populated.
   */
  function createMockContext(
    overrides?: Partial<{
      hasNoClient: boolean;
      supportsDynamicUi: boolean;
      channel: string;
    }>,
  ): Conversation & {
    sentMessages: AssistantEvent[];
    enqueuedMessages: Array<{ content: string; requestId: string }>;
  } {
    const sentMessages: AssistantEvent[] = [];
    broadcastImpl = (msg: AssistantEvent) => sentMessages.push(msg);
    const enqueuedMessages: Array<{ content: string; requestId: string }> = [];

    return asConversation({
      conversationId: "test-conv-1",
      assistantId: undefined,
      trustContext: undefined,
      channelCapabilities: overrides?.channel
        ? mockChannelCapabilities({
            channel: overrides.channel,
            supportsDynamicUi: overrides.supportsDynamicUi ?? true,
          })
        : undefined,
      sendToClient: (msg: AssistantEvent) => sentMessages.push(msg),
      emit: (msg: AssistantEvent) => sentMessages.push(msg),
      pendingSurfaceActions: new Map(),
      lastSurfaceAction: new Map(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set(),
      pendingStandaloneSurfaces: new Map(),
      recentlyCompletedStandaloneSurfaces: new Map(),
      currentTurnSurfaces: [],
      hostCuProxy: undefined,
      hasNoClient: overrides?.hasNoClient ?? false,
      isProcessing: () => false,
      enqueueMessage: (options) => {
        const resolvedId = options.requestId ?? "mock-request-id";
        enqueuedMessages.push({
          content: options.content,
          requestId: resolvedId,
        });
        return { queued: false, requestId: resolvedId };
      },
      getQueueDepth: () => 0,
      processMessage: async () => "msg-id",
      withSurface: createSurfaceMutex(),
      sentMessages,
      enqueuedMessages,
    });
  }

  // ── canShowInteractiveUi ─────────────────────────────────────────────

  describe("canShowInteractiveUi", () => {
    test("returns true when client is connected and no channel caps", () => {
      expect(
        canShowInteractiveUi({
          hasNoClient: false,
          channelCapabilities: undefined,
        }),
      ).toBe(true);
    });

    test("returns false when hasNoClient is true", () => {
      expect(
        canShowInteractiveUi({
          hasNoClient: true,
          channelCapabilities: undefined,
        }),
      ).toBe(false);
    });

    test("returns false when channel does not support dynamic UI", () => {
      expect(
        canShowInteractiveUi({
          hasNoClient: false,
          channelCapabilities: mockChannelCapabilities({
            channel: "sms",
            supportsDynamicUi: false,
          }),
        }),
      ).toBe(false);
    });

    test("returns true when channel supports dynamic UI", () => {
      expect(
        canShowInteractiveUi({
          hasNoClient: false,
          channelCapabilities: mockChannelCapabilities({
            channel: "web",
            supportsDynamicUi: true,
          }),
        }),
      ).toBe(true);
    });
  });

  // ── showStandaloneSurface ────────────────────────────────────────────

  describe("showStandaloneSurface", () => {
    let timers: ReturnType<typeof setTimeout>[] = [];

    beforeEach(() => {
      timers = [];
    });

    afterEach(() => {
      // Safety cleanup of any lingering timers
      for (const t of timers) {
        clearTimeout(t);
      }
    });

    test("fails closed when no client is connected", async () => {
      const ctx = createMockContext({ hasNoClient: true });
      const result = await showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Are you sure?" },
        },
        "surf-1",
      );

      expect(result.status).toBe("cancelled");
      expect(result.surfaceId).toBe("surf-1");
      // No ui_surface_show should have been emitted
      expect(ctx.sentMessages).toHaveLength(0);
      // No pending entries
      expect(ctx.pendingStandaloneSurfaces!.size).toBe(0);
    });

    test("fails closed when channel does not support dynamic UI", async () => {
      const ctx = createMockContext({
        channel: "sms",
        supportsDynamicUi: false,
      });
      const result = await showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Are you sure?" },
        },
        "surf-2",
      );

      expect(result.status).toBe("cancelled");
      expect(ctx.pendingStandaloneSurfaces!.size).toBe(0);
    });

    test("emits ui_surface_show and registers pending entry", async () => {
      const ctx = createMockContext();

      // Start the surface request (it will block until action or timeout)
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          title: "Confirm action",
          data: { message: "Are you sure?" },
          actions: [
            { id: "confirm", label: "Yes", variant: "primary" },
            { id: "cancel", label: "No", variant: "secondary" },
          ],
          timeoutMs: 60_000,
        },
        "surf-3",
      );

      // Pending entry should be registered
      expect(ctx.pendingStandaloneSurfaces!.has("surf-3")).toBe(true);
      // Surface state should be stored
      expect(ctx.surfaceState.has("surf-3")).toBe(true);
      // ui_surface_show should have been emitted
      expect(ctx.sentMessages.length).toBeGreaterThanOrEqual(1);
      const showMsg = ctx.sentMessages.find(
        (m) => m.type === "ui_surface_show",
      );
      expect(showMsg).toBeDefined();
      expect(showMsg?.surfaceId).toBe("surf-3");
      expect(showMsg?.surfaceType).toBe("confirmation");
      expect(showMsg?.title).toBe("Confirm action");

      // Resolve by simulating user action via handleSurfaceAction
      await handleSurfaceAction(ctx, "surf-3", "confirm", {});

      const result = await resultPromise;
      expect(result.status).toBe("submitted");
      expect(result.surfaceId).toBe("surf-3");
      expect(result.actionId).toBe("confirm");
    });

    test("resolves with submitted status on confirm action", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Proceed?" },
          timeoutMs: 60_000,
        },
        "surf-4",
      );

      await handleSurfaceAction(ctx, "surf-4", "confirm", { extra: "data" });
      const result = await resultPromise;

      expect(result.status).toBe("submitted");
      expect(result.actionId).toBe("confirm");
      expect(result.submittedData).toEqual({ extra: "data" });
    });

    test("resolves with cancelled status on cancel action", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Proceed?" },
          timeoutMs: 60_000,
        },
        "surf-5",
      );

      await handleSurfaceAction(ctx, "surf-5", "cancel");
      const result = await resultPromise;

      expect(result.status).toBe("cancelled");
      expect(result.actionId).toBe("cancel");
    });

    test("resolves with timed_out status on timeout", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Quick!" },
          timeoutMs: 50, // Very short timeout for test
        },
        "surf-6",
      );

      const result = await resultPromise;
      expect(result.status).toBe("timed_out");
      expect(result.surfaceId).toBe("surf-6");
    });

    test("timeout emits ui_surface_complete to dismiss the client surface", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Quick!" },
          timeoutMs: 50, // Very short timeout for test
        },
        "surf-6b",
      );

      await resultPromise;

      // The timeout handler should emit ui_surface_complete so the client
      // dismisses the surface and prevents stale interactions.
      const completeMsg = ctx.sentMessages.find(
        (m): m is Extract<AssistantEvent, { type: "ui_surface_complete" }> =>
          m.type === "ui_surface_complete" && m.surfaceId === "surf-6b",
      );
      expect(completeMsg).toBeDefined();
      expect(completeMsg?.conversationId).toBe("test-conv-1");
      expect(completeMsg?.summary).toBe("Timed out");
    });

    test("timeout still resolves when emit throws", async () => {
      const ctx = createMockContext();
      let showEmitted = false;
      broadcastImpl = (msg: AssistantEvent) => {
        const type = msg.type;
        if (type === "ui_surface_show") {
          showEmitted = true;
          ctx.sentMessages.push(msg);
          return;
        }
        if (type === "ui_surface_complete") {
          throw new Error("emit failed");
        }
      };

      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Quick!" },
          timeoutMs: 50,
        },
        "surf-emit-err",
      );

      const result = await resultPromise;
      expect(showEmitted).toBe(true);
      // Despite the emit error, the promise should resolve with timed_out
      expect(result.status).toBe("timed_out");
      expect(result.surfaceId).toBe("surf-emit-err");
      // Cleanup should still have happened
      expect(ctx.pendingStandaloneSurfaces!.has("surf-emit-err")).toBe(false);
      expect(ctx.surfaceState.has("surf-emit-err")).toBe(false);
    });

    test("late action after timeout is silently dropped — not forwarded to LLM", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Quick!" },
          timeoutMs: 50,
        },
        "surf-6c",
      );

      // Wait for timeout to fire
      const result = await resultPromise;
      expect(result.status).toBe("timed_out");

      // Verify the server-side state is fully cleaned up after timeout.
      expect(ctx.pendingStandaloneSurfaces!.has("surf-6c")).toBe(false);
      expect(ctx.surfaceState.has("surf-6c")).toBe(false);
      expect(ctx.pendingSurfaceActions.has("surf-6c")).toBe(false);

      // The surfaceId should now be in the tombstone set.
      expect(ctx.recentlyCompletedStandaloneSurfaces!.has("surf-6c")).toBe(
        true,
      );

      // Now simulate a late user click after the surface has timed out.
      // Without the tombstone guard, this would fall through to the
      // history-restored path and enqueue a message to the LLM.
      await handleSurfaceAction(ctx, "surf-6c", "confirm", {});

      // No messages should have been enqueued to the LLM
      expect(ctx.enqueuedMessages).toHaveLength(0);
    });

    test("late action after user-resolved surface is silently dropped", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Proceed?" },
          timeoutMs: 60_000,
        },
        "surf-6d",
      );

      // User confirms — resolves the surface
      await handleSurfaceAction(ctx, "surf-6d", "confirm");
      const result = await resultPromise;
      expect(result.status).toBe("submitted");

      // Tombstone should be recorded
      expect(ctx.recentlyCompletedStandaloneSurfaces!.has("surf-6d")).toBe(
        true,
      );

      // A duplicate/late click arrives — must be silently dropped
      await handleSurfaceAction(ctx, "surf-6d", "confirm", {});

      // No messages should have been enqueued to the LLM
      expect(ctx.enqueuedMessages).toHaveLength(0);
    });

    test("consumed callback does NOT trigger LLM follow-up", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Proceed?" },
          timeoutMs: 60_000,
        },
        "surf-7",
      );

      await handleSurfaceAction(ctx, "surf-7", "confirm");
      await resultPromise;

      // Verify no messages were enqueued to the LLM
      expect(ctx.enqueuedMessages).toHaveLength(0);
    });

    test("emits ui_surface_complete on user action", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "Proceed?" },
          timeoutMs: 60_000,
        },
        "surf-8",
      );

      await handleSurfaceAction(ctx, "surf-8", "confirm", { answer: "yes" });
      await resultPromise;

      const completeMsg = ctx.sentMessages.find(
        (m) => m.type === "ui_surface_complete",
      );
      expect(completeMsg).toBeDefined();
      expect(completeMsg?.surfaceId).toBe("surf-8");
      expect(completeMsg?.conversationId).toBe("test-conv-1");
    });
  });

  // ── cleanupStandaloneSurface ─────────────────────────────────────────

  describe("cleanupStandaloneSurface", () => {
    test("clears timer, pending entry, and all surface state", () => {
      const ctx = createMockContext();
      const timer = setTimeout(() => {}, 60_000);

      ctx.pendingStandaloneSurfaces!.set("surf-c1", {
        resolve: () => {},
        timer,
        surfaceType: "confirmation",
      });
      ctx.surfaceState.set("surf-c1", {
        surfaceType: "confirmation",
        data: { message: "test" },
      });
      ctx.pendingSurfaceActions.set("surf-c1", { surfaceType: "confirmation" });
      ctx.lastSurfaceAction.set("surf-c1", { actionId: "confirm" });
      ctx.accumulatedSurfaceState.set("surf-c1", { key: "val" });
      ctx.surfaceUndoStacks.set("surf-c1", ["old"]);

      cleanupStandaloneSurface(ctx, "surf-c1");

      expect(ctx.pendingStandaloneSurfaces!.has("surf-c1")).toBe(false);
      expect(ctx.surfaceState.has("surf-c1")).toBe(false);
      expect(ctx.pendingSurfaceActions.has("surf-c1")).toBe(false);
      expect(ctx.lastSurfaceAction.has("surf-c1")).toBe(false);
      expect(ctx.accumulatedSurfaceState.has("surf-c1")).toBe(false);
      expect(ctx.surfaceUndoStacks.has("surf-c1")).toBe(false);

      // Tombstone should be recorded for the completed surface
      expect(ctx.recentlyCompletedStandaloneSurfaces!.has("surf-c1")).toBe(
        true,
      );

      // Cleanup the timer and tombstone timer ourselves for the test
      clearTimeout(timer);
      const tombstoneTimer =
        ctx.recentlyCompletedStandaloneSurfaces!.get("surf-c1");
      if (tombstoneTimer) {
        clearTimeout(tombstoneTimer);
      }
    });

    test("is idempotent — safe to call multiple times", () => {
      const ctx = createMockContext();
      // Call on a surfaceId that was never registered
      cleanupStandaloneSurface(ctx, "nonexistent");
      // No error should be thrown, no state should change
      expect(ctx.pendingStandaloneSurfaces!.size).toBe(0);
      expect(ctx.surfaceState.size).toBe(0);
    });
  });

  // ── Cleanup on dispose path ──────────────────────────────────────────

  describe("standalone surface cleanup on conversation dispose", () => {
    test("all pending standalone surfaces are cancelled on dispose", async () => {
      const ctx = createMockContext();
      const results: InteractiveUiResult[] = [];

      // Start two standalone surfaces
      const p1 = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "First?" },
          timeoutMs: 60_000,
        },
        "surf-d1",
      );
      const p2 = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "form",
          data: { fields: [] },
          timeoutMs: 60_000,
        },
        "surf-d2",
      );

      expect(ctx.pendingStandaloneSurfaces!.size).toBe(2);

      // Simulate conversation dispose — cancel all pending with dismiss
      // notifications, matching the Conversation.dispose() implementation.
      for (const [surfaceId, entry] of ctx.pendingStandaloneSurfaces!) {
        clearTimeout(entry.timer);
        broadcastImpl({
          type: "ui_surface_dismiss",
          conversationId: ctx.conversationId,
          surfaceId,
        });
        entry.resolve({ status: "cancelled", surfaceId });
      }
      ctx.pendingStandaloneSurfaces!.clear();

      results.push(await p1, await p2);

      expect(results[0].status).toBe("cancelled");
      expect(results[0].surfaceId).toBe("surf-d1");
      expect(results[1].status).toBe("cancelled");
      expect(results[1].surfaceId).toBe("surf-d2");
      expect(ctx.pendingStandaloneSurfaces!.size).toBe(0);
    });

    test("dispose emits ui_surface_dismiss for each pending surface", async () => {
      const ctx = createMockContext();

      // Start two standalone surfaces
      const p1 = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "confirmation",
          data: { message: "First?" },
          timeoutMs: 60_000,
        },
        "surf-d3",
      );
      const p2 = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "form",
          data: { fields: [] },
          timeoutMs: 60_000,
        },
        "surf-d4",
      );

      // Clear sentMessages so we only see dispose-related messages
      ctx.sentMessages.length = 0;

      // Simulate the dispose path (matching Conversation.dispose())
      for (const [surfaceId, entry] of ctx.pendingStandaloneSurfaces!) {
        clearTimeout(entry.timer);
        broadcastImpl({
          type: "ui_surface_dismiss",
          conversationId: ctx.conversationId,
          surfaceId,
        });
        entry.resolve({ status: "cancelled", surfaceId });
      }
      ctx.pendingStandaloneSurfaces!.clear();

      await p1;
      await p2;

      // Verify a ui_surface_dismiss was emitted for each surface
      const dismissMessages = ctx.sentMessages.filter(
        (m) => m.type === "ui_surface_dismiss",
      );
      expect(dismissMessages).toHaveLength(2);
      const dismissedIds = dismissMessages.map((m) => m.surfaceId).sort();
      expect(dismissedIds).toEqual(["surf-d3", "surf-d4"]);
    });
  });

  // ── Form surface type ────────────────────────────────────────────────

  describe("standalone form surface", () => {
    test("resolves with submitted data on submit action", async () => {
      const ctx = createMockContext();
      const resultPromise = showStandaloneSurface(
        ctx,
        {
          conversationId: "test-conv-1",
          surfaceType: "form",
          title: "Enter details",
          data: {
            fields: [
              { id: "name", type: "text", label: "Name", required: true },
            ],
          },
          timeoutMs: 60_000,
        },
        "surf-f1",
      );

      // Verify surface state was created correctly for form type
      const state = ctx.surfaceState.get("surf-f1");
      expect(state?.surfaceType).toBe("form");

      await handleSurfaceAction(ctx, "surf-f1", "submit", { name: "Alice" });
      const result = await resultPromise;

      expect(result.status).toBe("submitted");
      expect(result.submittedData).toEqual({ name: "Alice" });

      // Cleanup should be complete
      expect(ctx.pendingStandaloneSurfaces!.has("surf-f1")).toBe(false);
      expect(ctx.surfaceState.has("surf-f1")).toBe(false);
    });
  });
});

describe("State updates", () => {
  /**
   * Build a minimal Conversation for testing.
   * Tracks calls to enqueueMessage and processMessage so tests can assert
   * whether an LLM turn was triggered.
   */
  function makeContext(opts?: { sent?: AssistantEvent[] }): Conversation & {
    enqueueCalls: Array<{ content: string; requestId: string }>;
    processCalls: Array<{ content: string; requestId?: string }>;
  } {
    const sent = opts?.sent ?? [];
    const enqueueCalls: Array<{ content: string; requestId: string }> = [];
    const processCalls: Array<{ content: string; requestId?: string }> = [];

    return asConversation({
      conversationId: "test-session",
      emit: (msg) => sent.push(msg),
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
      enqueueMessage: (options) => {
        const resolvedId = options.requestId ?? "mock-request-id";
        enqueueCalls.push({ content: options.content, requestId: resolvedId });
        return { queued: false, requestId: resolvedId };
      },
      getQueueDepth: () => 0,
      processMessage: async (options) => {
        processCalls.push({
          content: options.content,
          requestId: options.requestId,
        });
        return "ok";
      },
      withSurface: createSurfaceMutex(),
      enqueueCalls,
      processCalls,
    });
  }

  /** Register a dynamic_page surface in the context so state_update is accepted. */
  function registerDynamicPage(ctx: Conversation, surfaceId: string): void {
    ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "dynamic_page" });
    ctx.surfaceState.set(surfaceId, {
      surfaceType: "dynamic_page",
      data: { html: "<div>test</div>" },
    });
  }

  describe("state_update silent accumulation", () => {
    test("accumulates state from multiple calls via shallow merge", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      handleSurfaceAction(ctx, "surface-1", "state_update", { page: 2 });
      handleSurfaceAction(ctx, "surface-1", "state_update", {
        selectedTab: "overview",
      });
      handleSurfaceAction(ctx, "surface-1", "state_update", { page: 5 });

      const accumulated = ctx.accumulatedSurfaceState.get("surface-1");
      expect(accumulated).toEqual({ page: 5, selectedTab: "overview" });
    });

    test("ignores calls with undefined data", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      handleSurfaceAction(ctx, "surface-1", "state_update", { count: 1 });
      handleSurfaceAction(ctx, "surface-1", "state_update", undefined);

      const accumulated = ctx.accumulatedSurfaceState.get("surface-1");
      expect(accumulated).toEqual({ count: 1 });
    });

    test("does not accumulate for non-dynamic_page surfaces", () => {
      const ctx = makeContext();
      // Register as a table surface instead of dynamic_page
      ctx.pendingSurfaceActions.set("surface-table", { surfaceType: "table" });
      ctx.surfaceState.set("surface-table", {
        surfaceType: "table",
        data: {
          columns: [],
          rows: [],
        },
      });

      handleSurfaceAction(ctx, "surface-table", "state_update", { page: 1 });

      const accumulated = ctx.accumulatedSurfaceState.get("surface-table");
      expect(accumulated).toBeUndefined();
    });
  });

  describe("state_update does not trigger LLM", () => {
    test("does not call enqueueMessage or processMessage", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      handleSurfaceAction(ctx, "surface-1", "state_update", {
        currentSlide: 3,
      });

      expect(ctx.enqueueCalls).toHaveLength(0);
      expect(ctx.processCalls).toHaveLength(0);
    });

    test("does not add to surfaceActionRequestIds", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      handleSurfaceAction(ctx, "surface-1", "state_update", { zoom: 1.5 });

      expect(ctx.surfaceActionRequestIds.size).toBe(0);
    });
  });

  describe("accumulated state injection into reactive actions", () => {
    test("subsequent reactive action includes accumulated state in message content", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      // Accumulate some state
      handleSurfaceAction(ctx, "surface-1", "state_update", { page: 3 });
      handleSurfaceAction(ctx, "surface-1", "state_update", {
        selectedItem: "item-42",
      });

      // Fire a reactive action (e.g. "save")
      handleSurfaceAction(ctx, "surface-1", "save");

      // The enqueueMessage call should include the accumulated state
      expect(ctx.enqueueCalls).toHaveLength(1);
      const content = ctx.enqueueCalls[0].content;
      expect(content).toContain("Accumulated surface state:");
      expect(content).toContain('"page":3');
      expect(content).toContain('"selectedItem":"item-42"');
    });

    test("empty accumulated state is not appended", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      // Fire a reactive action without any prior state_update
      handleSurfaceAction(ctx, "surface-1", "refresh");

      expect(ctx.enqueueCalls).toHaveLength(1);
      const content = ctx.enqueueCalls[0].content;
      expect(content).not.toContain("Accumulated surface state:");
    });
  });

  describe("per-surface state isolation", () => {
    test("accumulated state from surface A does not appear in surface B reactive action", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-a");
      registerDynamicPage(ctx, "surface-b");

      // Accumulate state only on surface A
      handleSurfaceAction(ctx, "surface-a", "state_update", {
        filterA: "active",
      });

      // Fire a reactive action on surface B
      handleSurfaceAction(ctx, "surface-b", "submit");

      expect(ctx.enqueueCalls).toHaveLength(1);
      const content = ctx.enqueueCalls[0].content;
      expect(content).not.toContain("filterA");
      expect(content).not.toContain("Accumulated surface state:");
    });

    test("each surface maintains its own accumulated state", () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-a");
      registerDynamicPage(ctx, "surface-b");

      handleSurfaceAction(ctx, "surface-a", "state_update", { page: 1 });
      handleSurfaceAction(ctx, "surface-b", "state_update", { page: 99 });

      expect(ctx.accumulatedSurfaceState.get("surface-a")).toEqual({ page: 1 });
      expect(ctx.accumulatedSurfaceState.get("surface-b")).toEqual({
        page: 99,
      });
    });
  });

  describe("cleanup on dismiss", () => {
    test("ui_dismiss clears accumulated state for the surface", async () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");

      // Accumulate state
      handleSurfaceAction(ctx, "surface-1", "state_update", { dirty: true });
      expect(ctx.accumulatedSurfaceState.get("surface-1")).toEqual({
        dirty: true,
      });

      // Dismiss via surfaceProxyResolver (ui_dismiss)
      await surfaceProxyResolver(ctx, "ui_dismiss", {
        surface_id: "surface-1",
      });

      // Accumulated state should be cleared
      expect(ctx.accumulatedSurfaceState.has("surface-1")).toBe(false);
    });

    test("ui_dismiss does not affect other surfaces accumulated state", async () => {
      const ctx = makeContext();
      registerDynamicPage(ctx, "surface-1");
      registerDynamicPage(ctx, "surface-2");

      handleSurfaceAction(ctx, "surface-1", "state_update", { x: 1 });
      handleSurfaceAction(ctx, "surface-2", "state_update", { y: 2 });

      await surfaceProxyResolver(ctx, "ui_dismiss", {
        surface_id: "surface-1",
      });

      expect(ctx.accumulatedSurfaceState.has("surface-1")).toBe(false);
      expect(ctx.accumulatedSurfaceState.get("surface-2")).toEqual({ y: 2 });
    });
  });

  describe("ui_update preserves client-owned keys the daemon schema omits", () => {
    test("a valid patch keeps unmodeled keys on the merged, sent, and stored data", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext({ sent });
      // A document_preview whose stored data carries `content`/`mimeType`
      // (read by the client renderer, not modeled by the daemon schema).
      // Built the way history restore produces it (verbatim client-owned keys).
      ctx.surfaceState.set(
        "doc-1",
        restoreSurfaceStateEntry({
          surfaceType: "document_preview",
          data: {
            title: "Notes",
            surfaceId: "doc-real",
            content: "# Heading",
            mimeType: "text/markdown",
          },
        }),
      );

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "doc-1",
        data: { title: "Notes (edited)" },
      });
      expect(result.isError).toBe(false);

      // Stored state keeps the unmodeled keys and applies the patch.
      expect(ctx.surfaceState.get("doc-1")?.data).toEqual({
        title: "Notes (edited)",
        surfaceId: "doc-real",
        content: "# Heading",
        mimeType: "text/markdown",
      });

      // The update sent to the client also carries them verbatim.
      const update = sent.find((m) => m.type === "ui_surface_update");
      expect(update).toBeDefined();
      expect(update?.data).toEqual({
        title: "Notes (edited)",
        surfaceId: "doc-real",
        content: "# Heading",
        mimeType: "text/markdown",
      });
    });
  });

  describe("ui_update on a restored unknown surface type", () => {
    test("forwards the merge opaquely instead of throwing on the schema registry", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext({ sent });
      // Restore preserves an unknown-but-non-empty surfaceType verbatim (a
      // newer/custom client-rendered surface). Indexing SURFACE_DATA_SCHEMAS with
      // it would read `undefined` and throw — the update must forward opaquely.
      ctx.surfaceState.set(
        "future-1",
        restoreSurfaceStateEntry({
          surfaceType: "future_widget",
          data: { title: "Widget", customField: 42 },
        }),
      );

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "future-1",
        data: { title: "Widget (edited)" },
      });
      expect(result.isError).toBe(false);

      // The unknown type is preserved and the merge applied verbatim.
      const stored = ctx.surfaceState.get("future-1");
      expect(stored).toMatchObject({ surfaceType: "future_widget" });
      expect(stored?.data).toEqual({
        title: "Widget (edited)",
        customField: 42,
      });

      const update = sent.find((m) => m.type === "ui_surface_update");
      expect(update).toBeDefined();
      expect(update?.data).toEqual({
        title: "Widget (edited)",
        customField: 42,
      });
    });

    test("also syncs the current-turn snapshot so the two persist writers agree", async () => {
      const ctx = makeContext();
      ctx.surfaceState.set(
        "future-1",
        restoreSurfaceStateEntry({
          surfaceType: "future_widget",
          data: { title: "Widget", customField: 42 },
        }),
      );
      // The surface is also tracked in the current turn: the turn-end persist
      // loop writes `currentTurnSurfaces[i].data` to the same ui_surface block
      // that the debounced persist writes. If this snapshot were left stale for
      // an opaquely-forwarded (unknown-type) update, the two writers would race
      // on divergent data.
      ctx.currentTurnSurfaces.push({
        surfaceId: "future-1",
        ...restoreSurfaceStateEntry({
          surfaceType: "future_widget",
          data: { title: "Widget", customField: 42 },
        }),
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "future-1",
        data: { title: "Widget (edited)" },
      });
      expect(result.isError).toBe(false);

      // The current-turn snapshot reflects the update, matching surfaceState.
      expect(ctx.currentTurnSurfaces[0]?.data).toEqual({
        title: "Widget (edited)",
        customField: 42,
      });
    });
  });

  describe("ui_update normalizes modeled fields for known surface types", () => {
    test("a malformed dynamic_page html patch is stored as its schema-coerced string", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext({ sent });
      ctx.surfaceState.set("page-1", {
        surfaceType: "dynamic_page",
        data: { html: "<p>original</p>" },
      });

      // A malformed patch: `html` as a non-string. The tolerant schema
      // (`z.string().catch("")`) accepts it, so the update must not revert — but
      // the stored/sent value must be the coerced string, never the raw object,
      // or later `truncateHtml(...).slice()` on the stored html would crash.
      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "page-1",
        data: { html: { unexpected: "object" } },
      });
      expect(result.isError).toBe(false);

      const storedData = ctx.surfaceState.get("page-1")?.data;
      const storedHtml =
        storedData && "html" in storedData ? storedData.html : undefined;
      expect(typeof storedHtml).toBe("string");

      const update = sent.find((m) => m.type === "ui_surface_update");
      expect(update).toBeDefined();
      expect(update?.data).toMatchObject({ html: expect.any(String) });
    });
  });
});

describe("Table actions", () => {
  /**
   * Build a minimal Conversation for testing table surface actions.
   * Tracks calls to enqueueMessage and processMessage so tests can assert
   * whether an LLM turn was triggered with the correct content.
   */
  function makeContext(): Conversation & {
    enqueueCalls: Array<{
      content: string;
      requestId: string;
      attachments: unknown[];
      surfaceId?: string;
      displayContent?: string;
    }>;
    processCalls: Array<{
      content: string;
      requestId?: string;
      attachments: unknown[];
      surfaceId?: string;
      displayContent?: string;
    }>;
    sentMessages: AssistantEvent[];
  } {
    const enqueueCalls: Array<{
      content: string;
      requestId: string;
      attachments: unknown[];
      surfaceId?: string;
      displayContent?: string;
    }> = [];
    const processCalls: Array<{
      content: string;
      requestId?: string;
      attachments: unknown[];
      surfaceId?: string;
      displayContent?: string;
    }> = [];
    const sentMessages: AssistantEvent[] = [];

    return asConversation({
      conversationId: "test-convo",
      emit: (msg) => sentMessages.push(msg),
      pendingSurfaceActions: new Map<string, { surfaceType: SurfaceType }>(),
      lastSurfaceAction: new Map<
        string,
        { actionId: string; data?: Record<string, unknown> }
      >(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set<string>(),
      currentTurnSurfaces: [],
      isProcessing: () => false,
      enqueueMessage: (options) => {
        enqueueCalls.push({
          content: options.content,
          requestId: options.requestId ?? "enq-req",
          attachments: options.attachments ?? [],
          surfaceId: options.activeSurfaceId,
          displayContent: options.displayContent,
        });
        return { queued: false, requestId: options.requestId ?? "enq-req" };
      },
      getQueueDepth: () => 0,
      processMessage: async (options) => {
        processCalls.push({
          content: options.content,
          requestId: options.requestId,
          attachments: options.attachments,
          surfaceId: options.activeSurfaceId,
          displayContent: options.displayContent,
        });
        return "ok";
      },
      withSurface: createSurfaceMutex(),
      enqueueCalls,
      processCalls,
      sentMessages,
    });
  }

  /**
   * Register a table surface with selectionMode and action buttons,
   * mimicking what surfaceProxyResolver does for ui_show with await_action.
   */
  function registerTableSurface(
    ctx: Conversation,
    surfaceId: string,
    opts?: {
      selectionMode?: "single" | "multiple" | "none";
      rows?: Array<{
        id: string;
        cells: Record<string, string>;
        selectable?: boolean;
      }>;
      actions?: Array<{
        id: string;
        label: string;
        style?: string;
        data?: Record<string, unknown>;
      }>;
    },
  ): void {
    const rows = opts?.rows ?? [
      {
        id: "r1",
        cells: { from: "alice@example.com", subject: "Meeting" },
        selectable: true,
      },
      {
        id: "r2",
        cells: { from: "bob@example.com", subject: "Update" },
        selectable: true,
      },
      {
        id: "r3",
        cells: { from: "carol@example.com", subject: "Invoice" },
        selectable: true,
      },
    ];
    const actions = opts?.actions ?? [
      { id: "archive", label: "Archive Selected", style: "primary" },
      { id: "delete", label: "Delete Selected", style: "destructive" },
    ];

    const data = {
      columns: [
        { id: "from", label: "From" },
        { id: "subject", label: "Subject" },
      ],
      rows,
      selectionMode: opts?.selectionMode ?? "multiple",
    };

    ctx.surfaceState.set(surfaceId, {
      surfaceType: "table",
      data,
      title: "Test Table",
      actions,
    });

    ctx.pendingSurfaceActions.set(surfaceId, { surfaceType: "table" });
  }

  describe("table surface action with selectedIds", () => {
    test("action button click with selectedIds triggers LLM message", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-1");

      await handleSurfaceAction(ctx, "table-1", "archive", {
        selectedIds: ["r1", "r3"],
      });

      // Should trigger processMessage (not enqueued since not processing)
      expect(ctx.processCalls).toHaveLength(1);
      const msg = ctx.processCalls[0];

      // Content should include action summary
      expect(msg.content).toContain("[User action on table surface:");

      // Content should include selectedIds in action data
      expect(msg.content).toContain("selectedIds");
      expect(msg.content).toContain("r1");
      expect(msg.content).toContain("r3");

      // Content should include deselection description (r2 was not selected)
      expect(msg.content).toContain("Deselected items");
      expect(msg.content).toContain("bob@example.com");

      // Should NOT contain alice or carol in deselection (they were selected)
      expect(msg.content).not.toContain("alice@example.com");
      expect(msg.content).not.toContain("carol@example.com");
    });

    test("action button click without selectedIds still triggers LLM message", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-2");

      await handleSurfaceAction(ctx, "table-2", "archive", undefined);

      expect(ctx.processCalls).toHaveLength(1);
      expect(ctx.processCalls[0].content).toContain(
        "[User action on table surface:",
      );
    });

    test("selectedIds are included via action data merge", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-3");

      await handleSurfaceAction(ctx, "table-3", "archive", {
        selectedIds: ["r2"],
      });

      expect(ctx.processCalls).toHaveLength(1);
      const content = ctx.processCalls[0].content;

      // Action data should contain selectedIds
      expect(content).toContain('"selectedIds":["r2"]');

      // Deselection should show r1 and r3 (not selected)
      expect(content).toContain("Deselected items");
      expect(content).toContain("alice@example.com");
      expect(content).toContain("carol@example.com");
    });

    test("pending surface action is cleared after processing", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-4");

      expect(ctx.pendingSurfaceActions.has("table-4")).toBe(true);

      await handleSurfaceAction(ctx, "table-4", "archive", {
        selectedIds: ["r1"],
      });

      // Non-dynamic_page pending entries are cleared after action
      expect(ctx.pendingSurfaceActions.has("table-4")).toBe(false);
    });

    test("action with stored action data merges with client data", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-5", {
        actions: [
          {
            id: "archive",
            label: "Archive",
            style: "primary",
            data: { destination: "archive-folder" },
          },
        ],
      });

      await handleSurfaceAction(ctx, "table-5", "archive", {
        selectedIds: ["r1", "r2"],
      });

      expect(ctx.processCalls).toHaveLength(1);
      const content = ctx.processCalls[0].content;

      // Both stored action data and client data should be present
      expect(content).toContain("destination");
      expect(content).toContain("archive-folder");
      expect(content).toContain("selectedIds");
    });

    test("relay_prompt action on table includes selectedIds context", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-6", {
        actions: [
          {
            id: "relay_prompt",
            label: "Archive",
            style: "primary",
            data: { prompt: "Archive these selected items" },
          },
        ],
      });

      await handleSurfaceAction(ctx, "table-6", "relay_prompt", {
        selectedIds: ["r1"],
      });

      expect(ctx.processCalls).toHaveLength(1);
      const content = ctx.processCalls[0].content;

      // relay_prompt should use the prompt as content
      expect(content).toContain("Archive these selected items");

      // Should also include deselection context
      expect(content).toContain("Deselected items");
    });

    test("selection_changed action is non-terminal and does not trigger LLM", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-7");

      await handleSurfaceAction(ctx, "table-7", "selection_changed", {
        selectedIds: ["r1", "r2"],
      });

      expect(ctx.enqueueCalls).toHaveLength(0);
      expect(ctx.processCalls).toHaveLength(0);

      // Pending surface should still be present (not consumed)
      expect(ctx.pendingSurfaceActions.has("table-7")).toBe(true);
    });

    test("all rows selected produces no deselection description", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-8");

      await handleSurfaceAction(ctx, "table-8", "archive", {
        selectedIds: ["r1", "r2", "r3"],
      });

      expect(ctx.processCalls).toHaveLength(1);
      const content = ctx.processCalls[0].content;

      // No deselection when all are selected
      expect(content).not.toContain("Deselected items");
    });

    test("displayContent is set for non-relay actions", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-9");

      await handleSurfaceAction(ctx, "table-9", "archive", {
        selectedIds: ["r1"],
      });

      expect(ctx.processCalls).toHaveLength(1);
      // displayContent should be set for non-relay actions
      expect(ctx.processCalls[0].displayContent).toBeDefined();
    });

    test("surfaceId is forwarded to processMessage", async () => {
      const ctx = makeContext();
      registerTableSurface(ctx, "table-10");

      await handleSurfaceAction(ctx, "table-10", "archive", {
        selectedIds: ["r1"],
      });

      expect(ctx.processCalls).toHaveLength(1);
      expect(ctx.processCalls[0].surfaceId).toBe("table-10");
    });
  });
});

describe("Task progress", () => {
  function makeContext(
    sent: AssistantEvent[] = [],
    channelCapabilities?: { channel: string; supportsDynamicUi: boolean },
    opts?: { hasNoClient?: boolean },
  ): Conversation {
    return asConversation({
      conversationId: "session-1",
      channelCapabilities:
        channelCapabilities && mockChannelCapabilities(channelCapabilities),
      emit: (msg) => sent.push(msg),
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
      hasNoClient: opts?.hasNoClient ?? false,
      isProcessing: () => false,
      enqueueMessage: () => ({ queued: false, requestId: "req-1" }),
      getQueueDepth: () => 0,
      processMessage: async () => "ok",
      withSurface: createSurfaceMutex(),
    });
  }

  describe("task_progress surface compatibility", () => {
    test("blocks ui_show when channel lacks dynamic UI support", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "phone",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Blocked", body: "blocked" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_show is unavailable on channel "phone"',
      );
      expect(sent).toHaveLength(0);
    });

    test("persists a clientless choice from a non-rendering channel without waiting", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(
        sent,
        {
          channel: "phone",
          supportsDynamicUi: false,
        },
        { hasNoClient: true },
      );

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "choice",
        title: "Choose a focus",
        data: {
          options: [
            { id: "inbox", title: "Inbox" },
            { id: "calendar", title: "Calendar" },
          ],
        },
      });

      expect(result.isError).toBe(false);
      expect(result.yieldToUser).toBeUndefined();
      const { surfaceId } = z
        .looseObject({ surfaceId: z.string() })
        .parse(JSON.parse(result.content));
      expect(
        ctx.currentTurnSurfaces.some((s) => s.surfaceId === surfaceId),
      ).toBe(true);
      expect(ctx.pendingSurfaceActions.has(surfaceId)).toBe(false);
      expect(sent.some((msg) => msg.type === "ui_surface_show")).toBe(true);
    });

    test("persists a clientless update in the current-turn surface snapshot", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(
        sent,
        {
          channel: "phone",
          supportsDynamicUi: false,
        },
        { hasNoClient: true },
      );
      const shown = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Background work",
        data: {
          template: "task_progress",
          templateData: { status: "in_progress", steps: [] },
        },
      });
      const { surfaceId } = z
        .looseObject({ surfaceId: z.string() })
        .parse(JSON.parse(shown.content));

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: surfaceId,
        data: { templateData: { status: "completed" } },
      });

      expect(result.isError).toBe(false);
      const card = ctx.currentTurnSurfaces.find(
        (s) => s.surfaceId === surfaceId,
      );
      assert(card?.surfaceType === "card");
      expect(jsonObjectSchema.parse(card.data.templateData).status).toBe(
        "completed",
      );
    });

    test("blocks ui_update when channel lacks dynamic UI support", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "telegram",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "surface-1",
        data: { status: "completed" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_update is unavailable on channel "telegram"',
      );
      expect(sent).toHaveLength(0);
    });

    test("allows Slack ui_show for task_progress card when dynamic UI is otherwise disabled", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Working",
        template: "task_progress",
        templateData: {
          status: "in_progress",
          steps: [{ label: "Start", status: "in_progress" }],
        },
      });

      expect(result.isError).toBe(false);
      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "card") {
        return;
      }
      expect(showMessage.data.template).toBe("task_progress");
    });

    test("blocks Slack ui_show for non-task_progress card when dynamic UI is disabled", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Blocked",
        data: { title: "Blocked", body: "not progress" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_show is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
    });

    test("blocks Slack ui_show when normalized card data is not task_progress", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Blocked",
        template: "task_progress",
        data: { title: "Blocked", body: "not progress", template: "plain" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_show is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
    });

    test("blocks Slack ui_show for non-card task_progress input when dynamic UI is disabled", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "dynamic_page",
        title: "Blocked",
        data: { template: "task_progress", html: "<p>Blocked</p>" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_show is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
    });

    test("ui_show maps legacy top-level task_progress fields into card data", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Ordering from DoorDash",
        data: {},
        template: "task_progress",
        templateData: {
          status: "in_progress",
          steps: [
            { label: "Search restaurants", status: "in_progress" },
            { label: "Browse menu", status: "pending" },
          ],
        },
      });

      expect(result.isError).toBe(false);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "card") {
        return;
      }

      const card = showMessage.data;
      expect(card.template).toBe("task_progress");
      expect(card.title).toBe("Ordering from DoorDash");
      expect(card.body).toBe("");
      expect(jsonObjectSchema.parse(card.templateData).status).toBe(
        "in_progress",
      );
    });

    test("ui_show fills well-formed templateData for a stepless task_progress card", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Researching",
        template: "task_progress",
        data: {},
      });

      expect(result.isError).toBe(false);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "card") {
        return;
      }

      const card = showMessage.data;
      expect(card.template).toBe("task_progress");
      const templateData = jsonObjectSchema.parse(card.templateData);
      expect(templateData.status).toBe("in_progress");
      expect(templateData.title).toBe("Researching");
      expect(templateData.steps).toEqual([]);
    });

    test("ui_show coerces invalid status and malformed steps on a task_progress card", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Building",
        template: "task_progress",
        templateData: {
          status: "working",
          steps: [
            { label: "Valid step" },
            { title: "Aliased label", status: "completed" },
            { status: "in_progress" },
            "not an object",
          ],
        },
      });

      expect(result.isError).toBe(false);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "card") {
        return;
      }

      const templateData = jsonObjectSchema.parse(
        showMessage.data.templateData,
      );
      expect(templateData.status).toBe("in_progress");
      const steps = z.array(jsonObjectSchema).parse(templateData.steps);
      expect(steps).toHaveLength(2);
      expect(steps[0]).toEqual({ label: "Valid step", status: "pending" });
      expect(steps[1]).toEqual({
        title: "Aliased label",
        label: "Aliased label",
        status: "completed",
      });
    });

    test("ui_show normalizes top-level dynamic_page fields into data", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "dynamic_page",
        title: "My Slides",
        html: "<h1>Hello</h1>",
        preview: { title: "Slides", subtitle: "3 slides about Apple" },
      });

      expect(result.isError).toBe(false);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "dynamic_page") {
        return;
      }

      const page = showMessage.data;
      expect(page.html).toBe("<h1>Hello</h1>");
      expect(page.preview).toEqual({
        title: "Slides",
        subtitle: "3 slides about Apple",
      });
    });

    test("ui_show supports file_upload surfaces directly", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "file_upload",
        title: "Upload a receipt",
        data: {
          prompt: "Share the receipt PDF",
          acceptedTypes: ["application/pdf"],
          maxFiles: 1,
        },
      });

      expect(result.isError).toBe(false);
      expect(result.yieldToUser).toBe(true);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "file_upload") {
        return;
      }

      expect(showMessage.title).toBe("Upload a receipt");
      expect(showMessage.data).toEqual({
        prompt: "Share the receipt PDF",
        acceptedTypes: ["application/pdf"],
        maxFiles: 1,
      });
      expect(ctx.pendingSurfaceActions.get(showMessage.surfaceId)).toEqual({
        surfaceType: "file_upload",
      });
    });

    test("ui_show file_upload normalizes a comma-joined acceptedTypes string", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      // The model may emit acceptedTypes as a comma-joined string; the renderer
      // calls `.join`/`.some` on it, so the daemon hands the client a clean array.
      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "file_upload",
        title: "Upload a receipt",
        data: {
          prompt: "Share the receipt",
          acceptedTypes: "image/*, application/pdf",
        },
      });

      expect(result.isError).toBe(false);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "file_upload") {
        return;
      }

      expect(showMessage.data.acceptedTypes).toEqual([
        "image/*",
        "application/pdf",
      ]);
    });

    test("ui_show dynamic_page uses data.html when properly nested", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "dynamic_page",
        title: "My Slides",
        data: { html: "<h1>Nested</h1>" },
      });

      expect(result.isError).toBe(false);

      const showMessage = sent.find(
        (msg): msg is UiSurfaceShow => msg.type === "ui_surface_show",
      );
      expect(showMessage).toBeDefined();
      if (!showMessage || showMessage.surfaceType !== "dynamic_page") {
        return;
      }

      const page = showMessage.data;
      expect(page.html).toBe("<h1>Nested</h1>");
    });

    test("ui_update normalizes top-level task_progress fields into templateData", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);
      const existingCard: CardSurfaceData = {
        title: "Ordering from DoorDash",
        body: "",
        template: "task_progress",
        templateData: {
          title: "Ordering from DoorDash",
          status: "in_progress",
          steps: [
            { label: "Search restaurants", status: "completed" },
            { label: "Browse menu", status: "in_progress" },
            { label: "Add to cart", status: "pending" },
          ],
        },
      };

      ctx.surfaceState.set("surface-1", {
        surfaceType: "card",
        data: existingCard,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "surface-1",
        data: {
          status: "completed",
        },
      });

      expect(result.isError).toBe(false);

      const updateMessage = sent.find(
        (msg): msg is UISurfaceUpdateEvent => msg.type === "ui_surface_update",
      );
      expect(updateMessage).toBeDefined();
      if (!updateMessage) {
        return;
      }

      const updatedCard: CardSurfaceData & Record<string, unknown> =
        updateMessage.data;
      expect(updatedCard.template).toBe("task_progress");
      expect("status" in updatedCard).toBe(false);
      const templateData = jsonObjectSchema.parse(updatedCard.templateData);
      expect(templateData.status).toBe("completed");
      expect(Array.isArray(templateData.steps)).toBe(true);
    });

    test("allows Slack ui_update for stored task_progress card when dynamic UI is disabled", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });
      ctx.surfaceState.set("surface-1", {
        surfaceType: "card",
        data: {
          title: "Working",
          body: "",
          template: "task_progress",
          templateData: { status: "in_progress", steps: [] },
        } satisfies CardSurfaceData,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "surface-1",
        data: { status: "completed" },
      });

      expect(result.isError).toBe(false);
      const updateMessage = sent.find(
        (msg): msg is UISurfaceUpdateEvent => msg.type === "ui_surface_update",
      );
      expect(updateMessage).toBeDefined();
      if (!updateMessage) {
        return;
      }
      const templateData = jsonObjectSchema.parse(
        updateMessage.data.templateData,
      );
      expect(templateData.status).toBe("completed");
    });

    test("blocks Slack ui_update when stored surface is not a task_progress card", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });
      ctx.surfaceState.set("surface-1", {
        surfaceType: "card",
        data: { title: "Plain", body: "No progress" } satisfies CardSurfaceData,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "surface-1",
        data: { body: "still blocked" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_update is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
    });

    test("blocks Slack ui_update that would convert a plain card to task_progress", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });
      ctx.surfaceState.set("surface-1", {
        surfaceType: "card",
        data: { title: "Plain", body: "No progress" } satisfies CardSurfaceData,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "surface-1",
        data: {
          template: "task_progress",
          templateData: { status: "in_progress", steps: [] },
        },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_update is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
    });

    test("blocks Slack ui_update that would change task_progress card template", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });
      ctx.surfaceState.set("surface-1", {
        surfaceType: "card",
        data: {
          title: "Working",
          body: "",
          template: "task_progress",
          templateData: { status: "in_progress", steps: [] },
        } satisfies CardSurfaceData,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "surface-1",
        data: { template: "plain", body: "now a plain card" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_update is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
      expect(ctx.surfaceState.get("surface-1")?.data).toHaveProperty(
        "template",
        "task_progress",
      );
    });

    test("blocks Slack ui_update when the surface is not already stored", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent, {
        channel: "slack",
        supportsDynamicUi: false,
      });

      const result = await surfaceProxyResolver(ctx, "ui_update", {
        surface_id: "missing-surface",
        data: { status: "completed" },
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        'ui_update is unavailable on channel "slack"',
      );
      expect(sent).toHaveLength(0);
    });

    test("ui_show rejects new interactive surface when a non-dynamic_page pending surface exists", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      // Pre-populate a pending table surface (simulates a previously shown interactive surface)
      ctx.pendingSurfaceActions.set("stale-surface-1", {
        surfaceType: "table",
      });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "table",
        title: "New Table",
        data: { columns: [], rows: [] },
        actions: [{ id: "archive", label: "Archive" }],
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        "Another interactive surface is already awaiting user input",
      );
      // The stale entry should still be present (guard only rejects, doesn't clean up)
      expect(ctx.pendingSurfaceActions.has("stale-surface-1")).toBe(true);
    });

    test("ui_show allows new interactive surface when only dynamic_page surfaces are pending", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      // dynamic_page pending entries should not block new interactive surfaces
      ctx.pendingSurfaceActions.set("page-1", { surfaceType: "dynamic_page" });

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "table",
        title: "Email Table",
        data: { columns: [], rows: [] },
        actions: [{ id: "archive", label: "Archive" }],
      });

      expect(result.isError).toBe(false);
      expect(sent.some((m) => m.type === "ui_surface_show")).toBe(true);
    });
  });

  describe("ui_show card content recovery", () => {
    function shownCard(sent: AssistantEvent[]): CardSurfaceData | undefined {
      const show = sent.find(
        (m): m is UiSurfaceShow => m.type === "ui_surface_show",
      );
      if (!show || show.surfaceType !== "card") {
        return undefined;
      }
      return show.data;
    }

    test("recovers body from a copy_block-style `text` field", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Inbox cleaned",
        data: { text: "Archived 1,240 emails" },
      });

      expect(result.isError).toBe(false);
      const card = shownCard(sent);
      expect(card?.body).toBe("Archived 1,240 emails");
      // The alias key is not a card field; it must not survive on the surface.
      expect(jsonObjectSchema.parse(card).text).toBeUndefined();
    });

    test("recovers body from a confirmation-style `message` field", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Heads up", message: "The server will restart." },
      });

      expect(shownCard(sent)?.body).toBe("The server will restart.");
    });

    test("recovers top-level subtitle and metadata into the card", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        subtitle: "saved just now",
        metadata: [{ label: "Total", value: "$10" }],
        data: { body: "Done" },
      });

      const card = shownCard(sent);
      expect(card?.subtitle).toBe("saved just now");
      expect(card?.metadata).toEqual([{ label: "Total", value: "$10" }]);
    });

    test("title-only card with actions renders with actions intact", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Restart the server?",
        actions: [{ id: "yes", label: "Yes" }],
        data: {},
      });

      expect(result.isError).toBe(false);
      expect(shownCard(sent)?.title).toBe("Restart the server?");
      const show = sent.find(
        (m): m is UiSurfaceShow => m.type === "ui_surface_show",
      )!;
      expect(show.actions).toBeDefined();
      expect(show.actions!.length).toBe(1);
      expect(show.actions![0].label).toBe("Yes");
    });

    test("title-only card without actions renders without error", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Status update",
        data: {},
      });

      expect(result.isError).toBe(false);
      expect(shownCard(sent)?.title).toBe("Status update");
    });

    test("card with body and actions is interactive", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Confirm",
        actions: [{ id: "ok", label: "OK" }],
        data: { body: "Are you sure?" },
      });

      expect(result.isError).toBe(false);
      const show = sent.find(
        (m): m is UiSurfaceShow => m.type === "ui_surface_show",
      )!;
      expect(show.actions).toBeDefined();
      expect(show.actions!.length).toBe(1);
    });

    // ── Body alias recovery from cross-surface keys ────────────────────

    test("recovers body from choice/form-style `description` field", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Search results",
        data: { description: "Found 12 matching documents." },
      });

      const card = shownCard(sent);
      expect(card?.body).toBe("Found 12 matching documents.");
      expect(jsonObjectSchema.parse(card).description).toBeUndefined();
    });

    test("recovers body from work_result-style `summary` field", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Report", summary: "All tests passed." },
      });

      expect(shownCard(sent)?.body).toBe("All tests passed.");
    });

    test("recovers body from confirmation-style `detail` field", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Warning", detail: "This action cannot be undone." },
      });

      expect(shownCard(sent)?.body).toBe("This action cannot be undone.");
    });

    test("recovers body from top-level `description`", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Info",
        description: "Top-level description text",
        data: {},
      });

      expect(shownCard(sent)?.body).toBe("Top-level description text");
    });

    test("concatenates multiple body aliases when they co-occur", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Multi-alias",
        data: {
          description: "Found 12 documents.",
          summary: "Search complete.",
          detail: "Checked 3 sources.",
        },
      });

      const body = shownCard(sent)?.body;
      expect(body).toContain("Found 12 documents.");
      expect(body).toContain("Search complete.");
      expect(body).toContain("Checked 3 sources.");
    });

    // ── Title alias recovery ────────────────────────────────────────────

    test("recovers title from `heading` alias", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { heading: "Results", body: "Done." },
      });

      expect(shownCard(sent)?.title).toBe("Results");
    });

    test("recovers title from `header` alias", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { header: "Status Update", body: "All good." },
      });

      expect(shownCard(sent)?.title).toBe("Status Update");
    });

    // ── Subtitle alias recovery ─────────────────────────────────────────

    test("recovers subtitle from `subheading` alias", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Alert", body: "Check this.", subheading: "Important" },
      });

      expect(shownCard(sent)?.subtitle).toBe("Important");
    });

    test("recovers subtitle from table-style `caption` alias", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: {
          title: "Table Summary",
          body: "Data below.",
          caption: "Q4 2024",
        },
      });

      expect(shownCard(sent)?.subtitle).toBe("Q4 2024");
    });

    // ── Alias precedence ───────────────────────────────────────────────

    test("canonical `body` takes precedence over aliased `description`", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { body: "Real body", description: "Should be ignored" },
      });

      expect(shownCard(sent)?.body).toBe("Real body");
    });

    test("card with recovered `description` and actions keeps actions (has content)", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Confirm",
        actions: [{ id: "ok", label: "OK" }],
        data: { description: "Proceed with deployment?" },
      });

      expect(result.isError).toBe(false);
      const show = sent.find(
        (m): m is UiSurfaceShow => m.type === "ui_surface_show",
      )!;
      expect(show.actions).toBeDefined();
      expect(shownCard(sent)?.body).toBe("Proceed with deployment?");
    });

    test("recovers actions nested inside data when top-level actions is absent", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Confirm deployment",
        data: {
          body: "Deploy to production?",
          actions: [{ id: "yes", label: "Yes" }],
        },
      });

      expect(result.isError).toBe(false);
      const show = sent.find(
        (m): m is UiSurfaceShow => m.type === "ui_surface_show",
      )!;
      expect(show.actions).toBeDefined();
      expect(show.actions!.length).toBe(1);
      expect(show.actions![0].label).toBe("Yes");
    });

    test("top-level actions take precedence over data.actions", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        title: "Confirm",
        actions: [{ id: "top", label: "Top-level" }],
        data: {
          body: "Which actions?",
          actions: [{ id: "nested", label: "Nested" }],
        },
      });

      const show = sent.find(
        (m): m is UiSurfaceShow => m.type === "ui_surface_show",
      )!;
      expect(show.actions!.length).toBe(1);
      expect(show.actions![0].label).toBe("Top-level");
    });

    test("genuinely empty card (no title, body, subtitle, metadata, template, or actions) is rejected", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: {},
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("requires content");
      expect(sent.filter((m) => m.type === "ui_surface_show")).toHaveLength(0);
    });

    test("a card with a real body broadcasts unchanged", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        data: { title: "Plain", body: "hi" },
      });

      expect(shownCard(sent)?.body).toBe("hi");
    });

    test("a task_progress card with empty data broadcasts (template renders a shell)", async () => {
      const sent: AssistantEvent[] = [];
      const ctx = makeContext(sent);

      const result = await surfaceProxyResolver(ctx, "ui_show", {
        surface_type: "card",
        template: "task_progress",
        templateData: { status: "in_progress", steps: [] },
      });

      expect(result.isError).toBe(false);
      expect(shownCard(sent)?.template).toBe("task_progress");
    });
  });
});

describe("Computer use proxy", () => {
  /**
   * End-to-end tests for the unified CU proxy flow.
   *
   * Tests the dispatchDesktopAction's CU tool routing — the integration
   * point between the agent loop and the HostCuProxy.
   */

  const messageIdSchema = z.string();
  const sentMessages: Record<string, unknown>[] = [];
  let mockHasClient = true; // Default to true for CU unified flow tests
  // Default principal id used for both ctx.trustContext and clients in the
  // existing single-user tests. Tests that exercise cross-user behaviour
  // override this on individual clients and on the Conversation.
  const DEFAULT_PRINCIPAL = "user-1";
  let mockCuClients: Array<{
    clientId: string;
    capabilities: string[];
    actorPrincipalId?: string;
  }> = [
    {
      clientId: "mock-client-1",
      capabilities: ["host_cu"],
      actorPrincipalId: DEFAULT_PRINCIPAL,
    },
  ];

  beforeAll(() => {
    setBroadcastOverrideForTesting((msg) => {
      // `interaction_resolved` envelopes are emitted by the
      // pending-interactions tracker for every resolution. They are
      // orthogonal to the surface-proxy wire messages these tests assert
      // on, so swallow them here.
      if (msg.type === "interaction_resolved") {
        return;
      }
      sentMessages.push(msg);
    });
    setHubClientsForTesting({
      getClientById: (id: string) =>
        mockCuClients.find((c) => c.clientId === id) ?? null,
      getActorPrincipalIdForClient: (id: string) =>
        mockCuClients.find((c) => c.clientId === id)?.actorPrincipalId,
      listClientsByCapability: (cap: string) =>
        cap === "host_cu" ? mockCuClients : [],
      getMostRecentClientByCapability: (cap: string) =>
        cap === "host_cu" && mockHasClient ? { id: "mock-client" } : null,
    });
  });
  afterAll(() => {
    setBroadcastOverrideForTesting();
    setHubClientsForTesting();
  });
  // ---------------------------------------------------------------------------
  // Test helpers
  // ---------------------------------------------------------------------------

  /**
   * Build a minimal Conversation with optional hostCuProxy.
   * Only the fields required by the CU routing path are populated.
   *
   * `trustContext` defaults to a guardian context owned by `DEFAULT_PRINCIPAL`.
   * Pass `null` to omit the field entirely (used to verify same-user
   * enforcement when the conversation has no source actor principal).
   */
  function buildMockContext(
    hostCuProxy?: InstanceType<typeof HostCuProxy>,
    trustGuardianPrincipalId: string | null = DEFAULT_PRINCIPAL,
    actorPrincipalId: string | null = trustGuardianPrincipalId,
    // Mirrors `Conversation.ensureHostProxiesForTurn`: attaches a CU proxy when
    // the gate passes. Left undefined to model a conversation that cannot
    // attach one (the gate denies, or the context predates the hook).
    ensureHostProxiesForTurn?: () => void,
  ): Conversation {
    const ctx: Conversation = asConversation({
      conversationId: "test-session",
      trustContext:
        trustGuardianPrincipalId != null
          ? {
              sourceChannel: "cadet",
              trustClass: "guardian",
              guardianPrincipalId: trustGuardianPrincipalId,
            }
          : undefined,
      authContext:
        actorPrincipalId != null
          ? mockAuthContext({ actorPrincipalId })
          : undefined,
      currentTurnAuthContext:
        actorPrincipalId != null
          ? mockAuthContext({ actorPrincipalId })
          : undefined,
      sendToClient: () => {},
      emit: () => {},
      pendingSurfaceActions: new Map(),
      lastSurfaceAction: new Map(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map(),
      accumulatedSurfaceState: new Map(),
      surfaceActionRequestIds: new Set(),
      currentTurnSurfaces: [],
      hostCuProxy,
      transportInterface: "web",
      ensureHostProxiesForTurn,
      isProcessing: () => false,
      enqueueMessage: () => ({ queued: false, requestId: "r1" }),
      getQueueDepth: () => 0,
      processMessage: async () => "",
      withSurface: createSurfaceMutex(),
    });
    return ctx;
  }

  // ---------------------------------------------------------------------------
  // Tests
  // ---------------------------------------------------------------------------

  describe("dispatchDesktopAction — CU tool routing", () => {
    let proxy: InstanceType<typeof HostCuProxy>;

    function setupProxy(maxSteps?: number): Conversation {
      sentMessages.length = 0;
      mockHasClient = true;
      mockCuClients = [
        {
          clientId: "mock-client-1",
          capabilities: ["host_cu"],
          actorPrincipalId: DEFAULT_PRINCIPAL,
        },
      ];
      proxy = new HostCuProxy(maxSteps);
      return buildMockContext(proxy);
    }

    afterEach(() => {
      proxy?.dispose();
    });

    // -------------------------------------------------------------------------
    // No desktop client connected
    // -------------------------------------------------------------------------

    describe("attaching the proxy at tool-call time", () => {
      test("attaches a proxy when the conversation has none and dispatches", async () => {
        // The reported bug: `assistant clients list` showed the desktop
        // connected and usable, while every computer_use_* call answered "no
        // desktop client connected" — because attachment was decided at turn
        // start, before the desktop was reachable, and never revisited.
        sentMessages.length = 0;
        mockHasClient = true;
        mockCuClients = [
          {
            clientId: "mock-client-1",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
        ];

        let attachCalls = 0;
        const ctx: Conversation = buildMockContext(
          /* no proxy */ undefined,
          DEFAULT_PRINCIPAL,
          DEFAULT_PRINCIPAL,
          () => {
            attachCalls++;
            proxy = new HostCuProxy();
            ctx.hostCuProxy = proxy;
          },
        );

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 42,
          reasoning: "click the button",
        });

        expect(attachCalls).toBe(1);
        expect(ctx.hostCuProxy).toBeDefined();
        // Dispatched for real: the request reached the wire, not an error result.
        expect(sentMessages).toHaveLength(1);
        const sent: { type?: string; requestId?: string } = sentMessages[0];
        expect(sent.type).toBe("host_cu_request");

        proxy.processObservation(sent.requestId!, { axTree: "window Safari" });
        const result = await resultPromise;
        expect(result.isError).toBe(false);
      });

      test("reports the interface, not a missing desktop, when the gate still denies", async () => {
        // The gate ran and refused (e.g. a chrome-extension source, or a
        // desktop signed in as someone else). Saying "no desktop client
        // connected" here contradicts a listing that plainly shows one.
        mockCuClients = [
          {
            clientId: "mock-client-other",
            capabilities: ["host_cu"],
            actorPrincipalId: "someone-else",
          },
        ];
        const ctx = buildMockContext(/* no proxy, no attach hook */);
        const result = await dispatchDesktopAction(
          ctx,
          "computer_use_screenshot",
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain("not available for this conversation");
        expect(result.content).not.toContain("no desktop client connected");
      });

      test("reports no connected client when the hub has none", async () => {
        mockCuClients = [];
        const ctx = buildMockContext(/* no proxy */);
        const result = await dispatchDesktopAction(
          ctx,
          "computer_use_screenshot",
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content).toContain(
          "The Cadet desktop app is needed to view or control your screen",
        );
        expect(result.content).toContain("https://mycadet.ai/downloads");
      });

      test("returns error when proxy exists but client not connected", async () => {
        mockHasClient = false;
        mockCuClients = [];
        const proxyObj = new HostCuProxy();
        const ctx = buildMockContext(proxyObj);
        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain(
          "The Cadet desktop app is needed to view or control your screen",
        );
        expect(result.content).toContain("https://mycadet.ai/downloads");
        proxyObj.dispose();
      });

      test("returns error for terminal tools when no proxy", async () => {
        const ctx = buildMockContext();

        const doneResult = await dispatchDesktopAction(
          ctx,
          "computer_use_done",
          {
            summary: "finished",
          },
        );
        expect(doneResult.isError).toBe(true);

        const respondResult = await dispatchDesktopAction(
          ctx,
          "computer_use_respond",
          { answer: "42" },
        );
        expect(respondResult.isError).toBe(true);
      });
    });

    // -------------------------------------------------------------------------
    // Terminal tools (computer_use_done, computer_use_respond)
    // -------------------------------------------------------------------------

    describe("terminal tools resolve immediately", () => {
      test("computer_use_done resets proxy and returns summary", async () => {
        const ctx = setupProxy();

        // Record some actions first to verify reset
        proxy.recordAction("computer_use_click", { element_id: 1 });
        proxy.recordAction("computer_use_click", { element_id: 2 });
        expect(proxy.stepCount).toBe(2);

        const result = await dispatchDesktopAction(ctx, "computer_use_done", {
          summary: "Completed the file upload",
        });

        expect(result.isError).toBe(false);
        expect(result.content).toBe("Completed the file upload");
        // No message sent to client for terminal tools
        expect(sentMessages).toHaveLength(0);
        // Proxy state should be reset
        expect(proxy.stepCount).toBe(0);
        expect(proxy.actionHistory).toHaveLength(0);
      });

      test("computer_use_respond resets proxy and returns answer", async () => {
        const ctx = setupProxy();

        proxy.recordAction("computer_use_click", { element_id: 1 });

        const result = await dispatchDesktopAction(
          ctx,
          "computer_use_respond",
          {
            answer: "The price is $42",
            reasoning: "Found the price on the page",
          },
        );

        expect(result.isError).toBe(false);
        expect(result.content).toBe("The price is $42");
        expect(sentMessages).toHaveLength(0);
        expect(proxy.stepCount).toBe(0);
      });

      test("computer_use_done uses default when no summary provided", async () => {
        const ctx = setupProxy();

        const result = await dispatchDesktopAction(
          ctx,
          "computer_use_done",
          {},
        );

        expect(result.isError).toBe(false);
        expect(result.content).toBe("Task complete");
      });

      test("computer_use_respond falls back to summary then default", async () => {
        const ctx = setupProxy();

        // No answer but has summary — done tool uses summary
        const r1 = await dispatchDesktopAction(ctx, "computer_use_done", {
          summary: "All done",
        });
        expect(r1.content).toBe("All done");

        // respond with answer field
        const r2 = await dispatchDesktopAction(ctx, "computer_use_respond", {
          answer: "The answer is 7",
        });
        expect(r2.content).toBe("The answer is 7");
      });
    });

    // -------------------------------------------------------------------------
    // Action tools (computer_use_click, screenshot, etc.) — proxy to client
    // -------------------------------------------------------------------------

    describe("action tools proxy to client", () => {
      test("computer_use_click routes through proxy and returns observation", async () => {
        const ctx = setupProxy();

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 42,
          reasoning: "Click the submit button",
        });

        // Verify the proxy sent a request to the client
        expect(sentMessages).toHaveLength(1);
        const sent = sentMessages[0];
        expect(sent.type).toBe("host_cu_request");
        expect(sent.toolName).toBe("computer_use_click");
        expect(sent.input).toEqual({
          element_id: 42,
          reasoning: "Click the submit button",
        });
        expect(sent.conversationId).toBe("test-session");

        // Action was recorded
        expect(proxy.stepCount).toBe(1);
        expect(proxy.actionHistory).toHaveLength(1);
        expect(proxy.actionHistory[0].toolName).toBe("computer_use_click");

        // Simulate client resolving with observation
        const requestId = messageIdSchema.parse(sent.requestId);
        proxy.processObservation(requestId, {
          axTree: "SubmitButton [1]\nTextField [2]",
          executionResult: "Clicked element 42",
        });

        const result = await resultPromise;
        expect(result.isError).toBe(false);
        expect(result.content).toContain("Clicked element 42");
        expect(result.content).toContain("<ax-tree>");
        expect(result.content).toContain("SubmitButton [1]");
      });

      test("computer_use_screenshot routes through proxy", async () => {
        const ctx = setupProxy();

        const resultPromise = dispatchDesktopAction(
          ctx,
          "computer_use_screenshot",
          { reasoning: "Capture current state" },
        );

        expect(sentMessages).toHaveLength(1);
        const sent = sentMessages[0];
        expect(sent.type).toBe("host_cu_request");
        expect(sent.toolName).toBe("computer_use_screenshot");

        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "Window [1]",
          screenshot: "base64screenshot",
          screenshotWidthPx: 1920,
          screenshotHeightPx: 1080,
        });

        const result = await resultPromise;
        expect(result.isError).toBe(false);
        expect(result.content).toContain("1920x1080 px");
        expect(result.contentBlocks).toHaveLength(1);
        expect(result.contentBlocks![0]).toEqual({
          type: "image",
          source: {
            type: "base64",
            media_type: "image/jpeg",
            data: "base64screenshot",
          },
        });
      });

      test("computer_use_type_text routes through proxy", async () => {
        const ctx = setupProxy();

        const resultPromise = dispatchDesktopAction(
          ctx,
          "computer_use_type_text",
          { text: "Hello world", reasoning: "Type into search box" },
        );

        const sent = sentMessages[0];
        expect(sent.toolName).toBe("computer_use_type_text");
        expect(sent.input).toEqual({
          text: "Hello world",
          reasoning: "Type into search box",
        });

        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "SearchBox [1] value='Hello world'",
          executionResult: "Typed text",
        });

        const result = await resultPromise;
        expect(result.isError).toBe(false);
        expect(result.content).toContain("Typed text");
      });
    });

    // -------------------------------------------------------------------------
    // Full proxy lifecycle (observe → click → done)
    // -------------------------------------------------------------------------

    describe("full proxy lifecycle", () => {
      test("observe → click → done sequence", async () => {
        const ctx = setupProxy();

        // Step 1: observe (screenshot)
        const p1 = dispatchDesktopAction(ctx, "computer_use_screenshot", {
          reasoning: "Check what's on screen",
        });
        const sent1 = sentMessages[0];
        proxy.processObservation(messageIdSchema.parse(sent1.requestId), {
          axTree: "LoginButton [1]\nUsernameField [2]",
        });
        const r1 = await p1;
        expect(r1.isError).toBe(false);
        expect(r1.content).toContain("LoginButton [1]");
        expect(proxy.stepCount).toBe(1);

        // Step 2: click
        const p2 = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "Click login button",
        });
        const sent2 = sentMessages[1];
        proxy.processObservation(messageIdSchema.parse(sent2.requestId), {
          axTree: "PasswordField [1]\nSubmitButton [2]",
          axDiff: "+ PasswordField [1]\n+ SubmitButton [2]\n- LoginButton [1]",
          executionResult: "Clicked element 1",
        });
        const r2 = await p2;
        expect(r2.isError).toBe(false);
        expect(r2.content).toContain("Clicked element 1");
        expect(r2.content).toContain("PasswordField [1]");
        expect(proxy.stepCount).toBe(2);

        // Step 3: done
        const r3 = await dispatchDesktopAction(ctx, "computer_use_done", {
          summary: "Logged in successfully",
        });
        expect(r3.isError).toBe(false);
        expect(r3.content).toBe("Logged in successfully");

        // Proxy state is clean after done
        expect(proxy.stepCount).toBe(0);
        expect(proxy.actionHistory).toHaveLength(0);
        // screenshot + click, then done tells the client the task ended so the
        // helper returns the pointer; done itself never reaches the client
        expect(sentMessages).toHaveLength(3);
        expect(sentMessages[2].type).toBe("host_cu_cancel");
      });
    });

    // -------------------------------------------------------------------------
    // Step limit enforced through resolver
    // -------------------------------------------------------------------------

    // -------------------------------------------------------------------------
    // Multi-client ambiguity guard
    // -------------------------------------------------------------------------

    describe("multi-client ambiguity guard", () => {
      test("returns error when multiple same-user CU clients connected and no target_client_id given", async () => {
        const ctx = setupProxy();
        mockCuClients = [
          {
            clientId: "client-a",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
          {
            clientId: "client-b",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
        ];

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("Multiple host_cu clients");
        expect(result.content).toContain("target_client_id");
        // No message should have been dispatched
        expect(sentMessages).toHaveLength(0);
      });

      test("proceeds when multiple clients connected and target_client_id is given", async () => {
        const ctx = setupProxy();
        mockCuClients = [
          {
            clientId: "client-a",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
          {
            clientId: "client-b",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
        ];

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
          target_client_id: "client-a",
        });

        // Should have dispatched the request
        expect(sentMessages).toHaveLength(1);
        const sent = sentMessages[0];
        expect(sent.type).toBe("host_cu_request");
        expect(sent.targetClientId).toBe("client-a");

        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "ok",
        });
        const result = await resultPromise;
        expect(result.isError).toBe(false);
      });

      test("proceeds normally when exactly one CU client is connected", async () => {
        const ctx = setupProxy();
        // mockCuClients already has 1 entry from setupProxy

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 2,
          reasoning: "safe click",
        });

        expect(sentMessages).toHaveLength(1);
        const sent = sentMessages[0];
        expect(sent.type).toBe("host_cu_request");

        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "ok",
        });
        const result = await resultPromise;
        expect(result.isError).toBe(false);
      });

      test("multi-client guard does not apply to terminal tools (computer_use_done)", async () => {
        const ctx = setupProxy();
        mockCuClients = [
          { clientId: "client-a", capabilities: ["host_cu"] },
          { clientId: "client-b", capabilities: ["host_cu"] },
        ];

        // Terminal tools short-circuit before the ambiguity check
        const result = await dispatchDesktopAction(ctx, "computer_use_done", {
          summary: "all done",
        });

        expect(result.isError).toBe(false);
        expect(result.content).toBe("all done");
        expect(sentMessages).toHaveLength(0);
      });
    });

    // -------------------------------------------------------------------------
    // targetClientId validation (lives at resolver layer so step count and
    // action history are not mutated when validation rejects the request).
    // -------------------------------------------------------------------------

    describe("targetClientId validation", () => {
      test("returns fast error when targetClientId does not match any connected client", async () => {
        const ctx = setupProxy();
        mockCuClients = [
          { clientId: "real-client", capabilities: ["host_cu"] },
        ];
        const stepCountBefore = proxy.stepCount;

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
          target_client_id: "nonexistent-client",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("nonexistent-client");
        expect(result.content).toContain("host_cu");
        // Critical: validation must run BEFORE recordAction. stepCount and
        // actionHistory must be unchanged when rejection fires — otherwise
        // every invalid target_client_id burns a step and leaves a ghost
        // entry the LLM can reason about.
        expect(proxy.stepCount).toBe(stepCountBefore);
        expect(proxy.actionHistory).toHaveLength(0);
        expect(sentMessages).toHaveLength(0);
      });

      test("returns fast error when targetClientId points to a client without host_cu capability", async () => {
        const ctx = setupProxy();
        mockCuClients = [
          { clientId: "no-cu-client", capabilities: ["host_bash"] }, // bash, not cu
        ];
        const stepCountBefore = proxy.stepCount;

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
          target_client_id: "no-cu-client",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("no-cu-client");
        expect(result.content).toContain("host_cu");
        // No step burned, no ghost in history.
        expect(proxy.stepCount).toBe(stepCountBefore);
        expect(proxy.actionHistory).toHaveLength(0);
        expect(sentMessages).toHaveLength(0);
      });

      test("dispatches and records action when targetClientId is valid", async () => {
        const ctx = setupProxy();
        mockCuClients = [
          {
            clientId: "cu-client",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
          // Second client present to ensure target_client_id resolves
          // unambiguously and would otherwise trip the ambiguity guard.
          {
            clientId: "client-b",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
        ];

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 5,
          reasoning: "click",
          target_client_id: "cu-client",
        });

        expect(sentMessages).toHaveLength(1);
        const sent = sentMessages[0];
        expect(sent.type).toBe("host_cu_request");
        expect(sent.targetClientId).toBe("cu-client");
        // recordAction did fire on the success path.
        expect(proxy.stepCount).toBe(1);
        expect(proxy.actionHistory).toHaveLength(1);

        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "ok",
        });
        const result = await resultPromise;
        expect(result.isError).toBe(false);
      });
    });

    // -------------------------------------------------------------------------
    // Same-user enforcement (dispatch layer)
    //
    // The proxy enforces this internally as well — these tests verify the
    // dispatch performs the same-user rejection before the proxy is invoked
    // (so no step is burned and no action history mutated), and uses the
    // canonical rejection message.
    // -------------------------------------------------------------------------

    describe("same-user enforcement", () => {
      test("rejects targeted CU dispatch from a different actor principal", async () => {
        sentMessages.length = 0;
        mockHasClient = true;
        mockCuClients = [
          {
            clientId: "cu-client",
            capabilities: ["host_cu"],
            actorPrincipalId: "user-other",
          },
        ];
        proxy = new HostCuProxy();
        const ctx = buildMockContext(proxy, DEFAULT_PRINCIPAL);

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
          target_client_id: "cu-client",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("signed in as a different user");
        // No state mutation, no dispatch.
        expect(proxy.stepCount).toBe(0);
        expect(proxy.actionHistory).toHaveLength(0);
        expect(sentMessages).toHaveLength(0);
      });

      test("rejects when the conversation has no source actor principal", async () => {
        sentMessages.length = 0;
        mockHasClient = true;
        mockCuClients = [
          {
            clientId: "cu-client",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
        ];
        proxy = new HostCuProxy();
        const ctx = buildMockContext(proxy, null);

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
          target_client_id: "cu-client",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("no authenticated actor");
        expect(sentMessages).toHaveLength(0);
      });

      test("rejects untargeted CU dispatch to owner client when current requester is a trusted contact", async () => {
        sentMessages.length = 0;
        mockHasClient = true;
        mockCuClients = [
          {
            clientId: "owner-cu-client",
            capabilities: ["host_cu"],
            actorPrincipalId: "owner-user",
          },
        ];
        proxy = new HostCuProxy();
        const ctx = buildMockContext(
          proxy,
          "owner-user",
          "trusted-contact-user",
        );

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("current actor");
        expect(proxy.stepCount).toBe(0);
        expect(proxy.actionHistory).toHaveLength(0);
        expect(sentMessages).toHaveLength(0);
      });

      test("auto-resolves to the unique same-user CU client when cross-user clients are present", async () => {
        // Regression: previously the dispatch counted only same-user clients
        // for the multi-client guard, so 1 same-user + 1 cross-user passed the
        // guard with no targetClientId — and the proxy then broadcast to ALL
        // host_cu subscribers, including the cross-user one.
        sentMessages.length = 0;
        mockHasClient = true;
        mockCuClients = [
          {
            clientId: "cu-mine",
            capabilities: ["host_cu"],
            actorPrincipalId: DEFAULT_PRINCIPAL,
          },
          {
            clientId: "cu-other",
            capabilities: ["host_cu"],
            actorPrincipalId: "user-other",
          },
        ];
        proxy = new HostCuProxy();
        const ctx = buildMockContext(proxy, DEFAULT_PRINCIPAL);

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
          // Intentionally no target_client_id — exercises auto-resolve.
        });

        // Broadcast happens, but with the same-user clientId set so only
        // that client receives it.
        expect(sentMessages).toHaveLength(1);
        const sent = sentMessages[0];
        expect(sent.targetClientId).toBe("cu-mine");

        // Manually resolve to clean up the pending promise.
        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          executionResult: "ok",
        });
        await resultPromise;
      });

      test("rejects untargeted CU dispatch when only another actor has a capable client", async () => {
        sentMessages.length = 0;
        mockHasClient = true;
        mockCuClients = [
          {
            clientId: "cu-other",
            capabilities: ["host_cu"],
            actorPrincipalId: "user-other",
          },
        ];
        proxy = new HostCuProxy();
        const ctx = buildMockContext(proxy, DEFAULT_PRINCIPAL);

        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "click",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("current actor");
        // No step burned, no dispatch.
        expect(proxy.stepCount).toBe(0);
        expect(sentMessages).toHaveLength(0);
      });
    });

    describe("step limit enforcement through resolver", () => {
      test("rejects action tools when step limit exceeded", async () => {
        const ctx = setupProxy(2); // maxSteps = 2

        // Record enough actions to exceed the limit
        proxy.recordAction("computer_use_click", { element_id: 1 });
        proxy.recordAction("computer_use_click", { element_id: 2 });
        proxy.recordAction("computer_use_click", { element_id: 3 });
        expect(proxy.stepCount).toBe(3);

        // The dispatchDesktopAction calls proxy.request, which checks step limit
        const result = await dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 4,
          reasoning: "click",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toContain("Step limit");
        expect(result.content).toContain(
          "assistant clients exec <client> done",
        );
      });

      test("terminal tools still work after step limit exceeded", async () => {
        const ctx = setupProxy(2);

        proxy.recordAction("computer_use_click", { element_id: 1 });
        proxy.recordAction("computer_use_click", { element_id: 2 });
        proxy.recordAction("computer_use_click", { element_id: 3 });

        // computer_use_done should still work (terminal, resolves immediately)
        const result = await dispatchDesktopAction(ctx, "computer_use_done", {
          summary: "Stopped because step limit",
        });

        expect(result.isError).toBe(false);
        expect(result.content).toBe("Stopped because step limit");
        expect(proxy.stepCount).toBe(0);
      });
    });

    // -------------------------------------------------------------------------
    // Error from client
    // -------------------------------------------------------------------------

    describe("error from client observation", () => {
      test("returns error result when client reports execution error", async () => {
        const ctx = setupProxy();

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 999,
          reasoning: "click missing element",
        });

        const sent = sentMessages[0];
        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          executionError: "Element 999 not found in AX tree",
          axTree: "Window [1]",
        });

        const result = await resultPromise;
        expect(result.isError).toBe(true);
        expect(result.content).toContain("Action failed");
        expect(result.content).toContain("Element 999 not found");
      });
    });

    // -------------------------------------------------------------------------
    // Reasoning propagation
    // -------------------------------------------------------------------------

    describe("reasoning propagation", () => {
      test("reasoning from input is passed to proxy request", async () => {
        const ctx = setupProxy();

        const resultPromise = dispatchDesktopAction(ctx, "computer_use_key", {
          key: "Enter",
          reasoning: "Submit the form",
        });

        const sent = sentMessages[0];
        expect(sent.reasoning).toBe("Submit the form");

        // Resolve to avoid unhandled rejection on dispose
        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "...",
        });
        await resultPromise;
      });

      test("reasoning is recorded in action history", async () => {
        const ctx = setupProxy();

        dispatchDesktopAction(ctx, "computer_use_scroll", {
          direction: "down",
          amount: 3,
          reasoning: "Scroll to see more",
        });

        expect(proxy.actionHistory[0].reasoning).toBe("Scroll to see more");

        // Resolve to avoid hanging
        const sent = sentMessages[0];
        proxy.processObservation(messageIdSchema.parse(sent.requestId), {
          axTree: "...",
        });
      });
    });

    // -------------------------------------------------------------------------
    // Non-CU tools are not handled by CU routing
    // -------------------------------------------------------------------------

    describe("non-CU tools are not handled by CU routing", () => {
      test("ui_show is not affected by CU routing", async () => {
        const ctx = setupProxy();

        const result = await surfaceProxyResolver(ctx, "ui_show", {
          surface_type: "confirmation",
          data: { message: "Are you sure?" },
        });

        // ui_show goes through its own path, not the CU path
        expect(result.content).not.toContain("not available");
        expect(result.content).not.toContain("desktop client");
      });

      test("unknown tool returns error", async () => {
        const ctx = setupProxy();

        expect(
          (await surfaceProxyResolver(ctx, "computer_use_click", {})).isError,
        ).toBe(true);
        const result = await surfaceProxyResolver(ctx, "not_a_real_tool", {});

        expect(result.isError).toBe(true);
        expect(result.content).toContain("Unknown proxy tool");
      });
    });

    // -------------------------------------------------------------------------
    // Multiple sequential CU actions accumulate state
    // -------------------------------------------------------------------------

    describe("state accumulation across actions", () => {
      test("step count increments across multiple actions", async () => {
        const ctx = setupProxy();

        // Action 1
        const p1 = dispatchDesktopAction(ctx, "computer_use_click", {
          element_id: 1,
          reasoning: "first",
        });
        const s1 = sentMessages[0];
        proxy.processObservation(messageIdSchema.parse(s1.requestId), {
          axTree: "A",
        });
        await p1;
        expect(proxy.stepCount).toBe(1);

        // Action 2
        const p2 = dispatchDesktopAction(ctx, "computer_use_type_text", {
          text: "hello",
          reasoning: "second",
        });
        const s2 = sentMessages[1];
        proxy.processObservation(messageIdSchema.parse(s2.requestId), {
          axTree: "B",
        });
        await p2;
        expect(proxy.stepCount).toBe(2);

        // Action 3
        const p3 = dispatchDesktopAction(ctx, "computer_use_scroll", {
          direction: "down",
          amount: 1,
          reasoning: "third",
        });
        const s3 = sentMessages[2];
        proxy.processObservation(messageIdSchema.parse(s3.requestId), {
          axTree: "C",
        });
        await p3;
        expect(proxy.stepCount).toBe(3);

        // History has all 3
        expect(proxy.actionHistory).toHaveLength(3);
        expect(proxy.actionHistory.map((a) => a.toolName)).toEqual([
          "computer_use_click",
          "computer_use_type_text",
          "computer_use_scroll",
        ]);
      });
    });
  });
});

describe("starter task surface actions", () => {
  beforeAll(async () => {
    await initializeDb();
    // Real store rows: inherited-app is newer but lineage-linked only, so the
    // direct test-app still wins the implicit app_open lookup.
    seedApp({
      id: "test-app",
      name: "Test App",
      description: "A test app",
      htmlDefinition: "<main>Test App</main>",
      conversationIds: ["session-1"],
    });
    seedApp({
      id: "inherited-app",
      name: "Inherited App",
      updatedAt: 2,
      conversationIds: ["session-1"],
      inheritedConversationIds: ["session-1"],
    });
  });

  test("forwards prompt payload as normal message content", () => {
    const forwarded: string[] = [];
    const ctx = makeContext();
    ctx.processMessage = async (options) => {
      forwarded.push(options.content);
      return "ok";
    };
    ctx.pendingSurfaceActions.set("surf-1", { surfaceType: "dynamic_page" });

    handleSurfaceAction(ctx, "surf-1", "relay_prompt", {
      prompt: "Help me customize the app with a calmer palette.",
      task: "change_look_and_feel",
    });

    expect(forwarded).toEqual([
      "Help me customize the app with a calmer palette.",
    ]);
    expect(ctx.pendingSurfaceActions.has("surf-1")).toBe(true);
  });

  test("falls back to human-readable summary with action data when prompt is absent", () => {
    const forwarded: string[] = [];
    const ctx = makeContext();
    ctx.processMessage = async (options) => {
      forwarded.push(options.content);
      return "ok";
    };
    ctx.pendingSurfaceActions.set("surf-2", { surfaceType: "dynamic_page" });

    handleSurfaceAction(ctx, "surf-2", "relay_prompt", {
      topic: "weather in sf",
    });

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toContain("[User action on dynamic_page surface:");
    expect(forwarded[0]).toContain("Action data:");
    expect(forwarded[0]).toContain('"topic":"weather in sf"');
    expect(ctx.pendingSurfaceActions.has("surf-2")).toBe(true);
  });

  test("does not treat prompt-like fields as relay content for non-relay actions", () => {
    const forwarded: string[] = [];
    const ctx = makeContext();
    ctx.processMessage = async (options) => {
      forwarded.push(options.content);
      return "ok";
    };
    ctx.pendingSurfaceActions.set("surf-3", { surfaceType: "dynamic_page" });

    handleSurfaceAction(ctx, "surf-3", "save_filters", {
      prompt: "keep this literal field",
    });

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toContain("[User action on dynamic_page surface:");
    expect(forwarded[0]).toContain('"prompt":"keep this literal field"');
  });

  test("consumes non-dynamic pending actions after forwarding", () => {
    const ctx = makeContext();
    ctx.pendingSurfaceActions.set("confirm-1", { surfaceType: "confirmation" });

    handleSurfaceAction(ctx, "confirm-1", "confirm", {});

    expect(ctx.pendingSurfaceActions.has("confirm-1")).toBe(false);
  });

  test("app_open registers dynamic_page surface as action-capable", async () => {
    const sent: AssistantEvent[] = [];
    const ctx = makeContext(sent);

    const result = await surfaceProxyResolver(ctx, "app_open", {
      app_id: "test-app",
    });

    expect(result.isError).toBe(false);
    const parsed = z
      .looseObject({ surfaceId: z.string(), appId: z.string() })
      .parse(JSON.parse(String(result.content)));
    expect(parsed.appId).toBe("test-app");
    expect(ctx.pendingSurfaceActions.get(parsed.surfaceId)?.surfaceType).toBe(
      "dynamic_page",
    );
    expect(sent.some((msg) => msg.type === "ui_surface_show")).toBe(true);
  });

  test("app_open without app_id prefers a direct app over a newer inherited app", async () => {
    const ctx = makeContext();

    const result = await surfaceProxyResolver(ctx, "app_open", {});

    expect(result.isError).toBe(false);
    const parsed = z
      .looseObject({ appId: z.string() })
      .parse(JSON.parse(String(result.content)));
    expect(parsed.appId).toBe("test-app");
  });
});

/**
 * A one-shot surface shown with `await_action: false` can be answered before
 * the turn that created it finishes. At that moment the surface exists only in
 * `ctx.currentTurnSurfaces`: there is no persisted `ui_surface` block for
 * `markSurfaceCompleted` to patch, and both turn-finalization appenders build
 * the block fresh from that snapshot. Unless the completion rides the snapshot,
 * the appended block lands pending and the next history reseed reactivates an
 * already-answered card.
 *
 * Both appenders are covered because either one alone leaves the card live:
 *   - `buildPersistedAssistantContent` (message_complete, no tools in the turn)
 *   - `annotatePersistedAssistantMessage` (end of tool execution)
 *
 * The genuinely-ephemeral case is asserted alongside: a standalone surface owns
 * neither a persisted block nor a snapshot, and must still complete.
 */

describe("Surface completion before turn persistence", () => {
  let broadcasts: AssistantEvent[] = [];
  beforeAll(() => {
    setBroadcastOverrideForTesting((msg: AssistantEvent) => {
      broadcasts.push(msg);
    });
  });
  afterAll(() => setBroadcastOverrideForTesting());
  let CONVERSATION_ID = "conv-in-flight-surface-1";
  let SURFACE_ID = "surface-in-flight-1";
  let idSeq = 0;
  beforeEach(() => {
    // Fresh ids per test: the real rows these flows persist must not bleed
    // into the next test's `findPersistedSurfaceBlock` scan.
    idSeq += 1;
    CONVERSATION_ID = `conv-in-flight-surface-${idSeq}`;
    SURFACE_ID = `surface-in-flight-${idSeq}`;
    broadcasts = [];
  });
  const CHOICE_DATA = ChoiceSurfaceDataSchema.parse({
    options: [
      { id: "inbox", title: "Clean up my inbox" },
      { id: "calendar", title: "Plan my week" },
    ],
  });
  const CHOICE_PAYLOAD = {
    choiceId: "inbox",
    choiceTitle: "Clean up my inbox",
    selectedIds: ["inbox"],
    selectedTitles: ["Clean up my inbox"],
  };
  const EXPECTED_SUMMARY = 'User chose: "Clean up my inbox"';

  function makeContext(): Conversation {
    return asConversation({
      conversationId: CONVERSATION_ID,
      trustContext: { trustClass: "guardian", sourceChannel: "cadet" },
      sendToClient: () => {},
      emit: () => {},
      pendingSurfaceActions: new Map<string, { surfaceType: SurfaceType }>(),
      lastSurfaceAction: new Map(),
      surfaceState: new Map(),
      surfaceUndoStacks: new Map<string, string[]>(),
      accumulatedSurfaceState: new Map<string, Record<string, unknown>>(),
      surfaceActionRequestIds: new Set<string>(),
      currentTurnSurfaces: [],
      pendingStandaloneSurfaces: new Map(),
      recentlyCompletedStandaloneSurfaces: new Map(),
      isProcessing: () => false,
      enqueueMessage: () => ({ queued: true, requestId: "req-1" }),
      getQueueDepth: () => 0,
      processMessage: async () => "msg-1",
      withSurface: createSurfaceMutex(),
    });
  }

  /**
   * What `ui_show` leaves behind for a one-shot `choice` shown with
   * `await_action: false`: live state and a turn snapshot, but no
   * `pendingSurfaceActions` entry and nothing persisted yet.
   */
  function showOneShotChoice(ctx: Conversation): void {
    ctx.surfaceState.set(SURFACE_ID, {
      surfaceType: "choice",
      title: "Pick one",
      data: CHOICE_DATA,
    });
    ctx.currentTurnSurfaces.push({
      surfaceId: SURFACE_ID,
      surfaceType: "choice",
      title: "Pick one",
      data: CHOICE_DATA,
      display: "inline",
    });
  }

  function makeHandlerDeps(ctx: Conversation): EventHandlerDeps {
    return {
      ctx: asConversation({
        ...ctx,
        provider: createMockProvider([textResponse("")], "anthropic").provider,
        streamThinking: false,
        emitActivityState: () => {},
        markWorkspaceTopLevelDirty: () => {},
      }),
      onEvent: () => {},
      reqId: "req-in-flight",
      isFirstMessage: false,
      shouldGenerateTitle: false,
      rlog: pino({ enabled: false }),
      turnChannelContext: {
        userMessageChannel: "cadet",
        assistantMessageChannel: "cadet",
      },
      turnInterfaceContext: {
        userMessageInterface: "web",
        assistantMessageInterface: "web",
      },
      applyCompaction: async () => {},
    };
  }

  /** Create the real reserved assistant row the tool-result appender rewrites. */
  async function seedReservedRow(): Promise<string> {
    ensureConversationExists(CONVERSATION_ID, undefined);
    const row = await reserveMessage(CONVERSATION_ID, "assistant");
    return row.id;
  }

  /** Prime a finished tool call so the tool-result appender runs. */
  function makeToolState(toolUseId: string, rowId: string): EventHandlerState {
    const state = createEventHandlerState();
    state.lastAssistantMessageId = rowId;
    state.toolUseIdToName.set(toolUseId, "ui_show");
    state.toolCallTimestamps.set(toolUseId, { startedAt: 1 });
    state.currentTurnToolUseIds.push(toolUseId);
    return state;
  }

  function surfaceBlockFrom(blocks: ContentBlock[]) {
    return blocks
      .filter((b) => b.type === "ui_surface")
      .find((b) => b.surfaceId === SURFACE_ID);
  }

  describe("a one-shot surface answered before its turn persists", () => {
    test("carries its completion through the message_complete appender", async () => {
      const ctx = makeContext();
      showOneShotChoice(ctx);

      await handleSurfaceAction(ctx, SURFACE_ID, "inbox", CHOICE_PAYLOAD);

      expect(
        broadcasts.filter((m) => m.type === "ui_surface_complete"),
      ).toHaveLength(1);

      const built = buildPersistedAssistantContent(
        [{ type: "text", text: "Which one?" }],
        ctx.currentTurnSurfaces,
      );

      const block = surfaceBlockFrom(built);
      expect(block?.completed).toBe(true);
      expect(block).toHaveProperty("completionSummary", EXPECTED_SUMMARY);
    });

    test("carries its completion through the tool-result appender", async () => {
      const ctx = makeContext();
      showOneShotChoice(ctx);
      const rowId = await seedReservedRow();

      await handleSurfaceAction(ctx, SURFACE_ID, "inbox", CHOICE_PAYLOAD);

      const toolUseId = "toolu_ui_show_1";
      handleToolResult(makeToolState(toolUseId, rowId), makeHandlerDeps(ctx), {
        type: "tool_result",
        toolUseId,
        content: "Surface displayed",
        isError: false,
      });

      const row = getMessageById(rowId);
      const block = surfaceBlockFrom(
        contentBlockArraySchema.parse(row!.content),
      );
      expect(block?.completed).toBe(true);
      expect(block).toHaveProperty("completionSummary", EXPECTED_SUMMARY);
    });

    test("survives a ui_update that respreads the snapshot before the turn ends", async () => {
      const ctx = makeContext();
      showOneShotChoice(ctx);

      await handleSurfaceAction(ctx, SURFACE_ID, "inbox", CHOICE_PAYLOAD);

      // The `ui_update` merge path replaces the entry with a spread copy.
      const snapshot = ctx.currentTurnSurfaces[0];
      if (snapshot.surfaceType !== "choice") {
        throw new Error("Expected a choice snapshot");
      }
      const data = { ...CHOICE_DATA, title: "Pick one (updated)" };
      ctx.currentTurnSurfaces[0] = { ...snapshot, data };

      const built = buildPersistedAssistantContent([], ctx.currentTurnSurfaces);

      expect(surfaceBlockFrom(built)?.completed).toBe(true);
    });
  });

  describe("a surface with neither a persisted block nor a turn snapshot", () => {
    test("still reports the completion as safe to announce", () => {
      const ctx = makeContext();

      expect(markSurfaceCompleted(ctx, "surface-ephemeral-1", "Done")).toBe(
        true,
      );
      expect(ctx.currentTurnSurfaces).toHaveLength(0);
    });

    test("completes a standalone surface and broadcasts it", async () => {
      const ctx = makeContext();
      let resolved: unknown;
      ctx.pendingStandaloneSurfaces!.set(SURFACE_ID, {
        resolve: (result: unknown) => {
          resolved = result;
        },
        timer: setTimeout(() => {}, 0),
        surfaceType: "choice",
      });
      ctx.surfaceState.set(SURFACE_ID, {
        surfaceType: "choice",
        data: CHOICE_DATA,
      });

      await handleSurfaceAction(ctx, SURFACE_ID, "inbox", CHOICE_PAYLOAD);

      expect(resolved).toBeDefined();
      expect(
        broadcasts.filter((m) => m.type === "ui_surface_complete"),
      ).toHaveLength(1);
      // Nothing to stamp: a standalone surface never enters the turn snapshot.
      expect(ctx.currentTurnSurfaces).toHaveLength(0);
    });
  });
});

describe("handleSurfaceAction — launch_conversation dispatch", () => {
  const publishCalls: unknown[] = [];
  let nextKeyStoreResult = { conversationId: "conv-new" };
  let trustContextOnConversation: unknown | null = null;
  const fakeConversation = {
    setTrustContext: (c: unknown) => {
      trustContextOnConversation = c;
    },
  };
  const processMessageCalls: Array<{
    conversationId: string;
    content: string;
  }> = [];
  let resolveProcess = () => {};
  let rejectProcess: (err: Error) => void = () => {};
  let markProcessStarted = () => {};
  let processStartedPromise = new Promise<void>((resolve) => {
    markProcessStarted = resolve;
  });
  beforeEach(() => {
    publishCalls.length = 0;
    resetProcessHarness();
    nextKeyStoreResult = { conversationId: "conv-new" };
    setHubPublishOverrideForTesting((event) => {
      publishCalls.push(event);
    });
    spyOn(keyStore, "getOrCreateConversation").mockImplementation(() => ({
      ...nextKeyStoreResult,
      conversationType: "chat",
      created: true,
    }));
    spyOn(crudModule, "updateConversationTitle").mockImplementation(() => {});
    spyOn(conversationStore, "getOrCreateConversation").mockImplementation(
      async () => asConversation(fakeConversation),
    );
    spyOn(processMessage, "processMessageInBackground").mockImplementation(
      (conversationId, content) => {
        processMessageCalls.push({ conversationId, content });
        markProcessStarted();
        return new Promise<{ messageId: string }>((resolve, reject) => {
          resolveProcess = () => resolve({ messageId: "msg-1" });
          rejectProcess = reject;
        });
      },
    );
  });
  afterEach(() => {
    setHubPublishOverrideForTesting();
    mock.restore();
  });
  type SurfaceType = import("../api/surfaces.js").SurfaceType;

  // ── Harness reset helper ───────────────────────────────────────────

  function resetProcessHarness(): void {
    processMessageCalls.length = 0;

    trustContextOnConversation = null;
    resolveProcess = () => {};
    rejectProcess = () => {};
    processStartedPromise = new Promise<void>((resolve) => {
      markProcessStarted = resolve;
    });
  }

  // ── Surface-context harness ────────────────────────────────────────

  interface HarnessContext extends Conversation {
    sent: AssistantEvent[];
    enqueueCalls: Array<{ content: string }>;
    processCalls: Array<{ content: string }>;
  }

  function makeContext(overrides?: Partial<Conversation>): HarnessContext {
    const sent: AssistantEvent[] = [];
    const enqueueCalls: Array<{ content: string }> = [];
    const processCalls: Array<{ content: string }> = [];

    const base = asConversation({
      conversationId: "origin-conv-id",
      emit: (msg) => sent.push(msg),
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
      enqueueMessage: (options) => {
        enqueueCalls.push({ content: options.content });
        return { queued: false, requestId: "enq-req" };
      },
      getQueueDepth: () => 0,
      processMessage: async (options) => {
        processCalls.push({ content: options.content });
        return "ok";
      },
      withSurface: createSurfaceMutex(),
      ...overrides,
    });

    return Object.assign(base, {
      sent,
      enqueueCalls,
      processCalls,
    });
  }

  /**
   * Register a surface on `ctx`. Launcher cards arrive as history-restored
   * surfaces (no `pendingSurfaceActions` entry) — matching how the card
   * actually reaches `handleSurfaceAction` after reconstruction.
   */
  function registerCardSurface(ctx: Conversation, surfaceId: string): void {
    ctx.surfaceState.set(surfaceId, {
      surfaceType: "card",
      data: { title: "Launch" },
    });
  }

  // Helper: filter captured publish calls down to `open_conversation`
  // events. Typed so assertions can reach the inner `message` payload.
  function openConversationEvents(): Array<{
    conversationId?: string;
    message: {
      type: "open_conversation";
      conversationId: string;
      title?: string;
      anchorMessageId?: string;
      focus?: boolean;
    };
  }> {
    return publishCalls
      .filter((e): e is { message: { type: "open_conversation" } } => {
        const ev = z
          .looseObject({
            message: z.looseObject({ type: z.string().optional() }).optional(),
          })
          .parse(e);
        return ev.message?.type === "open_conversation";
      })
      .map((event) =>
        z
          .object({
            conversationId: z.string().optional(),
            message: OpenConversationEventSchema,
          })
          .parse(event),
      );
  }

  // ── Tests ──────────────────────────────────────────────────────────

  test("launches new conversation with inherited trust context and no chat message", async () => {
    nextKeyStoreResult = { conversationId: "conv-launched-1" };

    const originTrustContext: TrustContext = {
      sourceChannel: "cadet",
      trustClass: "guardian",
      guardianChatId: "chat-guardian",
      guardianPrincipalId: "principal-guardian",
    };
    const ctx = makeContext({ trustContext: originTrustContext });
    registerCardSurface(ctx, "surface-1");

    const result = await handleSurfaceAction(ctx, "surface-1", "launch", {
      _action: "launch_conversation",
      title: "New Thread",
      seedPrompt: "S",
    });

    // 1. Response shape.
    expect(result).toEqual({
      accepted: true,
      conversationId: "conv-launched-1",
    });

    // 2. Exactly ONE `open_conversation` event was published for the new
    //    id, with focus: false. `launchConversation` is the sole emitter;
    //    `handleSurfaceAction` delegates entirely to it.
    const openEvents = openConversationEvents();
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0].message.conversationId).toBe("conv-launched-1");
    expect(openEvents[0].message.focus).toBe(false);
    expect(openEvents[0].message.title).toBe("New Thread");

    // 3. The spawned conversation inherited the origin's trust context.
    expect(trustContextOnConversation).toEqual(originTrustContext);

    // 4. Seed turn was kicked off fire-and-forget — resolve it to clean
    //    up the pending promise the harness stubbed.
    await processStartedPromise;
    expect(processMessageCalls).toHaveLength(1);
    expect(processMessageCalls[0].content).toBe("S");
    resolveProcess();

    // 5. No chat message side effect on the origin conversation — neither
    //    the LLM pipeline nor the `[User action on app: ...]` text echo.
    expect(ctx.enqueueCalls).toHaveLength(0);
    expect(ctx.processCalls).toHaveLength(0);
    const anyUserActionEcho = ctx.sent.some(
      (msg) =>
        "text" in msg &&
        typeof msg.text === "string" &&
        msg.text.includes("[User action on app:"),
    );
    expect(anyUserActionEcho).toBe(false);
  });

  test("returns error when title or seedPrompt is missing", async () => {
    const ctx = makeContext();
    registerCardSurface(ctx, "surface-2");

    // Missing seedPrompt.
    const missingSeed = await handleSurfaceAction(ctx, "surface-2", "launch", {
      _action: "launch_conversation",
      title: "T",
    });
    expect(missingSeed).toEqual({
      accepted: false,
      error: "missing_title_or_seedPrompt",
    });

    // Missing title.
    const missingTitle = await handleSurfaceAction(ctx, "surface-2", "launch", {
      _action: "launch_conversation",
      seedPrompt: "S",
    });
    expect(missingTitle).toEqual({
      accepted: false,
      error: "missing_title_or_seedPrompt",
    });

    // Neither field: still the same validation error.
    const missingBoth = await handleSurfaceAction(ctx, "surface-2", "launch", {
      _action: "launch_conversation",
    });
    expect(missingBoth).toEqual({
      accepted: false,
      error: "missing_title_or_seedPrompt",
    });

    // No launch-side effects in any of the failed validations — no events,
    // no queued origin-conversation messages.
    expect(publishCalls).toHaveLength(0);
    expect(ctx.enqueueCalls).toHaveLength(0);
  });

  test("omits originTrustContext when origin conversation has none", async () => {
    nextKeyStoreResult = { conversationId: "conv-launched-3" };

    // No `trustContext` on the origin context — simulating the
    // no-inherited-guardian path.
    const ctx = makeContext();
    registerCardSurface(ctx, "surface-3");

    const result = await handleSurfaceAction(ctx, "surface-3", "launch", {
      _action: "launch_conversation",
      title: "T",
      seedPrompt: "S",
    });

    expect(result).toEqual({
      accepted: true,
      conversationId: "conv-launched-3",
    });

    // Trust context was never applied to the spawned conversation.
    expect(trustContextOnConversation).toBeNull();

    // Still exactly one open_conversation event with focus: false.
    const openEvents = openConversationEvents();
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0].message.focus).toBe(false);

    await processStartedPromise;
    resolveProcess();
  });

  test("handler returns before the seed turn resolves (fire-and-forget)", async () => {
    nextKeyStoreResult = { conversationId: "conv-nonblocking" };

    const ctx = makeContext();
    registerCardSurface(ctx, "surface-4");

    // The harness's `persistAndProcessMessage` returns a pending Promise
    // that only resolves when we call `resolveProcess()`. If the helper
    // (or handler) awaited it, `await handleSurfaceAction(...)` below
    // would hang. The fact that it resolves while the seed turn is still
    // pending proves the fire-and-forget behavior that the HTTP route
    // relies on for the fan-out multi-launch UX.
    const result = await handleSurfaceAction(ctx, "surface-4", "launch", {
      _action: "launch_conversation",
      title: "T",
      seedPrompt: "S",
    });

    expect(result).toEqual({
      accepted: true,
      conversationId: "conv-nonblocking",
    });

    // Seed turn is in-flight but not yet resolved. Prove the helper
    // actually invoked it (so we know fire-and-forget is wired), then
    // resolve it to clean up.
    await processStartedPromise;
    expect(processMessageCalls).toHaveLength(1);
    resolveProcess();
  });

  test("seed turn rejection is swallowed by the helper's .catch()", async () => {
    nextKeyStoreResult = { conversationId: "conv-seed-fails" };

    const ctx = makeContext();
    registerCardSurface(ctx, "surface-5");

    const result = await handleSurfaceAction(ctx, "surface-5", "launch", {
      _action: "launch_conversation",
      title: "T",
      seedPrompt: "boom",
    });

    expect(result).toEqual({
      accepted: true,
      conversationId: "conv-seed-fails",
    });

    // Reject the pending seed turn — the helper's `.catch()` handler
    // must swallow it. If it didn't, Bun would surface the unhandled
    // rejection at test-end and this test would fail.
    await processStartedPromise;
    rejectProcess(new Error("seed-turn-failed"));
    // Give the microtask queue a tick so the `.catch()` runs before
    // the test completes.
    await Promise.resolve();
    await Promise.resolve();
  });

  test("dispatches launch even when pendingSurfaceActions has an entry for the surface (first-click case)", async () => {
    // Regression for the gap that left the launch branch unreachable on the
    // FIRST click of a freshly-rendered persistent launcher card. `ui_show`
    // unconditionally sets `pendingSurfaceActions` for any interactive card
    // (regardless of `persistent`), so without this fix `handleSurfaceAction`
    // saw `pending` truthy, skipped the launch dispatch, and fell through to
    // the pending path — emitting the `[User action on card surface: ...]`
    // message and triggering a full LLM round-trip on every click. The plan
    // claimed to eliminate that round-trip; this test enforces it.
    nextKeyStoreResult = { conversationId: "conv-pending-set" };

    const ctx = makeContext({});
    registerCardSurface(ctx, "surface-pending");
    // Simulate `ui_show` having stamped a pending entry for this surface
    // (which it does for any interactive card, including persistent ones).
    ctx.pendingSurfaceActions.set("surface-pending", { surfaceType: "card" });

    const result = await handleSurfaceAction(ctx, "surface-pending", "launch", {
      _action: "launch_conversation",
      title: "T",
      seedPrompt: "S",
    });

    expect(result).toEqual({
      accepted: true,
      conversationId: "conv-pending-set",
    });

    // Exactly one open_conversation event with focus: false — the launch
    // branch ran, not the pending fallthrough.
    const openEvents = openConversationEvents();
    expect(openEvents).toHaveLength(1);
    expect(openEvents[0].message.conversationId).toBe("conv-pending-set");
    expect(openEvents[0].message.focus).toBe(false);

    // Critical: NO message was enqueued onto the origin conversation. If the
    // launch dispatch had fallen through to the pending path, the
    // `[User action on card surface: ...]` text would have been enqueued and
    // an LLM turn would have started.
    expect(ctx.enqueueCalls).toHaveLength(0);

    // Pending entry was deleted so subsequent sibling clicks on the same
    // persistent card aren't blocked behind a stale "owes-an-answer" flag.
    expect(ctx.pendingSurfaceActions.has("surface-pending")).toBe(false);

    await processStartedPromise;
    resolveProcess();
  });
});
