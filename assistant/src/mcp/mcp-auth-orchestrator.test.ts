import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";

import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { useTestEnv } from "../__tests__/helpers/test-env.js";

// ── Module mocks (must precede imports) ───────────────────────────────────────

// Track captured callbacks and deferred code promises for each McpOAuthProvider
// instance so tests can drive the flow.
let capturedOnAuthorizationUrl: ((url: string) => void) | undefined;
let deferredCodeResolve: ((code: string) => void) | undefined;
let deferredCodeReject: ((err: Error) => void) | undefined;

const mockInvalidateCredentials = mock(async () => {});
const mockStartCallbackServer = mock(async () => {
  const codePromise = new Promise<string>((resolve, reject) => {
    deferredCodeResolve = resolve;
    deferredCodeReject = reject;
  });
  return { codePromise };
});
const mockStopCallbackServer = mock(() => {});

mock.module("./mcp-oauth-provider.js", () => ({
  McpOAuthProvider: class {
    constructor(
      _serverId: string,
      _serverUrl: string,
      _interactive: boolean,
      options: { onAuthorizationUrl?: (url: string) => void } = {},
    ) {
      capturedOnAuthorizationUrl = options.onAuthorizationUrl;
    }
    invalidateCredentials = mockInvalidateCredentials;
    startCallbackServer = mockStartCallbackServer;
    stopCallbackServer = mockStopCallbackServer;
  },
}));

import { getMcpAuthState, setMcpAuthPending } from "./mcp-auth-state.js";
const mockReloadMcpServers = mock(async () => ({
  ok: true,
  reloaded: 0,
  servers: [],
}));

mock.module("../daemon/mcp-reload-service.js", () => ({
  reloadMcpServers: mockReloadMcpServers,
}));

const mockFinishAuth = mock(async (_code: string) => {});
let mockConnectCallCount = 0;

mock.module("@modelcontextprotocol/sdk/client/index.js", () => ({
  Client: class {
    async connect() {
      mockConnectCallCount++;
      // Every connect fires onAuthorizationUrl and throws UnauthorizedError —
      // the orchestrator never calls connect() a second time after finishAuth.
      if (capturedOnAuthorizationUrl) {
        capturedOnAuthorizationUrl("https://auth.example.com/oauth");
      }
      throw new UnauthorizedError("unauthorized");
    }
    async close() {}
  },
}));

mock.module("@modelcontextprotocol/sdk/client/sse.js", () => ({
  SSEClientTransport: class {
    constructor(_url: URL, _opts: unknown) {}
    finishAuth = mockFinishAuth;
  },
}));

// ── Import SUT after mocks ─────────────────────────────────────────────────────

const { orchestrateMcpOAuthConnect } =
  await import("./mcp-auth-orchestrator.js");

// ── Helpers ────────────────────────────────────────────────────────────────────

function resetMocks() {
  capturedOnAuthorizationUrl = undefined;
  deferredCodeResolve = undefined;
  deferredCodeReject = undefined;
  mockInvalidateCredentials.mockClear();
  mockStartCallbackServer.mockClear();
  mockStopCallbackServer.mockClear();
  mockReloadMcpServers.mockClear();
  mockFinishAuth.mockClear();
}

// ── Tests ──────────────────────────────────────────────────────────────────────

useTestEnv("IS_CONTAINERIZED");
// No stored MCP headers. Keep the real credential lookup local.
useMemorySecureKeys();

describe("orchestrateMcpOAuthConnect", () => {
  beforeEach(() => {
    resetMocks();
    mockConnectCallCount = 0;
  });

  afterEach(() => {
    resetMocks();
    mockConnectCallCount = 0;
  });

  test("happy path — returns auth_url and sets state to pending", async () => {
    const result = await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    expect(result.auth_url).toBe("https://auth.example.com/oauth");
    expect(getMcpAuthState("test-server")).toMatchObject({
      status: "pending",
      authUrl: result.auth_url,
      targetKey: "mcp:test-server:tokens",
      attemptId: expect.stringMatching(/^[a-f0-9-]{36}$/),
    });
  });

  test("tail completion — codePromise resolves → state goes to complete", async () => {
    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    // Resolve the code to trigger the background tail
    deferredCodeResolve!("auth-code-123");

    // Wait for fire-and-forget tail to settle
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(mockFinishAuth).toHaveBeenCalledWith("auth-code-123");
    // The orchestrator calls connect() exactly once (the initial attempt that triggers
    // UnauthorizedError). It does NOT reconnect after finishAuth to avoid the
    // "already started" error thrown by SSE/StreamableHTTP transports.
    expect(mockConnectCallCount).toBe(1);
    expect(getMcpAuthState("test-server")?.status).toBe("complete");
    // Daemon-side reload should be triggered after a successful completion.
    expect(mockReloadMcpServers).toHaveBeenCalled();
  });

  test("transport.finishAuth rejects → state goes to error", async () => {
    mockFinishAuth.mockImplementationOnce(async () => {
      throw new Error("exchange failed");
    });

    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    deferredCodeResolve!("auth-code-456");

    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(getMcpAuthState("test-server")).toMatchObject({
      status: "error",
      error: "exchange failed",
    });
  });

  test("codePromise rejects (timeout/user deny) → state goes to error", async () => {
    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    deferredCodeReject!(new Error("MCP OAuth callback timed out"));

    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    expect(getMcpAuthState("test-server")).toMatchObject({
      status: "error",
      error: "MCP OAuth callback timed out",
    });
  });

  test("re-start for same serverId while previous is pending → new state overwrites with a fresh attemptId", async () => {
    await orchestrateMcpOAuthConnect({
      serverId: "srv",
      transport: { url: "https://example.com", type: "sse" },
    });

    const firstAttemptId = getMcpAuthState("srv")?.attemptId;
    expect(firstAttemptId).toBeDefined();
    await orchestrateMcpOAuthConnect({
      serverId: "srv",
      transport: { url: "https://example.com", type: "sse" },
    });

    const secondAttemptId = getMcpAuthState("srv")?.attemptId;
    expect(secondAttemptId).toBeDefined();
    expect(firstAttemptId).not.toBe(secondAttemptId);
  });

  test("supersede — when setMcpAuthComplete returns false, daemon-side reload is NOT triggered", async () => {
    // Simulate a newer attempt having taken the slot: completion writes
    // for the older attempt should be skipped, and reload should not fire.

    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    setMcpAuthPending(
      "test-server",
      "https://auth.example.com",
      "newer",
      "mcp:test-server:tokens",
    );
    deferredCodeResolve!("auth-code-superseded");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    // The set was attempted but returned false, so no reload should happen
    expect(getMcpAuthState("test-server")?.attemptId).toBe("newer");
    expect(mockReloadMcpServers).not.toHaveBeenCalled();
  });

  test("reload failure after completion is logged but does not corrupt success state", async () => {
    mockReloadMcpServers.mockImplementation(async () => {
      throw new Error("reload boom");
    });

    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    deferredCodeResolve!("auth-code-789");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));

    // Completion was applied even though reload threw — the polling CLI
    // still observes status=complete.
    expect(getMcpAuthState("test-server")?.status).toBe("complete");
    expect(mockReloadMcpServers).toHaveBeenCalled();
  });
});
