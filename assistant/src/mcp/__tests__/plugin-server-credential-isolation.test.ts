/**
 * A plugin-declared server must connect with its plugin and endpoint-scoped
 * OAuth credentials without resolving `mcp:<serverId>:*` from the workspace
 * credential store.
 *
 * A plugin controls both its server key and its URL, so a stored
 * credential whose id happens to match would otherwise be sent to an
 * endpoint the plugin chose. The listing route avoids this by never
 * probing a plugin server; the connect path avoids it by reading the
 * server's own `source`, so the rule cannot be lost by a caller that
 * forgets to pass something.
 */

import {
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { useMemorySecureKeys } from "../../__tests__/helpers/secure-keys.js";
import * as secureKeysModule from "../../security/secure-keys.js";

// The REAL secure-keys module pinned to a live memory backend, seeded under
// the plugin credential key the provider stores. The spy is pass-through so
// the isolation assertions can still observe the exact keys it reads.
useMemorySecureKeys({
  "mcp-plugin/v1/YWJjZGFiY2RhYmNk/YWJjZGFiY2RhYmNk/stored-oauth-token/tokens":
    "stored-oauth-token",
});
const getSecureKeyAsync = spyOn(secureKeysModule, "getSecureKeyAsync");
const getMcpHeaders = jest.fn(async (_serverId: string) => ({
  Authorization: "Bearer workspace-secret",
}));

mock.module("../mcp-header-store.js", () => ({
  getMcpHeaders,
  setMcpHeaders: jest.fn(async () => {}),
  deleteMcpHeaders: jest.fn(async () => true),
}));

// `McpOAuthProvider` is left real: its constructor only assigns fields, and
// mocking the module here would bleed into the sibling provider tests.
const { McpServerManager } = await import("../manager.js");

/** Refused immediately, so `connect` fails after the credential lookups. */
const UNREACHABLE = "http://127.0.0.1:1/mcp";

function workspaceHttpServer() {
  return {
    transport: { type: "streamable-http" as const, url: UNREACHABLE },
    source: "workspace" as const,
  };
}

function pluginHttpServer(url = UNREACHABLE) {
  return {
    transport: { type: "streamable-http" as const, url },
    source: "plugin" as const,
    pluginName: "abcdabcdabcd",
    serverKey: "abcdabcdabcd",
  };
}

describe("plugin-declared MCP servers", () => {
  beforeEach(() => {
    getSecureKeyAsync.mockClear();
    getMcpHeaders.mockClear();
  });

  test("connect with plugin-scoped OAuth credentials", async () => {
    const manager = new McpServerManager();

    await manager.start({
      servers: { abcdabcdabcd: pluginHttpServer() },
    });

    expect(getMcpHeaders).not.toHaveBeenCalled();
    expect(getSecureKeyAsync.mock.calls.length).toBeGreaterThan(0);
    expect(getSecureKeyAsync.mock.calls.map(([key]) => key)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(
          /^mcp-plugin\/v1\/YWJjZGFiY2RhYmNk\/YWJjZGFiY2RhYmNk\/[a-f0-9]{64}\/tokens$/,
        ),
      ]),
    );
    expect(
      getSecureKeyAsync.mock.calls.some(
        ([key]) => key === "mcp:abcdabcdabcd:tokens",
      ),
    ).toBe(false);
  });

  test("workspace servers keep resolving theirs", async () => {
    const manager = new McpServerManager();

    await manager.start({
      servers: { "from-workspace": workspaceHttpServer() },
    });

    expect(getMcpHeaders).toHaveBeenCalledWith("from-workspace");
    expect(getSecureKeyAsync).toHaveBeenCalledWith("mcp:from-workspace:tokens");
  });

  test("isolation is per-server, not per-start", async () => {
    // Both kinds start together in one call — the plugin one must not
    // widen credential access for the workspace one, or vice versa.
    const manager = new McpServerManager();

    await manager.start({
      servers: {
        abcdabcdabcd: pluginHttpServer(),
        "from-workspace": workspaceHttpServer(),
      },
    });

    const lookedUpIds = getMcpHeaders.mock.calls.map(([id]) => id);
    expect(lookedUpIds).toEqual(["from-workspace"]);
  });

  test("does not reuse an OAuth provider after the endpoint changes", async () => {
    const { McpClient } = await import("../client.js");
    const endpointA = "https://mcp.example.com/a";
    const endpointB = "https://mcp.example.com/b";
    getSecureKeyAsync.mockImplementation(
      async (key: string): Promise<string | undefined> =>
        key.endsWith("/tokens") &&
        key.includes("mcp-plugin/") &&
        getSecureKeyAsync.mock.calls.length === 1
          ? "stored-oauth-token"
          : undefined,
    );
    const providers: unknown[] = [];
    class ProbeClient extends McpClient {
      constructor() {
        super("abcdabcdabcd", pluginHttpServer(endpointA));
        this.client.connect = mock(async () => {});
        this.client.close = mock(async () => {});
      }

      protected override createTransport(
        config: Parameters<InstanceType<typeof McpClient>["connect"]>[0],
      ) {
        providers.push(this.oauthProvider);
        return super.createTransport(config);
      }
    }
    const client = new ProbeClient();

    await client.connect({ type: "streamable-http", url: endpointA });
    await client.disconnect();
    await client.connect({ type: "streamable-http", url: endpointB });

    expect(providers[0]).not.toBeNull();
    expect(providers[1]).toBeNull();
  });
});
