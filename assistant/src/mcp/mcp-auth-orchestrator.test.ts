import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { serveMcpOAuth } from "../__tests__/helpers/mcp-oauth.js";
import { useMcpReloadSignal } from "../__tests__/helpers/mcp-reload.js";
import { useMemorySecureKeys } from "../__tests__/helpers/secure-keys.js";
import { waitFor } from "../__tests__/helpers/wait-for.js";
import { mockHttp } from "../__tests__/requests-mock.js";
import {
  clearAllCallbacks,
  consumeCallback,
  consumeCallbackError,
} from "../security/oauth-callback-registry.js";
import { orchestrateMcpOAuthConnect } from "./mcp-auth-orchestrator.js";
import { getMcpAuthState, setMcpAuthPending } from "./mcp-auth-state.js";
const reloaded = useMcpReloadSignal();

const server = "https://example.com";
const keys = useMemorySecureKeys();
let requests: ReturnType<typeof serveMcpOAuth>;
function state() {
  const pending = getMcpAuthState("test-server");
  if (pending?.status !== "pending") {
    throw new Error("Expected pending authorization");
  }
  return new URL(pending.authUrl).searchParams.get("state")!;
}
beforeEach(() => {
  for (const key of Object.keys(keys)) {
    delete keys[key];
  }
  requests = serveMcpOAuth(server);
});
afterEach(clearAllCallbacks);
describe("orchestrateMcpOAuthConnect", () => {
  test("happy path — returns auth_url and sets state to pending", async () => {
    const result = await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "sse" },
    });

    expect(result.auth_url).toStartWith(server + "/authorize?");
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
      transport: { url: "https://example.com", type: "streamable-http" },
    });

    // Resolve the code to trigger the background tail
    consumeCallback(state(), "auth-code-123");

    // Wait for fire-and-forget tail to settle
    await waitFor(
      () => getMcpAuthState("test-server")?.status === "complete" && reloaded(),
    );

    expect(String(requests.exchange())).toContain("auth-code-123");
    // The orchestrator calls connect() exactly once (the initial attempt that triggers
    // UnauthorizedError). It does NOT reconnect after finishAuth to avoid the
    // "already started" error thrown by SSE/StreamableHTTP transports.
    expect(requests.connects()).toBe(1);
    expect(getMcpAuthState("test-server")?.status).toBe("complete");
    // Daemon-side reload should be triggered after a successful completion.
    expect(reloaded()).toBe(true);
  });

  test("transport.finishAuth rejects → state goes to error", async () => {
    mockHttp().on("example.com/token", () =>
      Response.json(
        { error: "invalid_grant", error_description: "exchange failed" },
        { status: 400 },
      ),
    );

    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "streamable-http" },
    });

    consumeCallback(state(), "auth-code-456");

    await waitFor(() => getMcpAuthState("test-server")?.status === "error");

    expect(getMcpAuthState("test-server")).toMatchObject({
      status: "error",
      error: "exchange failed",
    });
  });

  test("codePromise rejects (timeout/user deny) → state goes to error", async () => {
    await orchestrateMcpOAuthConnect({
      serverId: "test-server",
      transport: { url: "https://example.com", type: "streamable-http" },
    });

    consumeCallbackError(state(), "MCP OAuth callback timed out");

    await waitFor(() => getMcpAuthState("test-server")?.status === "error");

    expect(getMcpAuthState("test-server")).toMatchObject({
      status: "error",
      error: "MCP OAuth callback timed out",
    });
  });

  test("re-start for same serverId while previous is pending → new state overwrites with a fresh attemptId", async () => {
    await orchestrateMcpOAuthConnect({
      serverId: "srv",
      transport: { url: "https://example.com", type: "streamable-http" },
    });

    const firstAttemptId = getMcpAuthState("srv")?.attemptId;
    expect(firstAttemptId).toBeDefined();
    await orchestrateMcpOAuthConnect({
      serverId: "srv",
      transport: { url: "https://example.com", type: "streamable-http" },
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
      transport: { url: "https://example.com", type: "streamable-http" },
    });

    const previous = state();
    setMcpAuthPending(
      "test-server",
      "https://auth.example.com",
      "newer",
      "mcp:test-server:tokens",
    );
    consumeCallback(previous, "auth-code-superseded");
    await waitFor(() => requests.exchange() !== undefined);

    // The set was attempted but returned false, so no reload should happen
    expect(getMcpAuthState("test-server")?.attemptId).toBe("newer");
    expect(reloaded()).toBe(false);
  });
});
