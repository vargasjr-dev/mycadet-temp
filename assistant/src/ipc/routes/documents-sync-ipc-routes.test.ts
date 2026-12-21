/**
 * The daemon-side handler for the worker → daemon documents-changed hand-off.
 * A sidecar worker's own hub has no SSE subscriber, so it asks the daemon to
 * republish the invalidation where clients actually observe it.
 */

import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";

import { captureSyncEvents } from "../../__tests__/helpers/capture-broadcasts.js";
import { DB_MIGRATION_READINESS_EXEMPT_OPERATIONS } from "../../daemon/daemon-readiness.js";
import { DOCUMENTS_CHANGED_COALESCE_MS } from "../../runtime/sync/resource-sync-events.js";
import { NOTIFY_DOCUMENTS_CHANGED_IPC_METHOD } from "../../runtime/sync/worker-daemon-notify.js";
import {
  DOCUMENTS_SYNC_IPC_METHODS,
  handleNotifyDocumentsChanged,
} from "./documents-sync-ipc-routes.js";

const publishedOrigins: Array<string | undefined> = [];

captureSyncEvents((tags, originClientId) => {
  if (tags.includes("documents:list")) {
    publishedOrigins.push(originClientId);
  }
});

describe("documents-sync IPC route", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    publishedOrigins.length = 0;
  });

  afterEach(() => {
    jest.useRealTimers();
  });
  test("republishes the documents-changed invalidation on the daemon", () => {
    const result = handleNotifyDocumentsChanged({ body: {} });
    expect(publishedOrigins).toEqual([]);
    jest.advanceTimersByTime(DOCUMENTS_CHANGED_COALESCE_MS);

    expect(result).toEqual({ ok: true });
    expect(publishedOrigins).toEqual([undefined]);
  });

  test("coalesces worker updates without an origin client id", () => {
    // The hand-off comes from a background turn with no originating client.
    handleNotifyDocumentsChanged({ body: {} });
    handleNotifyDocumentsChanged({ body: {} });
    jest.advanceTimersByTime(DOCUMENTS_CHANGED_COALESCE_MS);

    expect(publishedOrigins).toEqual([undefined]);
  });

  test("is reachable on the IPC surface under the shared method name", () => {
    expect(
      typeof DOCUMENTS_SYNC_IPC_METHODS[NOTIFY_DOCUMENTS_CHANGED_IPC_METHOD],
    ).toBe("function");
  });

  test("is DB-migration readiness gated (absent from the exempt set)", () => {
    expect(
      DB_MIGRATION_READINESS_EXEMPT_OPERATIONS.has(
        NOTIFY_DOCUMENTS_CHANGED_IPC_METHOD,
      ),
    ).toBe(false);
  });
});
