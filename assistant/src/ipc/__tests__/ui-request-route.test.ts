/**
 * Unit tests for the `ui_request` route handler.
 *
 * Exercises the handler directly (no socket) with mock findConversation /
 * showStandaloneSurface to verify submit / cancel / timeout,
 * unknown-conversation, and non-interactive failure scenarios. The envelope
 * and framing layers around the handler are covered by route-error-envelope
 * and the gateway suites.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { InteractiveUiResult } from "../../runtime/interactive-ui-types.js";
import { ROUTES } from "../../runtime/routes/ui-request-routes.js";

// ---------------------------------------------------------------------------
// Mock state — controls what requestInteractiveUi sees
// ---------------------------------------------------------------------------

/** When non-null, findConversation returns this object. */
let mockConversation: Record<string, unknown> | null = {
  conversationId: "conv-test-123",
  hasNoClient: false,
};

/** The result showStandaloneSurface will resolve with. */
let mockSurfaceResult: InteractiveUiResult = {
  status: "submitted",
  actionId: "confirm",
  surfaceId: "mock-surface-1",
};

/** When non-null, showStandaloneSurface throws this error. */
let mockSurfaceThrows: Error | null = null;

// Re-export the real module and override only findConversation.
const realRegistry = await import("../../daemon/conversation-registry.js");
mock.module("../../daemon/conversation-registry.js", () => ({
  ...realRegistry,
  findConversation: (_conversationId: string) => mockConversation ?? undefined,
}));

// Re-export the real module and override only showStandaloneSurface.
// The full module has many exports consumed transitively by the route.
const realSurfaces = await import("../../daemon/conversation-surfaces.js");
mock.module("../../daemon/conversation-surfaces.js", () => ({
  ...realSurfaces,
  showStandaloneSurface: async (
    _ctx: unknown,
    _request: unknown,
    _surfaceId: string,
  ) => {
    if (mockSurfaceThrows) {
      throw mockSurfaceThrows;
    }
    return mockSurfaceResult;
  },
}));

// Import after mocking so the mock bindings are picked up
const { resetSurfaceIdCounterForTests } =
  await import("../../runtime/interactive-ui.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const routeFor = (operationId: string) => {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`no route: ${operationId}`);
  }
  return route;
};

function baseParams(
  overrides?: Partial<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    conversationId: "conv-test-123",
    surfaceType: "confirmation",
    data: { message: "Are you sure?" },
    ...overrides,
  };
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  return routeFor("ui_request").handler({ body }) as Promise<T>;
}

beforeEach(() => {
  resetSurfaceIdCounterForTests();
  mockConversation = { conversationId: "conv-test-123", hasNoClient: false };
  mockSurfaceResult = {
    status: "submitted",
    actionId: "confirm",
    surfaceId: "mock-surface-1",
  };
  mockSurfaceThrows = null;
});

afterEach(() => {
  resetSurfaceIdCounterForTests();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("ui_request route", () => {
  // ── Submit ─────────────────────────────

  test("returns submitted result when user selects an action", async () => {
    mockSurfaceResult = {
      status: "submitted",
      actionId: "confirm",
      surfaceId: "mock-surface-1",
    };

    const result = await call<InteractiveUiResult>({
      ...baseParams(),
      actions: [
        { id: "confirm", label: "Yes", variant: "primary" },
        { id: "deny", label: "No", variant: "secondary" },
      ],
    });

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("confirm");
    expect(result.surfaceId).toBeDefined();
  });

  // ── Cancel ─────────────────────────────

  test("returns cancelled result when user dismisses the surface", async () => {
    mockSurfaceResult = {
      status: "cancelled",
      surfaceId: "mock-surface-2",
    };

    const result = await call<InteractiveUiResult>(baseParams());

    expect(result.status).toBe("cancelled");
  });

  // ── Timeout ─────────────────────────────

  test("returns timed_out result when the surface times out", async () => {
    mockSurfaceResult = {
      status: "timed_out",
      surfaceId: "mock-surface-3",
    };

    const result = await call<InteractiveUiResult>(
      baseParams({ timeoutMs: 1000 }),
    );

    expect(result.status).toBe("timed_out");
  });

  // ── showStandaloneSurface throws (resolver_error) ───────────────

  test("returns cancelled with resolver_error reason when showStandaloneSurface throws", async () => {
    mockSurfaceThrows = new Error("Surface rendering failed");

    const result = await call<InteractiveUiResult>(
      baseParams({ conversationId: "conv-nonexistent" }),
    );

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("resolver_error");
    expect(result.surfaceId).toBeDefined();
  });

  // ── Conversation not in memory (fail-closed) ────────────────

  test("returns cancelled with conversation_not_found when conversation is not in memory", async () => {
    mockConversation = null;

    const result = await call<InteractiveUiResult>(baseParams());

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("conversation_not_found");
    expect(result.surfaceId).toBeDefined();
  });

  // ── Schema validation ────────────────────────

  test("rejects missing conversationId", async () => {
    await expect(
      call({
        surfaceType: "confirmation",
        data: { message: "test" },
      }),
    ).rejects.toThrow();
  });

  test("rejects empty conversationId", async () => {
    await expect(
      call({
        conversationId: "",
        surfaceType: "confirmation",
        data: { message: "test" },
      }),
    ).rejects.toThrow();
  });

  test("rejects invalid surfaceType", async () => {
    await expect(
      call({
        conversationId: "conv-1",
        surfaceType: "unsupported",
        data: {},
      }),
    ).rejects.toThrow();
  });

  test("rejects missing data field", async () => {
    await expect(
      call({
        conversationId: "conv-1",
        surfaceType: "confirmation",
      }),
    ).rejects.toThrow();
  });

  test("rejects non-positive timeoutMs", async () => {
    await expect(
      call({
        conversationId: "conv-1",
        surfaceType: "confirmation",
        data: {},
        timeoutMs: 0,
      }),
    ).rejects.toThrow();
  });

  test("rejects non-integer timeoutMs", async () => {
    await expect(
      call({
        conversationId: "conv-1",
        surfaceType: "confirmation",
        data: {},
        timeoutMs: 1.5,
      }),
    ).rejects.toThrow();
  });

  test("rejects action with empty id", async () => {
    await expect(
      call({
        conversationId: "conv-1",
        surfaceType: "confirmation",
        data: {},
        actions: [{ id: "", label: "OK" }],
      }),
    ).rejects.toThrow();
  });

  test("rejects action with empty label", async () => {
    await expect(
      call({
        conversationId: "conv-1",
        surfaceType: "confirmation",
        data: {},
        actions: [{ id: "ok", label: "" }],
      }),
    ).rejects.toThrow();
  });

  // ── Reserved action IDs ────────────────────────

  test("rejects action with reserved id 'selection_changed'", async () => {
    await expect(
      call({
        ...baseParams(),
        actions: [{ id: "selection_changed", label: "Select" }],
      }),
    ).rejects.toThrow(/reserved/);
  });

  test("rejects action with reserved id 'content_changed'", async () => {
    await expect(
      call({
        ...baseParams(),
        actions: [{ id: "content_changed", label: "Change" }],
      }),
    ).rejects.toThrow(/reserved/);
  });

  test("rejects action with reserved id 'state_update'", async () => {
    await expect(
      call({
        ...baseParams(),
        actions: [{ id: "state_update", label: "Update" }],
      }),
    ).rejects.toThrow(/reserved/);
  });

  test("rejects action with reserved id 'cancel'", async () => {
    await expect(
      call({
        ...baseParams(),
        actions: [{ id: "cancel", label: "Cancel" }],
      }),
    ).rejects.toThrow(/reserved/);
  });

  test("rejects action with reserved id 'dismiss'", async () => {
    await expect(
      call({
        ...baseParams(),
        actions: [{ id: "dismiss", label: "Dismiss" }],
      }),
    ).rejects.toThrow(/reserved/);
  });

  test("rejects when any action in the array uses a reserved id", async () => {
    await expect(
      call({
        ...baseParams(),
        actions: [
          { id: "approve", label: "Approve" },
          { id: "state_update", label: "Bad Action" },
        ],
      }),
    ).rejects.toThrow(/reserved/);
  });

  // ── Optional fields ────────────────────────

  test("accepts request with optional title", async () => {
    mockSurfaceResult = {
      status: "submitted",
      actionId: "ok",
      surfaceId: "mock-surface-title",
      summary: "Confirm Action",
    };

    const result = await call<InteractiveUiResult>(
      baseParams({ title: "Confirm Action" }),
    );

    expect(result.status).toBe("submitted");
    expect(result.summary).toBe("Confirm Action");
  });

  // ── Cancellation reason round-trip ────────────────

  test("round-trips user_dismissed cancellation reason", async () => {
    mockSurfaceResult = {
      status: "cancelled",
      surfaceId: "mock-surface-dismissed",
      cancellationReason: "user_dismissed",
    };

    const result = await call<InteractiveUiResult>(baseParams());

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("user_dismissed");
  });

  test("round-trips conversation_not_found cancellation reason", async () => {
    mockConversation = null;

    const result = await call<InteractiveUiResult>(
      baseParams({ conversationId: "conv-missing" }),
    );

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("conversation_not_found");
  });

  test("submitted result does not carry cancellationReason through IPC", async () => {
    mockSurfaceResult = {
      status: "submitted",
      actionId: "confirm",
      surfaceId: "mock-surface-submitted",
    };

    const result = await call<InteractiveUiResult>(baseParams());

    expect(result.status).toBe("submitted");
    expect(result.cancellationReason).toBeUndefined();
  });

  // ── Conversation found — surface succeeds ───────────────

  test("succeeds when conversation is in memory", async () => {
    mockConversation = {
      conversationId: "conv-in-memory",
      hasNoClient: false,
    };
    mockSurfaceResult = {
      status: "submitted",
      actionId: "confirm",
      surfaceId: "hydrated-surface-conv-in-memory",
    };

    const result = await call<InteractiveUiResult>(
      baseParams({ conversationId: "conv-in-memory" }),
    );

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("confirm");
    expect(result.surfaceId).toContain("conv-in-memory");
  });

  // ── Conversation not in memory ────────────────────

  test("returns cancelled with conversation_not_found for unknown conversation ID", async () => {
    mockConversation = null;

    const result = await call<InteractiveUiResult>(
      baseParams({ conversationId: "conv-truly-unknown-xyz" }),
    );

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("conversation_not_found");
    expect(result.surfaceId).toBeDefined();
  });

  // ── Optional fields (continued) ─────────────────────

  test("accepts form surfaceType with submittedData", async () => {
    mockSurfaceResult = {
      status: "submitted",
      submittedData: { name: "Alice", email: "alice@example.com" },
      surfaceId: "mock-surface-form",
    };

    const result = await call<InteractiveUiResult>({
      conversationId: "conv-form",
      surfaceType: "form",
      data: { fields: [{ name: "name" }, { name: "email" }] },
    });

    expect(result.status).toBe("submitted");
    expect(result.submittedData).toEqual({
      name: "Alice",
      email: "alice@example.com",
    });
  });
});
