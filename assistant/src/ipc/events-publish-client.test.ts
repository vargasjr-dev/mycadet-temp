/**
 * Tests the side-process → daemon publish forwarder. It calls the daemon's
 * `/events/publish` IPC route with the event envelope, and is best-effort: a
 * transport failure is logged, never thrown.
 */

import { beforeEach, describe, expect, test } from "bun:test";

import { useCliRequests } from "../__tests__/requests-mock.js";
import type { AssistantEventEnvelope } from "../api/index.js";

const ipc = useCliRequests();

let ipcResult: { ok: boolean; error?: string } = { ok: true };

const { EVENTS_PUBLISH_IPC_METHOD, forwardEventPublishToDaemon } =
  await import("./events-publish-client.js");

function event(): AssistantEventEnvelope {
  return {
    id: "e1",
    conversationId: "c1",
    emittedAt: "2026-01-01T00:00:00.000Z",
    message: {
      type: "sync_changed",
      tags: ["settings"],
    },
  };
}

beforeEach(() => {
  ipc.on(EVENTS_PUBLISH_IPC_METHOD, () => ipcResult);
  ipcResult = { ok: true };
});

describe("forwardEventPublishToDaemon", () => {
  test("calls the /events/publish route with the event (and options when present)", async () => {
    await forwardEventPublishToDaemon(event(), { excludeClientId: "tab-1" });
    expect(ipc.calls()).toHaveLength(1);
    expect(ipc.calls()[0].method).toBe(EVENTS_PUBLISH_IPC_METHOD);
    expect(ipc.calls()[0].params).toEqual({
      body: { event: event(), options: { excludeClientId: "tab-1" } },
    });
  });

  test("omits options when none are given", async () => {
    await forwardEventPublishToDaemon(event(), undefined);
    expect(ipc.calls()[0].params).toEqual({
      body: { event: event() },
    });
  });

  test("required publishes surface failed delivery", async () => {
    ipcResult = { ok: false, error: "connect failed" };
    await expect(
      forwardEventPublishToDaemon(
        event(),
        { targetClientId: "desktop" },
        { required: true },
      ),
    ).rejects.toThrow("connect failed");
  });
  test("does not throw when the IPC transport fails", async () => {
    ipcResult = { ok: false, error: "connect failed" };
    await expect(
      forwardEventPublishToDaemon(event(), undefined),
    ).resolves.toBeUndefined();
  });
});
