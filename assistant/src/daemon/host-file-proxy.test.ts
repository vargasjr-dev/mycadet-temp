import { afterEach, describe, expect, jest, test } from "bun:test";

import { z } from "zod";

import { minimalValidPng } from "../__tests__/fixtures/image-structure-fixtures.js";
import {
  type BroadcastOverride,
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../runtime/assistant-event-hub.js";

const messageIdSchema = z.string();
const sentMessages: Record<string, unknown>[] = [];
const sentMessageOptions: Parameters<BroadcastOverride>[2][] = [];
let mockHasClient = false;

interface MockClient {
  clientId: string;
  capabilities: string[];
  actorPrincipalId?: string;
}

let mockClients: MockClient[] = [];

setBroadcastOverrideForTesting((msg, _conversationId, options) => {
  // Skip `interaction_resolved` envelopes — pending-interactions emits one
  // on every resolve and these tests assert on host-proxy wire messages.
  if (msg.type === "interaction_resolved") {
    return;
  }
  sentMessages.push(msg);
  sentMessageOptions.push(options);
});
setHubClientsForTesting({
  getClientById: (id: string) => mockClients.find((c) => c.clientId === id),
  getActorPrincipalIdForClient: (id: string) =>
    mockClients.find((c) => c.clientId === id)?.actorPrincipalId,
  listClientsByCapability: (cap: string) => {
    if (mockClients.length > 0) {
      return mockClients.filter((c) => c.capabilities.includes(cap));
    }
    return cap === "host_file" && mockHasClient
      ? [{ clientId: "mock-client", capabilities: ["host_file"] }]
      : [];
  },
  getMostRecentClientByCapability: (cap: string) => {
    if (mockClients.length > 0) {
      return mockClients.find((c) => c.capabilities.includes(cap));
    }
    return cap === "host_file" && mockHasClient ? { id: "mock-client" } : null;
  },
});

// Use the REAL pending-interactions module — the proxy self-registers here.
const { initializeDb } = await import("../persistence/db-init.js");
await initializeDb();
const pendingInteractions = await import("../runtime/pending-interactions.js");
const { HostFileProxy } = await import("./host-file-proxy.js");

describe("HostFileProxy", () => {
  let proxy: InstanceType<typeof HostFileProxy>;

  function setup() {
    sentMessages.length = 0;
    mockHasClient = false;
    mockClients = [];
    pendingInteractions.clear();
    proxy = new HostFileProxy();
  }

  afterEach(() => {
    proxy?.dispose();
    HostFileProxy.reset();
    pendingInteractions.clear();
  });

  describe("request/resolve lifecycle (happy path)", () => {
    test("sends host_file_request and resolves with content", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
      );

      // Verify the request was sent to the client
      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_file_request");
      expect(sent.conversationId).toBe("session-1");
      expect(sent.operation).toBe("read");
      expect(sent.path).toBe("/tmp/test.txt");
      expect(typeof sent.requestId).toBe("string");

      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      // Simulate client response
      proxy.resolve(requestId, {
        content: "file contents here",
        isError: false,
      });

      const result = await resultPromise;
      expect(result.content).toBe("file contents here");
      expect(result.isError).toBe(false);
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });

    test("resolves error responses correctly", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/nonexistent",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.resolve(requestId, {
        content: "ENOENT: no such file or directory",
        isError: true,
      });

      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toContain("ENOENT");
    });

    test("rebuilds image tool results from proxied image payloads", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/Users/test/Desktop/screenshot.png",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.resolve(requestId, {
        content: "Image loaded on host",
        isError: false,
        imageData: minimalValidPng().toString("base64"),
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Image loaded");
      expect(result.content).toContain("/Users/test/Desktop/screenshot.png");
      expect(result.contentBlocks).toHaveLength(1);
      expect(result.contentBlocks?.[0]).toMatchObject({
        type: "image",
        source: {
          media_type: "image/png",
        },
      });
    });

    test("rebuilds audio tool results from proxied audio payloads", async () => {
      setup();

      const resultPromise = proxy.request(
        { operation: "read", path: "/Users/test/Desktop/voice.mp3" },
        "session-1",
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.resolve(requestId, {
        content: "Audio loaded on host",
        isError: false,
        audioData: Buffer.from("fake-audio-bytes").toString("base64"),
        audioMimeType: "audio/mpeg",
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
      expect(result.content).toContain("Audio loaded");
      expect(result.contentBlocks).toHaveLength(1);
      expect(result.contentBlocks?.[0]).toMatchObject({
        type: "file",
        source: {
          media_type: "audio/mpeg",
          filename: "voice.mp3",
        },
      });
    });

    test("handles write operations", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "write",
          path: "/tmp/output.txt",
          content: "new content",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      expect(sent.operation).toBe("write");
      expect(sent.content).toBe("new content");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolve(requestId, {
        content: "File written successfully",
        isError: false,
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });

    test("handles edit operations", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "edit",
          path: "/tmp/file.txt",
          old_string: "foo",
          new_string: "bar",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      expect(sent.operation).toBe("edit");
      expect(sent.old_string).toBe("foo");
      expect(sent.new_string).toBe("bar");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolve(requestId, {
        content: "Edit applied successfully",
        isError: false,
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });
  });

  describe("timeout", () => {
    test("tracks pending state before timeout fires", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/slow.txt",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      // Resolve to avoid test hanging (actual 30s timeout too long for test)
      proxy.resolve(requestId, {
        content: "",
        isError: false,
      });

      await resultPromise;
    });
  });

  describe("abort signal", () => {
    test("resolves with abort result when signal fires", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
        controller.signal,
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      controller.abort();

      const result = await resultPromise;
      expect(result.content).toBe("Aborted");
      expect(result.isError).toBe(true);
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });

    test("sends host_file_cancel to client on abort", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
        controller.signal,
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);

      controller.abort();
      await resultPromise;

      // Second message should be the cancel
      expect(sentMessages).toHaveLength(2);
      const cancelMsg = sentMessages[1];
      expect(cancelMsg.type).toBe("host_file_cancel");
      expect(cancelMsg.requestId).toBe(requestId);
    });

    test("returns immediately if signal already aborted", async () => {
      setup();

      const controller = new AbortController();
      controller.abort();

      const result = await proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
        controller.signal,
      );

      expect(result.content).toBe("Aborted");
      expect(result.isError).toBe(true);
      expect(sentMessages).toHaveLength(0); // No message sent
    });
  });

  describe("isAvailable", () => {
    test("returns false when no client with host_file capability is connected", () => {
      setup();
      mockHasClient = false;
      expect(proxy.isAvailable()).toBe(false);
    });

    test("returns true when a client with host_file capability is connected", () => {
      setup();
      mockHasClient = true;
      expect(proxy.isAvailable()).toBe(true);
    });
  });

  describe("dispose", () => {
    test("rejects all pending requests", () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      proxy.dispose();

      expect(pendingInteractions.get(requestId)).toBeUndefined();
      expect(resultPromise).rejects.toThrow("Host file proxy disposed");
    });

    test("sends host_file_cancel for each pending request on dispose", () => {
      setup();

      const p1 = proxy.request(
        { operation: "read", path: "/tmp/a.txt" },
        "session-1",
      );
      const p2 = proxy.request(
        { operation: "read", path: "/tmp/b.txt" },
        "session-1",
      );
      p1.catch(() => {}); // Expected rejection on dispose
      p2.catch(() => {}); // Expected rejection on dispose

      const requestIds = sentMessages.map((m) =>
        messageIdSchema.parse(m.requestId),
      );
      expect(requestIds).toHaveLength(2);

      proxy.dispose();

      // After the 2 request messages, dispose should have sent 2 cancel messages
      const cancelMessages = sentMessages
        .slice(2)
        .filter((m) => m.type === "host_file_cancel");
      expect(cancelMessages).toHaveLength(2);
      expect(cancelMessages.map((m) => m.requestId)).toContain(requestIds[0]);
      expect(cancelMessages.map((m) => m.requestId)).toContain(requestIds[1]);
    });
  });

  describe("late resolve after abort", () => {
    test("resolve is a no-op after abort (entry already deleted)", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
        controller.signal,
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);

      controller.abort();
      const result = await resultPromise;
      expect(result.content).toBe("Aborted");

      // Late resolve should be silently ignored (no throw, no double-resolve)
      proxy.resolve(requestId, {
        content: "late response",
        isError: false,
      });

      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });
  });

  describe("resolve with unknown requestId", () => {
    test("silently ignores unknown requestId", () => {
      setup();
      // Should not throw
      proxy.resolve("unknown-id", {
        content: "",
        isError: false,
      });
    });
  });

  describe("abort listener lifecycle", () => {
    // Helper that wraps an AbortSignal to observe add/removeEventListener
    // invocations without tripping over tsc's strict overload matching on
    // AbortSignal itself.
    type Spied = {
      signal: AbortSignal;
      addCalls: string[];
      removeCalls: string[];
    };
    function spySignal(source: AbortSignal): Spied {
      const addCalls: string[] = [];
      const removeCalls: string[] = [];

      const origAdd = source.addEventListener.bind(source);
      const origRemove = source.removeEventListener.bind(source);
      source.addEventListener = (
        ...args: Parameters<EventTarget["addEventListener"]>
      ) => {
        addCalls.push(args[0]);

        return origAdd(...args);
      };
      source.removeEventListener = (
        ...args: Parameters<EventTarget["removeEventListener"]>
      ) => {
        removeCalls.push(args[0]);

        return origRemove(...args);
      };
      return { signal: source, addCalls, removeCalls };
    }

    test("removes abort listener from signal after resolve completes", async () => {
      setup();
      const controller = new AbortController();
      const spy = spySignal(controller.signal);

      const resultPromise = proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        spy.signal,
      );

      expect(spy.addCalls).toEqual(["abort"]);
      expect(spy.removeCalls).toEqual([]);

      const requestId = messageIdSchema.parse(sentMessages[0].requestId);
      proxy.resolve(requestId, {
        content: "file contents",
        isError: false,
      });
      await resultPromise;

      // Listener is detached after normal completion.
      expect(spy.removeCalls).toEqual(["abort"]);

      // Subsequent aborts are harmless no-ops (no side effects on the proxy).
      controller.abort();
      // No additional emitted envelopes from the late abort.
      expect(sentMessages).toHaveLength(1);
    });

    test("removes abort listener from signal on timer timeout", async () => {
      setup();

      jest.useFakeTimers();
      try {
        const controller = new AbortController();
        const spy = spySignal(controller.signal);

        const resultPromise = proxy.request(
          { operation: "read", path: "/tmp/slow.txt" },
          "session-1",
          spy.signal,
        );

        expect(spy.addCalls).toEqual(["abort"]);
        expect(spy.removeCalls).toEqual([]);

        const requestId = messageIdSchema.parse(sentMessages[0].requestId);
        expect(pendingInteractions.get(requestId)).toBeDefined();

        // Advance past the 30s internal timeout.
        jest.advanceTimersByTime(31 * 1000);

        const result = await resultPromise;
        expect(result.isError).toBe(true);
        expect(result.content).toContain("Host file proxy timed out");
        expect(pendingInteractions.get(requestId)).toBeUndefined();

        // Listener is detached after the timer fires.
        expect(spy.removeCalls).toEqual(["abort"]);

        // Subsequent aborts should be harmless — no cancel emitted.
        controller.abort();
        expect(sentMessages).toHaveLength(1);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe("pendingInteractions cleanup", () => {
    test("cleans up on abort", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
        controller.signal,
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      controller.abort();
      await resultPromise;

      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });

    test("cleans up for each pending request on dispose", () => {
      setup();

      const p1 = proxy.request(
        { operation: "read", path: "/tmp/a.txt" },
        "session-1",
      );
      const p2 = proxy.request(
        { operation: "read", path: "/tmp/b.txt" },
        "session-1",
      );
      p1.catch(() => {}); // Expected rejection on dispose
      p2.catch(() => {}); // Expected rejection on dispose

      const ids = sentMessages.map((m) => messageIdSchema.parse(m.requestId));
      expect(ids).toHaveLength(2);
      expect(pendingInteractions.get(ids[0])).toBeDefined();
      expect(pendingInteractions.get(ids[1])).toBeDefined();

      proxy.dispose();

      expect(pendingInteractions.get(ids[0])).toBeUndefined();
      expect(pendingInteractions.get(ids[1])).toBeUndefined();
    });

    test("cleans up on normal client-initiated resolveResult", async () => {
      setup();

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
        },
        "session-1",
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      proxy.resolve(requestId, {
        content: "file contents",
        isError: false,
      });

      await resultPromise;
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });
  });

  describe("same-user binding (sourceActorPrincipalId)", () => {
    test("targeted request from same user reaches pendingInteractions", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
      ];

      const resultPromise = proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        "client-A",
        "user-A",
      );

      // Request was registered (made it past the same-user gate).
      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      // Drain to avoid leaks.
      proxy.resolve(requestId, { content: "ok", isError: false });
      await resultPromise;
    });

    test("targeted request from a different user is rejected", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
      ];

      const result = await proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        "client-A",
        "user-B",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("signed in as a different user");
      // No host_file_request was broadcast.
      expect(sentMessages).toHaveLength(0);
    });

    test("targeted request to a client with no actor principal is rejected", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          // actorPrincipalId omitted (legacy/service-token client).
        },
      ];

      const result = await proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        "client-A",
        "user-A",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        "registered without an authenticated user",
      );
      expect(sentMessages).toHaveLength(0);
    });

    test("targeted request without source principal is rejected", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
      ];

      const result = await proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        "client-A",
        undefined,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("no authenticated actor");
      expect(sentMessages).toHaveLength(0);
    });

    test("rejects when the actor has no capable client", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
      ];

      const result = await proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        undefined,
        "user-B",
      );

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain("belongs to this user");
      expect(sentMessages).toHaveLength(0);
    });
    test("auto-resolve picks the same-user client when there's exactly one", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
        {
          clientId: "client-B",
          capabilities: ["host_file"],
          actorPrincipalId: "user-B",
        },
      ];

      const resultPromise = proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        undefined,
        "user-A",
      );

      // Auto-resolved to client-A and broadcast targeted at it.
      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-A");
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.resolve(requestId, { content: "ok", isError: false });
      await resultPromise;
    });

    test("rejects when only a different user has a capable client", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
      ];

      const result = await proxy.request(
        { operation: "read", path: "/tmp/test.txt" },
        "session-1",
        undefined,
        undefined,
        "user-C",
      );

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain("belongs to this user");
      expect(sentMessages).toHaveLength(0);
    });
    test("legacy embedded targetClientId in input still goes through the same-user gate", async () => {
      setup();
      mockClients = [
        {
          clientId: "client-A",
          capabilities: ["host_file"],
          actorPrincipalId: "user-A",
        },
      ];

      // Same-user via embedded input.targetClientId — should succeed.
      const okPromise = proxy.request(
        {
          operation: "read",
          path: "/tmp/ok.txt",
          targetClientId: "client-A",
        },
        "session-1",
        undefined,
        undefined,
        "user-A",
      );
      expect(sentMessages).toHaveLength(1);
      const okRequestId = messageIdSchema.parse(sentMessages[0].requestId);
      proxy.resolve(okRequestId, { content: "ok", isError: false });
      await okPromise;

      // Cross-user via embedded input.targetClientId — should be rejected.
      sentMessages.length = 0;
      const rejectResult = await proxy.request(
        {
          operation: "read",
          path: "/tmp/bad.txt",
          targetClientId: "client-A",
        },
        "session-1",
        undefined,
        undefined,
        "user-B",
      );
      expect(rejectResult.isError).toBe(true);
      expect(sentMessages).toHaveLength(0);
    });
  });
});

/**
 * Tests for HostFileProxy Phase 2 targetClientId behaviour.
 *
 * Covers:
 *  - Explicit targetClientId validation (valid, unknown, incapable)
 *  - Auto-resolve when exactly one host_file-capable client is connected
 *  - Untargeted broadcast when multiple capable clients are connected
 *  - targetClientId propagated into cancel messages (abort + dispose)
 *  - Timeout message includes clientId when resolvedTargetClientId is set
 */

const TEST_PRINCIPAL = "test-user";

describe("HostFileProxy — targetClientId", () => {
  let proxy: InstanceType<typeof HostFileProxy>;

  function setup() {
    sentMessages.length = 0;
    sentMessageOptions.length = 0;
    pendingInteractions.clear();
    mockHasClient = false;
    mockClients = [];
    proxy = new HostFileProxy();
  }

  function setupSingleClient(clientId = "client-1") {
    const entry: MockClient = {
      clientId,
      capabilities: ["host_file"],
      actorPrincipalId: TEST_PRINCIPAL,
    };
    mockClients = [entry];
  }

  function setupMultipleClients(clientIds: string[]) {
    mockClients = clientIds.map((id) => ({
      clientId: id,
      capabilities: ["host_file"],
      actorPrincipalId: TEST_PRINCIPAL,
    }));
  }

  afterEach(() => {
    proxy?.dispose();
    pendingInteractions.clear();
    HostFileProxy.reset();
  });

  // ── Explicit targetClientId — valid ──────────────────────────────────

  describe("explicit targetClientId — valid client with host_file", () => {
    test("resolves to that client and broadcasts with targetClientId option", async () => {
      setup();
      setupSingleClient("client-mac");
      // Also add a second client so explicit targeting is meaningful
      const entry2 = { clientId: "client-linux", capabilities: ["host_file"] };
      mockClients.push(entry2);

      const resultPromise = proxy.request(
        {
          operation: "read",
          path: "/home/user/notes.txt",
          targetClientId: "client-mac",
        },
        "session-1",
        undefined,
        undefined,
        TEST_PRINCIPAL,
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_file_request");
      expect(sent.targetClientId).toBe("client-mac");

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBe("client-mac");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolve(requestId, { content: "file contents", isError: false });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });
  });

  // ── Explicit targetClientId — unknown client ─────────────────────────

  describe("explicit targetClientId — unknown client", () => {
    test("returns error result immediately without broadcasting", async () => {
      setup();
      setupSingleClient("client-mac");

      const result = await proxy.request(
        {
          operation: "read",
          path: "/tmp/file.txt",
          targetClientId: "client-unknown",
        },
        "session-1",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("client-unknown");
      expect(result.content).toContain(
        "assistant clients list --capability host_file",
      );
      // No pending entry should have been created
      expect(sentMessages).toHaveLength(0);
    });

    test("does not create a pending entry for unknown client", async () => {
      setup();

      const result = await proxy.request(
        {
          operation: "write",
          path: "/tmp/out.txt",
          content: "data",
          targetClientId: "client-ghost",
        },
        "session-1",
      );

      expect(result.isError).toBe(true);
      expect(sentMessages).toHaveLength(0);
    });
  });

  // ── Explicit targetClientId — incapable client ───────────────────────

  describe("explicit targetClientId — connected but lacks host_file", () => {
    test("returns error result immediately without broadcasting", async () => {
      setup();
      // Register a client that exists but does not have host_file
      mockClients.push({
        clientId: "client-no-file",
        capabilities: ["host_bash"],
      });

      const result = await proxy.request(
        {
          operation: "read",
          path: "/tmp/test.txt",
          targetClientId: "client-no-file",
        },
        "session-1",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("client-no-file");
      expect(result.content).toContain("does not support host_file");
      expect(sentMessages).toHaveLength(0);
    });
  });

  // ── Auto-resolve single capable client ───────────────────────────────

  describe("auto-resolve single capable client", () => {
    test("resolves target when exactly one host_file-capable client is connected", async () => {
      setup();
      setupSingleClient("client-solo");

      const resultPromise = proxy.request(
        { operation: "read", path: "/tmp/file.txt" },
        "session-1",
        undefined,
        undefined,
        TEST_PRINCIPAL,
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-solo");

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBe("client-solo");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolve(requestId, { content: "ok", isError: false });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });
  });

  // ── No target — multiple capable clients ─────────────────────────────

  describe("no explicit target — multiple capable clients", () => {
    test("broadcasts without targetClientId (untargeted)", async () => {
      setup();
      setupMultipleClients(["client-1", "client-2"]);

      const resultPromise = proxy.request(
        { operation: "read", path: "/tmp/file.txt" },
        "session-1",
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_file_request");
      expect(sent.targetClientId).toBeUndefined();

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBeUndefined();

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolve(requestId, { content: "ok", isError: false });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });
  });

  test("selects the most recently active same-user client when several are connected", async () => {
    setup();
    setupMultipleClients(["client-1", "client-2"]);

    const resultPromise = proxy.request(
      { operation: "read", path: "/tmp/file.txt" },
      "session-1",
      undefined,
      undefined,
      TEST_PRINCIPAL,
    );

    const sent = sentMessages[0];
    expect(sent.targetClientId).toBe("client-1");
    const options: Record<string, unknown> | undefined = sentMessageOptions[0];
    expect(options?.targetClientId).toBe("client-1");

    proxy.resolve(messageIdSchema.parse(sent.requestId), {
      content: "ok",
      isError: false,
    });
    expect((await resultPromise).isError).toBe(false);
  });

  // ── targetClientId in cancel (abort signal) ──────────────────────────

  describe("targetClientId in cancel — abort signal", () => {
    test("cancel broadcast includes targetClientId when request was targeted", async () => {
      setup();
      setupSingleClient("client-abc");

      const controller = new AbortController();
      const resultPromise = proxy.request(
        { operation: "read", path: "/tmp/file.txt" },
        "session-1",
        controller.signal,
        undefined,
        TEST_PRINCIPAL,
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(sent.targetClientId).toBe("client-abc");

      controller.abort();
      await resultPromise;

      // Second message is the cancel
      expect(sentMessages).toHaveLength(2);
      const cancelMsg = sentMessages[1];
      expect(cancelMsg.type).toBe("host_file_cancel");
      expect(cancelMsg.requestId).toBe(requestId);
      expect(cancelMsg.targetClientId).toBe("client-abc");

      const cancelOpts: Record<string, unknown> | undefined =
        sentMessageOptions[1];
      expect(cancelOpts?.targetClientId).toBe("client-abc");
    });
  });

  // ── targetClientId in cancel (dispose) ───────────────────────────────

  describe("targetClientId in cancel — dispose", () => {
    test("dispose cancel broadcast includes targetClientId for targeted request", () => {
      setup();
      setupSingleClient("client-xyz");

      const p = proxy.request(
        { operation: "read", path: "/tmp/file.txt" },
        "session-1",
        undefined,
        undefined,
        TEST_PRINCIPAL,
      );
      p.catch(() => {}); // expected rejection on dispose

      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-xyz");
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.dispose();

      const cancelMessages = sentMessages
        .slice(1)
        .filter((m) => m.type === "host_file_cancel");
      expect(cancelMessages).toHaveLength(1);
      expect(cancelMessages[0].requestId).toBe(requestId);
      expect(cancelMessages[0].targetClientId).toBe("client-xyz");
    });
  });

  // ── Timeout message includes clientId ────────────────────────────────

  describe("timeout message includes clientId", () => {
    test("timeout resolve message mentions resolvedTargetClientId", async () => {
      setup();
      setupSingleClient("client-mac");

      jest.useFakeTimers();
      try {
        const resultPromise = proxy.request(
          { operation: "read", path: "/tmp/slow.txt" },
          "session-1",
          undefined,
          undefined,
          TEST_PRINCIPAL,
        );

        const sent = sentMessages[0];
        expect(sent.targetClientId).toBe("client-mac");

        // Advance past the 30s internal timeout
        jest.advanceTimersByTime(31 * 1000);

        const result = await resultPromise;
        expect(result.isError).toBe(true);
        expect(result.content).toContain("client-mac");
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
