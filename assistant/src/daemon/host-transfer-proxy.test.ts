import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, jest, test } from "bun:test";

import { z } from "zod";

import {
  type BroadcastOverride,
  setBroadcastOverrideForTesting,
  setHubClientsForTesting,
} from "../runtime/assistant-event-hub.js";

const messageIdSchema = z.string();
const sentMessages: Record<string, unknown>[] = [];
const sentMessageOptions: Parameters<BroadcastOverride>[2][] = [];

let mockHasClient = false;
type MockClient = {
  clientId: string;
  capabilities: string[];
  actorPrincipalId?: string;
};
let mockCapableClients: Array<MockClient> = [];
let mockClientRegistry: Map<string, MockClient> = new Map();

// Pre-existing Phase 1 routing tests use a single user identity. The same-user
// check added in the host_transfer fix is exercised separately below.
const TEST_PRINCIPAL = "test-user";

setBroadcastOverrideForTesting((msg, _conversationId, options) => {
  if (msg.type === "interaction_resolved") {
    return;
  }
  sentMessages.push(msg);
  sentMessageOptions.push(options);
});
setHubClientsForTesting({
  getClientById: (clientId: string) => mockClientRegistry.get(clientId),
  getActorPrincipalIdForClient: (clientId: string) =>
    mockClientRegistry.get(clientId)?.actorPrincipalId,
  listClientsByCapability: (_cap: string) =>
    mockHasClient
      ? [{ clientId: "mock-client", capabilities: ["host_file"] }]
      : mockCapableClients,
  getMostRecentClientByCapability: (cap: string) =>
    cap === "host_file" && mockHasClient ? { id: "mock-client" } : null,
});

// Use the REAL pending-interactions module — the proxy self-registers here.
const { initializeDb } = await import("../persistence/db-init.js");
await initializeDb();
const pendingInteractions = await import("../runtime/pending-interactions.js");
const { HostTransferProxy } = await import("./host-transfer-proxy.js");

/**
 * Poll until `sentMessages` reaches the expected length.
 * Avoids the flaky 50ms fixed sleep — CI runners under load can take longer
 * for the async `readFile` inside `requestToHost` to resolve.
 */
async function waitForMessages(
  msgs: unknown[],
  expectedLength: number,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (msgs.length < expectedLength) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `Timed out waiting for ${expectedLength} message(s), got ${msgs.length}`,
      );
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("HostTransferProxy", () => {
  let proxy: InstanceType<typeof HostTransferProxy>;
  let tempDir: string;

  function setup() {
    sentMessages.length = 0;
    mockHasClient = false;
    pendingInteractions.clear();
    proxy = new HostTransferProxy();
  }

  afterEach(async () => {
    proxy?.dispose();
    HostTransferProxy.reset();
    pendingInteractions.clear();
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  describe("requestToHost lifecycle", () => {
    test("reads source file, sends host_transfer_request with to_host direction", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      const fileContent = "hello world";
      await globalThis.Bun.write(srcPath, fileContent);

      const expectedSha256 = createHash("sha256")
        .update(Buffer.from(fileContent))
        .digest("hex");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-123",
      });

      // Wait for the async file read to complete and message to be sent
      await waitForMessages(sentMessages, 1);

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.direction).toBe("to_host");
      expect(sent.conversationId).toBe("conv-123");
      expect(sent.destPath).toBe("/host/dest.txt");
      expect(sent.sizeBytes).toBe(Buffer.from(fileContent).length);
      expect(sent.sha256).toBe(expectedSha256);
      expect(sent.overwrite).toBe(false);
      expect(typeof sent.requestId).toBe("string");
      expect(typeof sent.transferId).toBe("string");

      const requestId = messageIdSchema.parse(sent.requestId);
      const transferId = messageIdSchema.parse(sent.transferId);
      expect(proxy.hasPendingTransfer(transferId)).toBe(true);

      // Resolve the transfer
      proxy.resolveTransferResult(requestId, {
        isError: false,
        bytesWritten: Buffer.from(fileContent).length,
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
      expect(result.content).toContain("successfully");
      expect(result.content).toContain(String(Buffer.from(fileContent).length));
    });

    test("resolves with error when source file does not exist", async () => {
      setup();

      const result = await proxy.requestToHost({
        sourcePath: "/nonexistent/path/file.txt",
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-123",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("Failed to read source file");
    });

    test("resolves with error result from client", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "content");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-123",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.resolveTransferResult(requestId, {
        isError: true,
        errorMessage: "Permission denied",
      });

      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Permission denied");
    });
  });

  describe("requestToSandbox lifecycle", () => {
    test("sends host_transfer_request with to_sandbox direction", async () => {
      setup();

      const resultPromise = proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath: "/sandbox/dest.txt",
        conversationId: "conv-456",
      });

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.direction).toBe("to_sandbox");
      expect(sent.conversationId).toBe("conv-456");
      expect(sent.sourcePath).toBe("/host/source.txt");
      expect(typeof sent.requestId).toBe("string");
      expect(typeof sent.transferId).toBe("string");

      const transferId = messageIdSchema.parse(sent.transferId);
      expect(proxy.hasPendingTransfer(transferId)).toBe(true);

      proxy.cancel(messageIdSchema.parse(sent.requestId));
      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Transfer cancelled");
    });
  });

  describe("receiveTransferContent", () => {
    test("writes file and verifies SHA-256 for to_sandbox transfer", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const destPath = join(tempDir, "received.txt");
      const fileData = Buffer.from("received content");
      const sha256 = createHash("sha256").update(fileData).digest("hex");

      const resultPromise = proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath,
        conversationId: "conv-789",
      });

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      const receiveResult = await proxy.receiveTransferContent(
        transferId,
        fileData,
        sha256,
      );

      expect(receiveResult.accepted).toBe(true);

      const result = await resultPromise;
      expect(result.isError).toBe(false);
      expect(result.content).toContain("received.txt");

      // Verify the file was written
      const written = await readFile(destPath, "utf-8");
      expect(written).toBe("received content");
    });

    test("rejects with SHA-256 mismatch", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const destPath = join(tempDir, "received.txt");
      const fileData = Buffer.from("received content");

      const resultPromise = proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath,
        conversationId: "conv-789",
      });

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      const receiveResult = await proxy.receiveTransferContent(
        transferId,
        fileData,
        "0000000000000000000000000000000000000000000000000000000000000000",
      );

      expect(receiveResult.accepted).toBe(false);
      expect(receiveResult.error).toContain("SHA-256 mismatch");

      // The transfer should still be pending (not resolved on mismatch)
      expect(proxy.hasPendingTransfer(transferId)).toBe(true);

      // Clean up
      proxy.cancel(messageIdSchema.parse(sent.requestId));
      await resultPromise;
    });

    test("returns error for unknown transfer ID", async () => {
      setup();

      const receiveResult = await proxy.receiveTransferContent(
        "unknown-transfer-id",
        Buffer.from("data"),
        "hash",
      );

      expect(receiveResult.accepted).toBe(false);
      expect(receiveResult.error).toContain("Unknown or expired");
    });
  });

  describe("getTransferContent", () => {
    test("returns file buffer for to_host transfer", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      const fileContent = "transfer me";
      await globalThis.Bun.write(srcPath, fileContent);

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: true,
        conversationId: "conv-123",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      const content = proxy.getTransferContent(transferId);
      expect(content).not.toBeNull();
      expect(content!.buffer.toString()).toBe(fileContent);
      expect(content!.sizeBytes).toBe(Buffer.from(fileContent).length);
      expect(content!.sha256).toBe(
        createHash("sha256").update(Buffer.from(fileContent)).digest("hex"),
      );

      // Resolve the transfer to avoid hanging
      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, {
        isError: false,
        bytesWritten: content!.sizeBytes,
      });
      await resultPromise;
    });

    test("single-use: second getTransferContent returns null", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "content");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: true,
        conversationId: "conv-123",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      // First access returns content
      const content1 = proxy.getTransferContent(transferId);
      expect(content1).not.toBeNull();

      // Second access returns null (single-use)
      const content2 = proxy.getTransferContent(transferId);
      expect(content2).toBeNull();

      // Resolve the transfer to avoid hanging
      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });

    test("returns null for unknown transfer ID", () => {
      setup();
      const content = proxy.getTransferContent("unknown-id");
      expect(content).toBeNull();
    });
  });

  describe("takeJustConsumedTransferMetadata", () => {
    test("returns size+sha256 immediately after getTransferContent", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      const fileContent = "header metadata test";
      await globalThis.Bun.write(srcPath, fileContent);

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: true,
        conversationId: "conv-meta-1",
      });

      await waitForMessages(sentMessages, 1);
      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      const expectedSize = Buffer.from(fileContent).length;
      const expectedSha = createHash("sha256")
        .update(Buffer.from(fileContent))
        .digest("hex");

      // Handler consumes content; metadata should now be available for the
      // GET-content route's responseHeaders resolver.
      const content = proxy.getTransferContent(transferId);
      expect(content).not.toBeNull();

      const meta = proxy.takeJustConsumedTransferMetadata(transferId);
      expect(meta).toEqual({ sizeBytes: expectedSize, sha256: expectedSha });

      // Resolve the transfer to avoid hanging
      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, {
        isError: false,
        bytesWritten: expectedSize,
      });
      await resultPromise;
    });

    test("single-use: second take returns null", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "x");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: true,
        conversationId: "conv-meta-2",
      });

      await waitForMessages(sentMessages, 1);
      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      proxy.getTransferContent(transferId);
      expect(proxy.takeJustConsumedTransferMetadata(transferId)).not.toBeNull();
      expect(proxy.takeJustConsumedTransferMetadata(transferId)).toBeNull();

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });

    test("returns null when getTransferContent was never called", () => {
      setup();
      expect(
        proxy.takeJustConsumedTransferMetadata("never-consumed-id"),
      ).toBeNull();
    });

    test("returns null for unknown transfer ID even after a different transfer was consumed", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "x");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: true,
        conversationId: "conv-meta-3",
      });

      await waitForMessages(sentMessages, 1);
      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      proxy.getTransferContent(transferId);

      // Different transferId should still return null
      expect(proxy.takeJustConsumedTransferMetadata("other-id")).toBeNull();

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });
  });

  describe("timeout behavior", () => {
    /** Use a very short real timeout instead of fake timers to avoid deadlocks in Bun. */
    const SHORT_TIMEOUT_MS = 150;

    afterAll(() => {
      HostTransferProxy._testTimeoutOverrideMs = undefined;
    });

    test("resolves with timeout error for to_host when client never responds", async () => {
      HostTransferProxy._testTimeoutOverrideMs = SHORT_TIMEOUT_MS;
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      // Create a small file
      await globalThis.Bun.write(srcPath, "small");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-123",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      expect(
        proxy.hasPendingTransfer(messageIdSchema.parse(sent.transferId)),
      ).toBe(true);

      // Wait for the short timeout to fire
      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toContain("timed out");
    });

    test("resolves with timeout error for to_sandbox when client never responds", async () => {
      HostTransferProxy._testTimeoutOverrideMs = SHORT_TIMEOUT_MS;
      setup();

      const resultPromise = proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath: "/sandbox/dest.txt",
        conversationId: "conv-123",
      });

      const sent = sentMessages[0];
      expect(
        proxy.hasPendingTransfer(messageIdSchema.parse(sent.transferId)),
      ).toBe(true);

      // Wait for the short timeout to fire
      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toContain("timed out");
    });
  });

  describe("abort signal", () => {
    test("resolves with abort result when signal fires for to_host", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "content");

      const controller = new AbortController();
      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-123",
        },
        controller.signal,
      );

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);
      expect(proxy.hasPendingTransfer(transferId)).toBe(true);

      controller.abort();

      const result = await resultPromise;
      expect(result.content).toBe("Aborted");
      expect(result.isError).toBe(true);
      expect(proxy.hasPendingTransfer(transferId)).toBe(false);
    });

    test("resolves with abort result when signal fires for to_sandbox", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-123",
        },
        controller.signal,
      );

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);
      expect(proxy.hasPendingTransfer(transferId)).toBe(true);

      controller.abort();

      const result = await resultPromise;
      expect(result.content).toBe("Aborted");
      expect(result.isError).toBe(true);
      expect(proxy.hasPendingTransfer(transferId)).toBe(false);
    });

    test("sends host_transfer_cancel on abort", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-123",
        },
        controller.signal,
      );

      controller.abort();
      await resultPromise;

      // Second message should be the cancel
      expect(sentMessages).toHaveLength(2);
      const cancelMsg = sentMessages[1];
      expect(cancelMsg.type).toBe("host_transfer_cancel");
    });

    test("returns immediately if signal already aborted (to_host)", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "content");

      const controller = new AbortController();
      controller.abort();

      const result = await proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-123",
        },
        controller.signal,
      );

      expect(result.content).toBe("Aborted");
      expect(result.isError).toBe(true);
      expect(sentMessages).toHaveLength(0);
    });

    test("returns immediately if signal already aborted (to_sandbox)", async () => {
      setup();

      const controller = new AbortController();
      controller.abort();

      const result = await proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-123",
        },
        controller.signal,
      );

      expect(result.content).toBe("Aborted");
      expect(result.isError).toBe(true);
      expect(sentMessages).toHaveLength(0);
    });
  });

  describe("cancel", () => {
    test("cancels a pending to_sandbox transfer", async () => {
      setup();

      const resultPromise = proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath: "/sandbox/dest.txt",
        conversationId: "conv-123",
      });

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      const transferId = messageIdSchema.parse(sent.transferId);

      expect(proxy.hasPendingTransfer(transferId)).toBe(true);

      proxy.cancel(requestId);

      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Transfer cancelled");
      expect(proxy.hasPendingTransfer(transferId)).toBe(false);

      // Should have sent cancel message
      const cancelMsg = sentMessages[1];
      expect(cancelMsg.type).toBe("host_transfer_cancel");
      expect(cancelMsg.requestId).toBe(requestId);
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

      const p1 = proxy.requestToSandbox({
        sourcePath: "/host/a.txt",
        destPath: "/sandbox/a.txt",
        conversationId: "conv-123",
      });
      const p2 = proxy.requestToSandbox({
        sourcePath: "/host/b.txt",
        destPath: "/sandbox/b.txt",
        conversationId: "conv-123",
      });
      p1.catch(() => {}); // Expected rejection on dispose
      p2.catch(() => {}); // Expected rejection on dispose

      const transferIds = sentMessages.map((m) =>
        messageIdSchema.parse(m.transferId),
      );
      expect(transferIds).toHaveLength(2);

      proxy.dispose();

      expect(proxy.hasPendingTransfer(transferIds[0]!)).toBe(false);
      expect(proxy.hasPendingTransfer(transferIds[1]!)).toBe(false);
    });

    test("sends host_transfer_cancel for each pending request on dispose", () => {
      setup();

      const p1 = proxy.requestToSandbox({
        sourcePath: "/host/a.txt",
        destPath: "/sandbox/a.txt",
        conversationId: "conv-123",
      });
      const p2 = proxy.requestToSandbox({
        sourcePath: "/host/b.txt",
        destPath: "/sandbox/b.txt",
        conversationId: "conv-123",
      });
      p1.catch(() => {}); // Expected rejection on dispose
      p2.catch(() => {}); // Expected rejection on dispose

      const requestIds = sentMessages.map((m) =>
        messageIdSchema.parse(m.requestId),
      );
      expect(requestIds).toHaveLength(2);

      proxy.dispose();

      const cancelMessages = sentMessages
        .slice(2)
        .filter((m) => m.type === "host_transfer_cancel");
      expect(cancelMessages).toHaveLength(2);
      expect(cancelMessages.map((m) => m.requestId)).toContain(requestIds[0]);
      expect(cancelMessages.map((m) => m.requestId)).toContain(requestIds[1]);
    });
  });

  describe("resolveTransferResult with unknown requestId", () => {
    test("silently ignores unknown requestId", () => {
      setup();
      // Should not throw
      proxy.resolveTransferResult("unknown-id", {
        isError: false,
        bytesWritten: 0,
      });
    });
  });

  describe("pendingInteractions cleanup", () => {
    test("cleans up on abort", async () => {
      setup();

      const controller = new AbortController();
      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-123",
        },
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

      const p1 = proxy.requestToSandbox({
        sourcePath: "/host/a.txt",
        destPath: "/sandbox/a.txt",
        conversationId: "conv-123",
      });
      const p2 = proxy.requestToSandbox({
        sourcePath: "/host/b.txt",
        destPath: "/sandbox/b.txt",
        conversationId: "conv-123",
      });
      p1.catch(() => {}); // Expected rejection on dispose
      p2.catch(() => {}); // Expected rejection on dispose

      const ids = sentMessages.map((m) => messageIdSchema.parse(m.requestId));
      expect(ids).toHaveLength(2);

      proxy.dispose();

      expect(pendingInteractions.get(ids[0])).toBeUndefined();
      expect(pendingInteractions.get(ids[1])).toBeUndefined();
    });

    test("cleans up on normal resolveTransferResult", async () => {
      setup();
      tempDir = await mkdtemp(join(tmpdir(), "htp-test-"));
      const srcPath = join(tempDir, "source.txt");
      await globalThis.Bun.write(srcPath, "content");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-123",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(pendingInteractions.get(requestId)).toBeDefined();

      proxy.resolveTransferResult(requestId, {
        isError: false,
        bytesWritten: 7,
      });

      await resultPromise;
      expect(pendingInteractions.get(requestId)).toBeUndefined();
    });
  });
});

describe("HostTransferProxy — targetClientId", () => {
  let proxy: InstanceType<typeof HostTransferProxy>;

  function setup() {
    sentMessages.length = 0;
    sentMessageOptions.length = 0;
    pendingInteractions.clear();
    mockHasClient = false;
    mockCapableClients = [];
    mockClientRegistry = new Map();
    HostTransferProxy.reset();
    proxy = new HostTransferProxy();
  }

  function setupSingleClient(clientId = "client-1") {
    const entry: MockClient = {
      clientId,
      capabilities: ["host_file"],
      actorPrincipalId: TEST_PRINCIPAL,
    };
    mockCapableClients = [entry];
    mockClientRegistry.set(clientId, entry);
  }

  afterEach(() => {
    proxy?.dispose();
    pendingInteractions.clear();
    HostTransferProxy.reset();
  });

  // ── requestToHost() — explicit valid targetClientId ───────────────────

  describe("requestToHost() — explicit valid targetClientId", () => {
    test("broadcasts with targetClientId in message body and options", async () => {
      setup();
      setupSingleClient("client-mac");

      // Create a fake file for requestToHost to read
      const fileContent = "hello";
      const srcPath = `/tmp/htp-targeted-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, fileContent);

      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-1",
          targetClientId: "client-mac",
        },
        undefined,
        TEST_PRINCIPAL,
      );

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.targetClientId).toBe("client-mac");

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBe("client-mac");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, {
        isError: false,
        bytesWritten: 5,
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });
  });

  // ── requestToHost() — auto-resolve single capable client ─────────────

  describe("requestToHost() — auto-resolve when exactly one capable client", () => {
    test("auto-resolves targetClientId to the single capable client", async () => {
      setup();
      setupSingleClient("client-solo");

      const srcPath = `/tmp/htp-targeted-solo-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "content");

      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-2",
        },
        undefined,
        TEST_PRINCIPAL,
      );

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-solo");

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBe("client-solo");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      const result = await resultPromise;
      expect(result.isError).toBe(false);
    });
  });

  // ── requestToHost() — unknown targetClientId ─────────────────────────

  describe("requestToHost() — unknown targetClientId", () => {
    test("returns error immediately without broadcasting", async () => {
      setup();
      // No clients registered

      const result = await proxy.requestToHost({
        sourcePath: "/tmp/file.txt",
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-3",
        targetClientId: "client-ghost",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("client-ghost");
      expect(result.content).toContain(
        "assistant clients list --capability host_file",
      );
      expect(sentMessages).toHaveLength(0);
    });
  });

  // ── requestToHost() — incapable client ───────────────────────────────

  describe("requestToHost() — client lacks host_file capability", () => {
    test("returns error immediately without broadcasting", async () => {
      setup();
      mockClientRegistry.set("client-no-file", {
        clientId: "client-no-file",
        capabilities: ["host_bash"],
      });

      const result = await proxy.requestToHost({
        sourcePath: "/tmp/file.txt",
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-4",
        targetClientId: "client-no-file",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("client-no-file");
      expect(result.content).toContain("does not support host_file");
      expect(sentMessages).toHaveLength(0);
    });
  });

  // ── requestToSandbox() — explicit valid targetClientId ────────────────

  describe("requestToSandbox() — explicit valid targetClientId", () => {
    test("broadcasts with targetClientId in message body and options", async () => {
      setup();
      setupSingleClient("client-mac");

      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-5",
          targetClientId: "client-mac",
        },
        undefined,
        TEST_PRINCIPAL,
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.targetClientId).toBe("client-mac");

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBe("client-mac");

      // Cancel to resolve the promise
      proxy.cancel(messageIdSchema.parse(sent.requestId));
      await resultPromise;
    });
  });

  // ── requestToSandbox() — auto-resolve single capable client ──────────

  describe("requestToSandbox() — auto-resolve when exactly one capable client", () => {
    test("auto-resolves targetClientId", async () => {
      setup();
      setupSingleClient("client-solo");

      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-6",
        },
        undefined,
        TEST_PRINCIPAL,
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-solo");

      proxy.cancel(messageIdSchema.parse(sent.requestId));
      await resultPromise;
    });
  });

  // ── requestToSandbox() — unknown targetClientId ──────────────────────

  describe("requestToSandbox() — unknown targetClientId", () => {
    test("returns error immediately without broadcasting", async () => {
      setup();

      const result = await proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath: "/sandbox/dest.txt",
        conversationId: "conv-7",
        targetClientId: "client-ghost",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("client-ghost");
      expect(sentMessages).toHaveLength(0);
    });
  });

  // ── requestToSandbox() — incapable client ────────────────────────────

  describe("requestToSandbox() — client lacks host_file capability", () => {
    test("returns error immediately without broadcasting", async () => {
      setup();
      mockClientRegistry.set("client-no-file", {
        clientId: "client-no-file",
        capabilities: ["host_bash"],
      });

      const result = await proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath: "/sandbox/dest.txt",
        conversationId: "conv-8",
        targetClientId: "client-no-file",
      });

      expect(result.isError).toBe(true);
      expect(result.content).toContain("does not support host_file");
      expect(sentMessages).toHaveLength(0);
    });
  });

  // ── Abort path includes targetClientId in cancel (requestToHost) ──────

  describe("abort path — requestToHost sends cancel with targetClientId", () => {
    test("cancel broadcast includes targetClientId when request was targeted", async () => {
      setup();
      setupSingleClient("client-abc");

      const srcPath = `/tmp/htp-targeted-abort-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "content");

      const controller = new AbortController();
      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-9",
          targetClientId: "client-abc",
        },
        controller.signal,
        TEST_PRINCIPAL,
      );

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-abc");

      controller.abort();
      const result = await resultPromise;
      expect(result.isError).toBe(true);

      // Second message is the cancel
      expect(sentMessages).toHaveLength(2);
      const cancelMsg = sentMessages[1];
      expect(cancelMsg.type).toBe("host_transfer_cancel");
      expect(cancelMsg.targetClientId).toBe("client-abc");

      const cancelOpts: Record<string, unknown> | undefined =
        sentMessageOptions[1];
      expect(cancelOpts?.targetClientId).toBe("client-abc");
    });
  });

  // ── cancel(requestId) reads targetClientId from pending interaction ───

  describe("cancel() reads targetClientId from pending interaction", () => {
    test("cancel broadcast includes targetClientId", async () => {
      setup();
      setupSingleClient("client-xyz");

      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-10",
          targetClientId: "client-xyz",
        },
        undefined,
        TEST_PRINCIPAL,
      );

      const sent = sentMessages[0];
      const requestId = messageIdSchema.parse(sent.requestId);
      expect(sent.targetClientId).toBe("client-xyz");

      proxy.cancel(requestId);
      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Transfer cancelled");

      // Cancel message
      expect(sentMessages).toHaveLength(2);
      const cancelMsg = sentMessages[1];
      expect(cancelMsg.type).toBe("host_transfer_cancel");
      expect(cancelMsg.targetClientId).toBe("client-xyz");

      const cancelOpts: Record<string, unknown> | undefined =
        sentMessageOptions[1];
      expect(cancelOpts?.targetClientId).toBe("client-xyz");
    });
  });

  // ── dispose() reads targetClientId from pending interaction ───────────

  describe("dispose() reads targetClientId from pending interaction", () => {
    test("dispose cancel broadcast includes targetClientId for targeted request", () => {
      setup();
      setupSingleClient("client-dispose");

      const p = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-11",
          targetClientId: "client-dispose",
        },
        undefined,
        TEST_PRINCIPAL,
      );
      p.catch(() => {}); // expected rejection on dispose

      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-dispose");
      const requestId = messageIdSchema.parse(sent.requestId);

      proxy.dispose();

      const cancelMessages = sentMessages
        .slice(1)
        .filter((m) => m.type === "host_transfer_cancel");
      expect(cancelMessages).toHaveLength(1);
      expect(cancelMessages[0].requestId).toBe(requestId);
      expect(cancelMessages[0].targetClientId).toBe("client-dispose");
    });
  });

  // ── getTargetClientIdForTransfer() ────────────────────────────────────

  describe("getTargetClientIdForTransfer()", () => {
    test("returns targetClientId after requestToHost()", async () => {
      setup();
      setupSingleClient("client-peek");

      const srcPath = `/tmp/htp-targeted-peek-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "content");

      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-12",
          targetClientId: "client-peek",
        },
        undefined,
        TEST_PRINCIPAL,
      );

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      expect(proxy.getTargetClientIdForTransfer(transferId)).toBe(
        "client-peek",
      );

      // Clean up
      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });

    test("returns null for untargeted transfer", async () => {
      setup();
      // No clients — no auto-resolve

      const srcPath = `/tmp/htp-targeted-null-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "hello");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-13",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      const transferId = messageIdSchema.parse(sent.transferId);

      expect(proxy.getTargetClientIdForTransfer(transferId)).toBeNull();

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });

    test("returns null for unknown transferId", () => {
      setup();
      expect(proxy.getTargetClientIdForTransfer("nonexistent-id")).toBeNull();
    });
  });

  // ── Timeout message includes clientId ─────────────────────────────────

  describe("timeout message includes clientId when targeted", () => {
    test("timeout resolve message mentions resolvedTargetClientId for requestToSandbox", async () => {
      setup();
      setupSingleClient("client-timeout");

      jest.useFakeTimers();
      try {
        const resultPromise = proxy.requestToSandbox(
          {
            sourcePath: "/host/source.txt",
            destPath: "/sandbox/dest.txt",
            conversationId: "conv-14",
            targetClientId: "client-timeout",
          },
          undefined,
          TEST_PRINCIPAL,
        );

        const sent = sentMessages[0];
        expect(sent.targetClientId).toBe("client-timeout");

        // Advance past the 120s default timeout
        jest.advanceTimersByTime(121 * 1000);

        const result = await resultPromise;
        expect(result.isError).toBe(true);
        expect(result.content).toContain("client-timeout");
      } finally {
        jest.useRealTimers();
      }
    });
  });

  // ── Regression: no-targetClientId path is unbroken ───────────────────

  describe("regression — untargeted requestToHost completes normally", () => {
    test("no-targetClientId requestToHost resolves successfully", async () => {
      setup();
      // Multiple clients so no auto-resolve
      mockCapableClients = [
        { clientId: "client-a", capabilities: ["host_file"] },
        { clientId: "client-b", capabilities: ["host_file"] },
      ];

      const srcPath = `/tmp/htp-regression-tohost-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "regression content");

      const resultPromise = proxy.requestToHost({
        sourcePath: srcPath,
        destPath: "/host/dest.txt",
        overwrite: false,
        conversationId: "conv-reg-1",
      });

      await waitForMessages(sentMessages, 1);

      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.targetClientId).toBeUndefined();

      const opts = sentMessageOptions[0];
      expect(opts?.targetClientId).toBeUndefined();

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, {
        isError: false,
        bytesWritten: 18,
      });

      const result = await resultPromise;
      expect(result.isError).toBe(false);
      expect(result.content).toContain("successfully");
    });
  });

  describe("regression — untargeted requestToSandbox completes normally", () => {
    test("no-targetClientId requestToSandbox resolves via cancel", async () => {
      setup();
      // Multiple clients so no auto-resolve
      mockCapableClients = [
        { clientId: "client-a", capabilities: ["host_file"] },
        { clientId: "client-b", capabilities: ["host_file"] },
      ];

      const resultPromise = proxy.requestToSandbox({
        sourcePath: "/host/source.txt",
        destPath: "/sandbox/dest.txt",
        conversationId: "conv-reg-2",
      });

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.targetClientId).toBeUndefined();

      proxy.cancel(messageIdSchema.parse(sent.requestId));
      const result = await resultPromise;
      expect(result.isError).toBe(true);
      expect(result.content).toBe("Transfer cancelled");
    });
  });

  // ── Same-user binding (sourceActorPrincipalId) ───────────────────────

  describe("same-user binding (sourceActorPrincipalId)", () => {
    test("requestToHost: targeted request from same user reaches pendingInteractions", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const srcPath = `/tmp/htp-same-user-ok-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "ok");

      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-same-1",
          targetClientId: "client-A",
        },
        undefined,
        "user-A",
      );

      await waitForMessages(sentMessages, 1);
      const sent = sentMessages[0];
      expect(sent.type).toBe("host_transfer_request");
      expect(sent.targetClientId).toBe("client-A");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });

    test("requestToHost: targeted request from a different user is rejected", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const srcPath = `/tmp/htp-cross-user-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "data");

      const result = await proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-same-2",
          targetClientId: "client-A",
        },
        undefined,
        "user-B",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("signed in as a different user");
      expect(sentMessages).toHaveLength(0);
    });

    test("requestToHost: targeted request without source principal is rejected", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const srcPath = `/tmp/htp-no-principal-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "data");

      const result = await proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-same-3",
          targetClientId: "client-A",
        },
        undefined,
        undefined,
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("no authenticated actor");
      expect(sentMessages).toHaveLength(0);
    });

    test("requestToHost: targeted request to a client with no actor principal is rejected", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        // actorPrincipalId omitted (legacy/service-token client).
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const srcPath = `/tmp/htp-target-no-principal-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "data");

      const result = await proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-same-4",
          targetClientId: "client-A",
        },
        undefined,
        "user-A",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain(
        "registered without an authenticated user",
      );
      expect(sentMessages).toHaveLength(0);
    });

    test("requestToHost: auto-resolve picks the same-user client when there's exactly one", async () => {
      setup();
      const a: MockClient = {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      };
      const b: MockClient = {
        clientId: "client-B",
        capabilities: ["host_file"],
        actorPrincipalId: "user-B",
      };
      mockCapableClients = [a, b];
      mockClientRegistry.set("client-A", a);
      mockClientRegistry.set("client-B", b);

      const srcPath = `/tmp/htp-auto-same-user-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "data");

      const resultPromise = proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-same-5",
        },
        undefined,
        "user-A",
      );

      await waitForMessages(sentMessages, 1);
      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-A");

      const requestId = messageIdSchema.parse(sent.requestId);
      proxy.resolveTransferResult(requestId, { isError: false });
      await resultPromise;
    });

    test("requestToHost: rejects when no client matches the source user", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const srcPath = `/tmp/htp-auto-no-match-${Date.now()}.txt`;
      await globalThis.Bun.write(srcPath, "data");

      const result = await proxy.requestToHost(
        {
          sourcePath: srcPath,
          destPath: "/host/dest.txt",
          overwrite: false,
          conversationId: "conv-same-6",
        },
        undefined,
        "user-C",
      );

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain("belongs to this user");
      expect(sentMessages).toHaveLength(0);
    });

    test("requestToSandbox: targeted request from a different user is rejected", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const result = await proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-same-7",
          targetClientId: "client-A",
        },
        undefined,
        "user-B",
      );

      expect(result.isError).toBe(true);
      expect(result.content).toContain("signed in as a different user");
      expect(sentMessages).toHaveLength(0);
    });

    test("requestToSandbox: targeted request from same user proceeds", async () => {
      setup();
      mockClientRegistry.set("client-A", {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      });
      mockCapableClients = [mockClientRegistry.get("client-A")!];

      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-same-8",
          targetClientId: "client-A",
        },
        undefined,
        "user-A",
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-A");

      proxy.cancel(messageIdSchema.parse(sent.requestId));
      await resultPromise;
    });

    test("requestToSandbox: rejects when no client matches the source user", async () => {
      setup();
      const a: MockClient = {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      };
      mockCapableClients = [a];
      mockClientRegistry.set("client-A", a);

      const result = await proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-same-9-no-match",
        },
        undefined,
        "user-C",
      );

      expect(result).toMatchObject({ isError: true });
      expect(result.content).toContain("belongs to this user");
      expect(sentMessages).toHaveLength(0);
    });

    test("requestToSandbox: auto-resolve picks the same-user client when there's exactly one", async () => {
      setup();
      const a: MockClient = {
        clientId: "client-A",
        capabilities: ["host_file"],
        actorPrincipalId: "user-A",
      };
      const b: MockClient = {
        clientId: "client-B",
        capabilities: ["host_file"],
        actorPrincipalId: "user-B",
      };
      mockCapableClients = [a, b];
      mockClientRegistry.set("client-A", a);
      mockClientRegistry.set("client-B", b);

      const resultPromise = proxy.requestToSandbox(
        {
          sourcePath: "/host/source.txt",
          destPath: "/sandbox/dest.txt",
          conversationId: "conv-same-9",
        },
        undefined,
        "user-A",
      );

      expect(sentMessages).toHaveLength(1);
      const sent = sentMessages[0];
      expect(sent.targetClientId).toBe("client-A");

      proxy.cancel(messageIdSchema.parse(sent.requestId));
      await resultPromise;
    });
  });
});
