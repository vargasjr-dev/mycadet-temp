import { describe, expect, test } from "bun:test";
import type { CesRpcClient, CesTransport } from "./rpc-client.js";
import { createCesRpcClient } from "./rpc-client.js";
import {
  CES_PROTOCOL_VERSION,
  CesRpcMethod,
  CesRpcSchemas,
  HandshakeRequestSchema,
} from "@mycadet/service-contracts/credential-rpc";

// Simulate a late API key arriving after a managed CES handshake.
function createMockTransport(): CesTransport & {
  sentMessages: string[];
  messageHandler: ((message: string) => void) | null;
  simulateMessage(raw: string): void;
  alive: boolean;
} {
  const sentMessages: string[] = [];
  let messageHandler: ((message: string) => void) | null = null;
  const mock = {
    sentMessages,
    get messageHandler() {
      return messageHandler;
    },
    alive: true,

    write(line: string): void {
      mock.sentMessages.push(line);
    },

    onMessage(handler: (message: string) => void): void {
      messageHandler = handler;
    },

    isAlive(): boolean {
      return mock.alive;
    },

    close(): void {
      mock.alive = false;
    },

    simulateMessage(raw: string): void {
      if (mock.messageHandler) {
        mock.messageHandler(raw);
      }
    },
  };

  return mock;
}

async function completeHandshake(
  transport: ReturnType<typeof createMockTransport>,
  client: CesRpcClient,
): Promise<void> {
  const handshakePromise = client.handshake();
  const sent = JSON.parse(transport.sentMessages[0]);
  transport.simulateMessage(
    JSON.stringify({
      type: "handshake_ack",
      protocolVersion: CES_PROTOCOL_VERSION,
      sessionId: sent.sessionId,
      accepted: true,
    }),
  );
  await handshakePromise;
}

// ---------------------------------------------------------------------------
// Handshake schema contract -- assistantApiKey field
// ---------------------------------------------------------------------------

describe("handshake schema includes assistantApiKey", () => {
  test("HandshakeRequestSchema has an optional assistantApiKey field", () => {
    // The assistantApiKey field in the handshake request is what carries
    // the API key from the assistant to CES during bootstrap.
    const shape = HandshakeRequestSchema.shape;
    expect(shape.assistantApiKey).toBeDefined();
  });

  test("handshake request validates with assistantApiKey present", () => {
    const result = HandshakeRequestSchema.safeParse({
      type: "handshake_request",
      protocolVersion: "0.1.0",
      sessionId: "test-session",
      assistantApiKey: "vak_test_key_12345",
    });
    expect(result.success).toBe(true);
  });

  test("handshake request validates without assistantApiKey (optional)", () => {
    const result = HandshakeRequestSchema.safeParse({
      type: "handshake_request",
      protocolVersion: "0.1.0",
      sessionId: "test-session",
    });
    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// update_managed_credential RPC contract
// ---------------------------------------------------------------------------

describe("update_managed_credential RPC contract", () => {
  test("RPC method constant exists", () => {
    expect(CesRpcMethod.UpdateCloudCredential).toBe(
      "update_managed_credential",
    );
  });

  test("request schema validates correct payload", () => {
    const schema = CesRpcSchemas[CesRpcMethod.UpdateCloudCredential].request;
    const result = schema.safeParse({ assistantApiKey: "test-key-123" });
    expect(result.success).toBe(true);
  });

  test("request schema rejects missing assistantApiKey", () => {
    const schema = CesRpcSchemas[CesRpcMethod.UpdateCloudCredential].request;
    const result = schema.safeParse({});
    expect(result.success).toBe(false);
  });

  test("response schema validates correct payload", () => {
    const schema = CesRpcSchemas[CesRpcMethod.UpdateCloudCredential].response;
    const result = schema.safeParse({ updated: true });
    expect(result.success).toBe(true);
  });

  test("response schema rejects missing updated field", () => {
    const schema = CesRpcSchemas[CesRpcMethod.UpdateCloudCredential].response;
    const result = schema.safeParse({});
    expect(result.success).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Client convenience method tests
// ---------------------------------------------------------------------------

describe("CesClient.updateAssistantApiKey()", () => {
  test("sends update_managed_credential RPC with the correct payload", async () => {
    const transport = createMockTransport();
    const client = createCesRpcClient(transport, {
      handshakeTimeoutMs: 1_000,
      requestTimeoutMs: 1_000,
    });

    await completeHandshake(transport, client);

    // Start the update call
    const updatePromise = client.updateAssistantApiKey("my-new-api-key");

    // Find the RPC message (second message after handshake)
    expect(transport.sentMessages.length).toBe(2);
    const rpcMsg = JSON.parse(transport.sentMessages[1]);
    expect(rpcMsg.type).toBe("rpc");
    expect(rpcMsg.method).toBe("update_managed_credential");
    expect(rpcMsg.kind).toBe("request");
    expect(rpcMsg.payload).toEqual({ assistantApiKey: "my-new-api-key" });

    // Simulate successful response
    transport.simulateMessage(
      JSON.stringify({
        type: "rpc",
        id: rpcMsg.id,
        kind: "response",
        method: "update_managed_credential",
        payload: { updated: true },
        timestamp: new Date().toISOString(),
      }),
    );

    const result = await updatePromise;
    expect(result.updated).toBe(true);

    client.close();
  });

  test("propagation flow: handshake without key then update", async () => {
    const transport = createMockTransport();
    const client = createCesRpcClient(transport, {
      handshakeTimeoutMs: 1_000,
      requestTimeoutMs: 1_000,
    });

    // Step 1: Handshake without API key (simulates pre-hatch state)
    const handshakePromise = client.handshake();
    const hsSent = JSON.parse(transport.sentMessages[0]);
    expect(hsSent.assistantApiKey).toBeUndefined();

    transport.simulateMessage(
      JSON.stringify({
        type: "handshake_ack",
        protocolVersion: CES_PROTOCOL_VERSION,
        sessionId: hsSent.sessionId,
        accepted: true,
      }),
    );
    await handshakePromise;
    expect(client.isReady()).toBe(true);

    // Step 2: Push the API key (simulates post-hatch provisioning)
    const updatePromise = client.updateAssistantApiKey("provisioned-key");
    const rpcMsg = JSON.parse(transport.sentMessages[1]);

    transport.simulateMessage(
      JSON.stringify({
        type: "rpc",
        id: rpcMsg.id,
        kind: "response",
        method: "update_managed_credential",
        payload: { updated: true },
        timestamp: new Date().toISOString(),
      }),
    );

    const result = await updatePromise;
    expect(result.updated).toBe(true);

    client.close();
  });

  test("throws if called before handshake", async () => {
    const transport = createMockTransport();
    const client = createCesRpcClient(transport);

    try {
      await client.updateAssistantApiKey("key");
      expect(true).toBe(false); // Should not reach here
    } catch (err) {
      expect(err).toMatchObject({
        message: expect.stringContaining("handshake"),
      });
    }

    client.close();
  });
});
