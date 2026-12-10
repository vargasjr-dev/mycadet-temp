import { describe, expect, test } from "bun:test";

import {
  asConversation,
  mockChannelCapabilities,
} from "../__tests__/helpers/mock-conversation.js";
import type { AssistantEvent } from "../api/index.js";
import { DynamicPagePreviewSchema } from "../api/surfaces.js";
import { SurfaceType } from "../api/surfaces.js";
import type { Conversation } from "./conversation.js";
import {
  buildAppOpenPreview,
  createSurfaceMutex,
  surfaceProxyResolver,
} from "./conversation-surfaces.js";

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
