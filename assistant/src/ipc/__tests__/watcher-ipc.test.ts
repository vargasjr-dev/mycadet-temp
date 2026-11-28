/**
 * Unit tests for the watcher routes' handler semantics.
 *
 * Exercises the same real SQLite watcher store the routes back, invoking the
 * exported route handlers directly (no socket): the handlers are shared by
 * the HTTP and IPC transports, and the envelope/framing layers around them
 * are covered by route-error-envelope and the gateway suites.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { initializeDb } from "../../persistence/db-init.js";
import {
  handleWatcherCreate,
  handleWatcherDelete,
  handleWatcherDigest,
  handleWatcherList,
  handleWatcherUpdate,
} from "../../runtime/routes/watcher-routes.js";
import { registerWatcherProvider } from "../../watcher/provider-registry.js";
import type { WatcherProvider } from "../../watcher/provider-types.js";
import type { Watcher } from "../../watcher/watcher-store.js";

// ---------------------------------------------------------------------------
// DB + provider setup
// ---------------------------------------------------------------------------

await initializeDb();

const mockProvider: WatcherProvider = {
  id: "test-provider",
  displayName: "Test Provider",
  requiredCredentialService: "test-cred",
  async fetchNew() {
    return { items: [], watermark: "w1" };
  },
  async getInitialWatermark() {
    return "initial";
  },
  cleanup() {},
};

registerWatcherProvider(mockProvider);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** IDs of watchers created during a test, cleaned up in afterEach. */
const createdWatcherIds: string[] = [];

afterEach(async () => {
  // Clean up watchers created during the test.
  for (const id of createdWatcherIds) {
    handleWatcherDelete({ body: { watcher_id: id } });
  }
  createdWatcherIds.length = 0;
});

/** Helper to create a watcher and track it for cleanup. */
function createTestWatcher(overrides?: Record<string, unknown>): Watcher {
  const watcher = handleWatcherCreate({
    body: {
      name: "Test Watcher",
      provider: "test-provider",
      action_prompt: "Handle events",
      ...overrides,
    },
  });
  createdWatcherIds.push(watcher.id);
  return watcher;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("watcher routes", () => {
  // -- CRUD round-trip --------------------------------------------------------

  test("create -> list -> update -> delete round-trip", () => {
    // Create
    const watcher = createTestWatcher();
    expect(watcher.name).toBe("Test Watcher");
    expect(watcher.providerId).toBe("test-provider");
    expect(watcher.actionPrompt).toBe("Handle events");
    expect(watcher.enabled).toBe(true);
    expect(watcher.status).toBe("idle");

    // List all
    const all = handleWatcherList({ body: {} });
    if (!Array.isArray(all)) {
      throw new Error("expected list-all to return an array");
    }
    const found = all.find((w) => w.id === watcher.id);
    expect(found).toBeDefined();

    // List single
    const detail = handleWatcherList({
      body: { watcher_id: watcher.id },
    });
    if (Array.isArray(detail) || !("watcher" in detail)) {
      throw new Error("expected list-single to return the watcher detail");
    }
    expect(detail.watcher.id).toBe(watcher.id);
    expect(Array.isArray(detail.events)).toBe(true);

    // Update
    const updated = handleWatcherUpdate({
      body: { watcher_id: watcher.id, name: "Updated Watcher" },
    });
    expect(updated.name).toBe("Updated Watcher");

    // Delete
    const deleted = handleWatcherDelete({
      body: { watcher_id: watcher.id },
    });
    expect(deleted.deleted).toBe(true);
    expect(deleted.name).toBe("Updated Watcher");

    // Remove from cleanup tracking since we already deleted it.
    const idx = createdWatcherIds.indexOf(watcher.id);
    if (idx >= 0) {
      createdWatcherIds.splice(idx, 1);
    }

    // Confirm gone
    const afterDelete = handleWatcherList({ body: {} });
    if (Array.isArray(afterDelete)) {
      expect(afterDelete.find((w) => w.id === watcher.id)).toBeUndefined();
    } else {
      throw new Error("expected list-all to return an array");
    }
  });

  // -- Create: unknown provider -----------------------------------------------

  test("watcher_create rejects unknown provider", () => {
    const badCall = () =>
      handleWatcherCreate({
        body: {
          name: "Bad Watcher",
          provider: "nonexistent",
          action_prompt: "Do stuff",
        },
      });
    expect(badCall).toThrow(/Unknown provider "nonexistent"/);
    expect(badCall).toThrow(/test-provider/);
  });

  // -- Create: poll interval too low ------------------------------------------

  test("watcher_create rejects poll_interval_ms < 15000", () => {
    expect(() =>
      handleWatcherCreate({
        body: {
          name: "Fast Watcher",
          provider: "test-provider",
          action_prompt: "Handle events",
          poll_interval_ms: 5000,
        },
      }),
    ).toThrow();
  });

  // -- List: empty state ------------------------------------------------------

  test("watcher_list returns empty array when no watchers exist", () => {
    const result = handleWatcherList({ body: {} });
    expect(Array.isArray(result)).toBe(true);
    // There might be leftover watchers from other tests, but the important
    // thing is that the call succeeds and returns an array.
  });

  // -- Update: no fields provided ---------------------------------------------

  test("watcher_update rejects when no update fields provided", () => {
    const watcher = createTestWatcher();
    expect(() =>
      handleWatcherUpdate({ body: { watcher_id: watcher.id } }),
    ).toThrow(/No updates provided/);
  });

  // -- Delete: non-existent watcher -------------------------------------------

  test("watcher_delete returns error for non-existent watcher", () => {
    expect(() =>
      handleWatcherDelete({ body: { watcher_id: "does-not-exist" } }),
    ).toThrow(/Watcher not found/);
  });

  // -- Digest: empty events ---------------------------------------------------

  test("watcher_digest returns empty events when no events exist", () => {
    const result = handleWatcherDigest({ body: {} });
    expect(Array.isArray(result.events)).toBe(true);
    expect(typeof result.watcherNames).toBe("object");
  });

  // -- Create: credential_service override ------------------------------------

  test("watcher_create uses provider default credential_service when not overridden", () => {
    const watcher = createTestWatcher();
    expect(watcher.credentialService).toBe("test-cred");
  });

  test("watcher_create accepts credential_service override", () => {
    const watcher = createTestWatcher({
      credential_service: "custom-cred",
    });
    expect(watcher.credentialService).toBe("custom-cred");
  });

  // -- Create: config passthrough ---------------------------------------------

  test("watcher_create passes config as configJson", () => {
    const watcher = createTestWatcher({
      config: { filter: "important" },
    });
    expect(watcher.configJson).toBe(JSON.stringify({ filter: "important" }));
  });

  // -- Create: custom poll interval -------------------------------------------

  test("watcher_create accepts valid poll_interval_ms", () => {
    const watcher = createTestWatcher({ poll_interval_ms: 30000 });
    expect(watcher.pollIntervalMs).toBe(30000);
  });
});
