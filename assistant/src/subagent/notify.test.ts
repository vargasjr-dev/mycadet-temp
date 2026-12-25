/**
 * Terminal (and other) parent injections rebuild a stale idle parent before
 * the notification turn, so a reload or credential rotation is visible to
 * that turn. A parent that still has in-flight work keeps its current
 * instance so children are not aborted.
 */
import { beforeEach, describe, expect, test } from "bun:test";

import { useAnthropicRequests } from "../__tests__/helpers/anthropic-requests.js";
import { useCompletedMigrations } from "../__tests__/helpers/completed-migrations.js";
import { seedHistory } from "../__tests__/helpers/conversation-history.js";
import { useConversationRegistry } from "../__tests__/helpers/conversation-registry.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { useWorkspaceDatabase } from "../__tests__/helpers/workspace-database.js";
import { findConversation } from "../daemon/conversation-registry.js";

const parentState = { stale: false, inFlight: false };
useWorkspaceDatabase();
useCompletedMigrations();
const serve = useAnthropicRequests("mainAgent");
const delivered: string[] = [];

const registry = useConversationRegistry();
beforeEach(() => {
  registry.register("parent-1", {
    dispose: () => {},
    isStale: () => parentState.stale,
    hasInFlightWork: () => parentState.inFlight,
    enqueueMessage: (options: { content: string }) => {
      delivered.push(options.content);
      return { queued: true, requestId: "parent-request" };
    },
    kickDrainQueue: async () => {},
  });
});

import { injectMessageIntoParent } from "./notify.js";

describe("injectMessageIntoParent stale rebuild", () => {
  beforeEach(() => {
    parentState.stale = false;
    parentState.inFlight = false;

    delivered.length = 0;
  });

  test("delivers on the live instance when the parent is not stale", () => {
    injectMessageIntoParent("parent-1", "child done");

    expect(delivered).toEqual(["child done"]);
  });

  test("keeps the live instance while the parent still has in-flight work", () => {
    parentState.stale = true;
    parentState.inFlight = true;

    injectMessageIntoParent("parent-1", "child still running");

    expect(delivered).toEqual(["child still running"]);
  });

  test("rebuilds a stale idle parent before the notification turn", async () => {
    parentState.stale = true;
    parentState.inFlight = false;

    seedHistory("parent-1", [
      {
        id: "context",
        role: "user",
        content: [{ type: "text", text: "original request" }],
      },
    ]);
    const original = findConversation("parent-1");
    const requests: string[] = [];
    serve(({ body }) => {
      requests.push(JSON.stringify(body));
      return [{ type: "text", text: "acknowledged" }];
    });
    injectMessageIntoParent("parent-1", "child done");
    await waitFor(
      () =>
        requests.some((request) => request.includes("child done")) &&
        findConversation("parent-1")?.isProcessing() === false,
      { timeoutMs: 10000 },
    );
    expect(findConversation("parent-1")).not.toBe(original);
    expect(delivered).toEqual([]);
    expect(
      requests.filter((request) => request.includes("child done")),
    ).toHaveLength(1);
  });
});
