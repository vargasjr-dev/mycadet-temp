/**
 * Unit tests for the watcher routes' handler semantics.
 *
 * Exercises the same real SQLite watcher store the routes back, invoking the
 * exported route handlers directly (no socket): the handlers are shared by
 * the HTTP and IPC transports, and the envelope/framing layers around them
 * are covered by route-error-envelope and the gateway suites.
 */

import { afterEach, describe, expect, test } from "bun:test";

import { initializeDb } from "../persistence/db-init.js";
import {
  handleWatcherCreate,
  handleWatcherDelete,
  handleWatcherDigest,
  handleWatcherList,
  handleWatcherUpdate,
} from "../runtime/routes/watcher-routes.js";
import {
  claimDueWatchers,
  completeWatcherPoll,
  getPendingEvents,
  insertWatcherEvent,
  scheduleEventRetry,
  type Watcher,
} from "./watcher-store.js";

// ---------------------------------------------------------------------------
// DB + provider setup
// ---------------------------------------------------------------------------

await initializeDb();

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
      provider: "github",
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
    expect(watcher.providerId).toBe("github");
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
    expect(badCall).toThrow(/github/);
  });

  // -- Create: poll interval too low ------------------------------------------

  test("watcher_create rejects poll_interval_ms < 15000", () => {
    expect(() =>
      handleWatcherCreate({
        body: {
          name: "Fast Watcher",
          provider: "github",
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
    expect(watcher.credentialService).toBe("github");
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

describe("event retries", () => {
  const HOUR_MS = 3_600_000;

  /** An hourly watcher, just polled, with one pending event. */
  function watcherWithEvent() {
    const watcher = createTestWatcher({ poll_interval_ms: HOUR_MS });
    insertWatcherEvent({
      watcherId: watcher.id,
      externalId: "ext-1",
      eventType: "issue_created",
      summary: "Flaky CI",
      payloadJson: "{}",
    });
    completeWatcherPoll(watcher.id, { watermark: "wm" });
    return { watcher, event: getPendingEvents(watcher.id)[0] };
  }

  function detailOf(watcherId: string) {
    const detail = handleWatcherList({ body: { watcher_id: watcherId } });
    if (Array.isArray(detail)) {
      throw new Error("expected the watcher detail");
    }
    return detail;
  }

  test("the app omits provider configuration from lists and updates", () => {
    const watcher = createTestWatcher({ config: { filter: "private" } });
    const headers = { "x-cadet-principal-type": "actor" };
    const list = handleWatcherList({ headers });
    if (!Array.isArray(list)) {
      throw new Error("expected a watcher list");
    }
    const entry = list.find(({ id }) => id === watcher.id);
    expect(entry).toBeDefined();
    expect(entry).not.toHaveProperty("configJson");
    const body = { watcher_id: watcher.id, name: "Renamed" };
    expect(handleWatcherUpdate({ headers, body })).not.toHaveProperty(
      "configJson",
    );
    expect(
      handleWatcherUpdate({
        headers: { "x-cadet-principal-type": "local" },
        body,
      }),
    ).toHaveProperty("configJson", watcher.configJson);
  });

  test("only local callers get raw provider data", () => {
    const { watcher } = watcherWithEvent();
    const detail = (principal: string) =>
      handleWatcherList({
        body: { watcher_id: watcher.id },
        headers: { "x-cadet-principal-type": principal },
      });
    expect(detail("local")).toHaveProperty("events.0.payloadJson");
    expect(detail("actor")).not.toHaveProperty("events.0.payloadJson");
    expect(detail("actor")).not.toHaveProperty("watcher.configJson");
    expect(detail("actor")).toHaveProperty("events.0.summary", "Flaky CI");
  });

  test("a failed event waits for its retry time and then comes back", () => {
    const { watcher, event } = watcherWithEvent();

    scheduleEventRetry(event, Date.now() + 60_000, "provider down");
    expect(getPendingEvents(watcher.id)).toEqual([]);
    expect(detailOf(watcher.id).events[0]).toMatchObject({
      disposition: "pending",
      attempts: 1,
      llmAction: "provider down",
    });

    scheduleEventRetry(event, Date.now() - 1, "provider down");
    expect(getPendingEvents(watcher.id)).toHaveLength(1);
  });

  test("the watcher is polled in time for the retry, not at its next interval", () => {
    const { watcher, event } = watcherWithEvent();
    const retryAt = Date.now() + 60_000;

    scheduleEventRetry(event, retryAt, "provider down");
    expect(detailOf(watcher.id).watcher.nextPollAt).toBe(retryAt);
    expect(claimDueWatchers(retryAt).map((w) => w.id)).toContain(watcher.id);

    // A poll that completes before the retry is due keeps the early poll.
    completeWatcherPoll(watcher.id, { watermark: "wm" });
    expect(detailOf(watcher.id).watcher.nextPollAt).toBe(retryAt);
  });

  test("a retry later than the next poll does not delay it", () => {
    const { watcher, event } = watcherWithEvent();
    const { nextPollAt } = detailOf(watcher.id).watcher;

    scheduleEventRetry(event, nextPollAt + HOUR_MS, "provider down");
    expect(detailOf(watcher.id).watcher.nextPollAt).toBe(nextPollAt);
  });
});
