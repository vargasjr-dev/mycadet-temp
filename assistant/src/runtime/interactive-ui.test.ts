/**
 * Tests for the interactive UI request primitive.
 *
 * Exercise strategy:
 *   1. Missing conversation behavior (fail-closed).
 *   2. Delegation to showStandaloneSurface when conversation found.
 *   3. showStandaloneSurface error handling (fail-closed on throw).
 *   4. Surface ID generation and consistency.
 *   5. Decision token minting for submitted confirmation requests.
 *   6. Decision token absence for non-confirmation or non-submitted.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";

import { CancellationReason } from "./interactive-ui-types.js";
import { InteractiveUiRequest } from "./interactive-ui-types.js";
import { InteractiveUiResult } from "./interactive-ui-types.js";

// ---------------------------------------------------------------------------
// Mock state
// ---------------------------------------------------------------------------

const registry = useConversationRegistry();
/** The response sent on receipt of the surface broadcast. */
let clientResponse: Partial<InteractiveUiResult> & {
  status: InteractiveUiResult["status"];
} = {
  status: "submitted",
  actionId: "confirm",
};

/** Simulate a transport failure during the broadcast. */
let broadcastError: Error | null = null;

import { findConversation } from "../daemon/conversation-registry.js";
import { setBroadcastOverrideForTesting } from "./assistant-event-hub.js";
const surfaceCalls: string[] = [];
function connect(id: string) {
  registry.register(id, {
    hasNoClient: false,
    pendingStandaloneSurfaces: new Map(),
    surfaceState: new Map(),
  });
}
setBroadcastOverrideForTesting((event) => {
  if (event.type !== "ui_surface_show") {
    return;
  }
  const ctx = findConversation(event.conversationId)!;
  const pending = ctx.pendingStandaloneSurfaces.get(event.surfaceId)!;
  clearTimeout(pending.timer);
  ctx.pendingStandaloneSurfaces.delete(event.surfaceId);
  surfaceCalls.push(event.surfaceId);
  if (broadcastError) {
    throw broadcastError;
  }
  pending.resolve({ ...clientResponse, surfaceId: event.surfaceId });
});

const { requestInteractiveUi, resetSurfaceIdCounterForTests } =
  await import("./interactive-ui.js");
const { decodeDecisionToken } = await import("./decision-token.js");

// ── Setup ────────────────────────────────────────────────────────────

beforeEach(() => {
  resetSurfaceIdCounterForTests();

  clientResponse = {
    status: "submitted",
    actionId: "confirm",
  };
  broadcastError = null;
  surfaceCalls.length = 0;
});

// ── Conversation not found (fail-closed) ─────────────────────────────

describe("requestInteractiveUi without conversation", () => {
  test("returns cancelled with conversation_not_found reason when conversation not in memory", async () => {
    const request: InteractiveUiRequest = {
      conversationId: "conv-1",
      surfaceType: "confirmation",
      data: { message: "Are you sure?" },
    };

    const result = await requestInteractiveUi(request);

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("conversation_not_found");
    expect(result.surfaceId).toBeString();
    expect(result.surfaceId.length).toBeGreaterThan(0);
    expect(result.actionId).toBeUndefined();
    expect(result.submittedData).toBeUndefined();
    expect(surfaceCalls).toHaveLength(0);
  });

  test("generates a unique surfaceId per call", async () => {
    const request: InteractiveUiRequest = {
      conversationId: "conv-1",
      surfaceType: "confirmation",
      data: {},
    };

    const result1 = await requestInteractiveUi(request);
    const result2 = await requestInteractiveUi(request);

    expect(result1.surfaceId).not.toBe(result2.surfaceId);
  });

  test("does not mint decision token on fail-closed cancel", async () => {
    const result = await requestInteractiveUi({
      conversationId: "conv-failclosed",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("conversation_not_found");
    expect(result.decisionToken).toBeUndefined();
  });
});

// ── Delegation to showStandaloneSurface ──────────────────────────────

describe("requestInteractiveUi with conversation", () => {
  test("delegates to showStandaloneSurface", async () => {
    connect("conv-2");
    clientResponse = {
      status: "submitted",
      actionId: "confirm",
    };

    const request: InteractiveUiRequest = {
      conversationId: "conv-2",
      surfaceType: "confirmation",
      title: "Confirm deletion",
      data: { itemName: "important-file.txt" },
      actions: [
        { id: "confirm", label: "Delete", variant: "danger" },
        { id: "cancel", label: "Cancel", variant: "secondary" },
      ],
      timeoutMs: 30_000,
    };

    const result = await requestInteractiveUi(request);

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("confirm");
    expect(result.surfaceId).toBe(surfaceCalls[0]);
    expect(surfaceCalls).toHaveLength(1);
    expect(surfaceCalls[0]).toStartWith("ui-standalone-");
  });

  test("passes through timed_out status", async () => {
    connect("conv-3");
    clientResponse = {
      status: "timed_out",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-3",
      surfaceType: "confirmation",
      data: {},
      timeoutMs: 100,
    });

    expect(result.status).toBe("timed_out");
    expect(result.surfaceId).toBe(surfaceCalls[0]);
  });

  test("passes through cancelled status", async () => {
    connect("conv-4");
    clientResponse = {
      status: "cancelled",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-4",
      surfaceType: "form",
      data: { fields: ["name", "email"] },
    });

    expect(result.status).toBe("cancelled");
    expect(result.surfaceId).toBe(surfaceCalls[0]);
  });

  test("passes through submitted data", async () => {
    connect("conv-5");
    clientResponse = {
      status: "submitted",
      actionId: "submit",
      submittedData: { name: "Alice", email: "alice@example.com" },
      summary: "Form submitted by user",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-5",
      surfaceType: "form",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("submit");
    expect(result.submittedData).toEqual({
      name: "Alice",
      email: "alice@example.com",
    });
    expect(result.summary).toBe("Form submitted by user");
    expect(result.surfaceId).toBe(surfaceCalls[0]);
  });
});

// ── Error handling (fail-closed on throw) ────────────────────────────

describe("showStandaloneSurface error handling", () => {
  test("returns cancelled with resolver_error reason when showStandaloneSurface throws", async () => {
    connect("conv-7");
    broadcastError = new Error("Surface rendering failed");

    const result = await requestInteractiveUi({
      conversationId: "conv-7",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("resolver_error");
    expect(result.surfaceId).toBeString();
    expect(result.surfaceId.length).toBeGreaterThan(0);
  });

  test("does not mint decision token on error", async () => {
    connect("conv-err-token");
    broadcastError = new Error("kaboom");

    const result = await requestInteractiveUi({
      conversationId: "conv-err-token",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("resolver_error");
    expect(result.decisionToken).toBeUndefined();
  });
});

// ── Surface ID consistency ──────────────────────────────────────────

describe("surfaceId handling", () => {
  test("uses showStandaloneSurface-provided surfaceId when present", async () => {
    connect("conv-9");
    clientResponse = {
      status: "submitted",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-9",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.surfaceId).toBe(surfaceCalls[0]);
  });
});

// ── Decision token minting ──────────────────────────────────────────

describe("decision token", () => {
  test("mints token for affirmative confirm action", async () => {
    connect("conv-token-1");
    clientResponse = {
      status: "submitted",
      actionId: "confirm",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-token-1",
      surfaceType: "confirmation",
      data: { message: "Deploy to production?" },
    });

    expect(result.status).toBe("submitted");
    expect(result.decisionToken).toBeString();
    expect(result.decisionToken!.length).toBeGreaterThan(0);

    const payload = decodeDecisionToken(result.decisionToken!);
    expect(payload).not.toBeNull();
    expect(payload!.conversationId).toBe("conv-token-1");
    expect(payload!.surfaceId).toBe(result.surfaceId);
    expect(payload!.action).toBe("confirm");
    expect(payload!.issuedAt).toBeString();
    expect(payload!.expiresAt).toBeString();
  });

  test("does not mint token for non-confirm actionId", async () => {
    connect("conv-token-approve");
    clientResponse = {
      status: "submitted",
      actionId: "approve",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-token-approve",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("approve");
    expect(result.decisionToken).toBeUndefined();
  });

  test("does not mint token for deny action", async () => {
    connect("conv-token-deny");
    clientResponse = {
      status: "submitted",
      actionId: "deny",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-token-deny",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("deny");
    expect(result.decisionToken).toBeUndefined();
  });

  test("does not mint token when actionId is absent", async () => {
    connect("conv-token-noaction");
    clientResponse = {
      status: "submitted",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-token-noaction",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.decisionToken).toBeUndefined();
  });

  test("token has expiry in the future", async () => {
    connect("conv-token-expiry");
    clientResponse = {
      status: "submitted",
      actionId: "confirm",
    };

    const before = Date.now();
    const result = await requestInteractiveUi({
      conversationId: "conv-token-expiry",
      surfaceType: "confirmation",
      data: {},
    });

    const payload = decodeDecisionToken(result.decisionToken!);
    const expiresAt = new Date(payload!.expiresAt).getTime();
    expect(expiresAt).toBeGreaterThan(before);
    expect(expiresAt).toBeGreaterThan(before + 4 * 60 * 1000);
    expect(expiresAt).toBeLessThanOrEqual(before + 6 * 60 * 1000);
  });

  test("does not mint token for submitted form request", async () => {
    connect("conv-form-notoken");
    clientResponse = {
      status: "submitted",
      actionId: "submit",
      submittedData: { name: "Bob" },
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-form-notoken",
      surfaceType: "form",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.decisionToken).toBeUndefined();
  });

  test("does not mint token for cancelled confirmation", async () => {
    connect("conv-cancel-notoken");
    clientResponse = {
      status: "cancelled",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-cancel-notoken",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.decisionToken).toBeUndefined();
  });

  test("does not mint token for timed_out confirmation", async () => {
    connect("conv-timeout-notoken");
    clientResponse = {
      status: "timed_out",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-timeout-notoken",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("timed_out");
    expect(result.decisionToken).toBeUndefined();
  });

  test("each minted token is unique", async () => {
    connect("conv-unique-1");
    clientResponse = {
      status: "submitted",
      actionId: "confirm",
    };

    const result1 = await requestInteractiveUi({
      conversationId: "conv-unique-1",
      surfaceType: "confirmation",
      data: {},
    });

    const result2 = await requestInteractiveUi({
      conversationId: "conv-unique-1",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result1.decisionToken).not.toBe(result2.decisionToken);
  });
});

// ── Cancellation reason propagation ──────────────────────────────────

describe("cancellation reason", () => {
  test("conversation_not_found reason when conversation not in memory", async () => {
    const result = await requestInteractiveUi({
      conversationId: "conv-reason-not-found",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe(
      "conversation_not_found" satisfies CancellationReason,
    );
  });

  test("resolver_error reason when showStandaloneSurface throws", async () => {
    connect("conv-reason-error");
    broadcastError = new Error("boom");

    const result = await requestInteractiveUi({
      conversationId: "conv-reason-error",
      surfaceType: "form",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe(
      "resolver_error" satisfies CancellationReason,
    );
  });

  test("passes through user_dismissed reason from showStandaloneSurface", async () => {
    connect("conv-reason-user-dismissed");
    clientResponse = {
      status: "cancelled",
      cancellationReason: "user_dismissed",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-reason-user-dismissed",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("cancelled");
    expect(result.cancellationReason).toBe("user_dismissed");
  });

  test("submitted result does not carry cancellationReason", async () => {
    connect("conv-reason-submitted");
    clientResponse = {
      status: "submitted",
      actionId: "confirm",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-reason-submitted",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.cancellationReason).toBeUndefined();
  });

  test("timed_out result does not carry cancellationReason", async () => {
    connect("conv-reason-timeout");
    clientResponse = {
      status: "timed_out",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-reason-timeout",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("timed_out");
    expect(result.cancellationReason).toBeUndefined();
  });
});

// ── Contract shape validation ───────────────────────────────────────

describe("contract shapes", () => {
  test("result contract — submitted with all optional fields", async () => {
    connect("conv-contract");
    clientResponse = {
      status: "submitted",
      actionId: "confirm",
      submittedData: { choice: "yes" },
      summary: "User confirmed the action",
    };

    const result = await requestInteractiveUi({
      conversationId: "conv-contract",
      surfaceType: "confirmation",
      data: {},
    });

    expect(result.status).toBe("submitted");
    expect(result.actionId).toBe("confirm");
    expect(result.submittedData).toEqual({ choice: "yes" });
    expect(result.summary).toBe("User confirmed the action");
    expect(result.surfaceId).toBe(surfaceCalls[0]);
    expect(result.decisionToken).toBeString();
  });
});
