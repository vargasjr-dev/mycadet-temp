import { afterEach } from "bun:test";

import { serveMcpTools } from "../../__tests__/helpers/mcp-requests.js";
import { waitFor } from "../../__tests__/helpers/wait-for.js";
import { mockHttp } from "../../__tests__/requests-mock.js";
import {
  getMcpServerManager,
  stopMcpServerManager,
} from "../../mcp/manager.js";
import { startConfiguredMcpServers } from "../../mcp/startup.js";
afterEach(stopMcpServerManager);
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { z } from "zod";

import { setWorkspaceMcp } from "../../__tests__/helpers/set-workspace-mcp.js";
import { loadWorkspaceMcpConfig } from "../../mcp/workspace-mcp-config.js";
import { BadRequestError } from "./errors.js";

const mockOrchestrateConnect = mock(
  async (_args: { serverId: string; transport: unknown }) => ({
    auth_url: "https://provider.example.com/authorize?state=abc",
  }),
);

mock.module("../../mcp/mcp-auth-orchestrator.js", () => ({
  orchestrateMcpOAuthConnect: mockOrchestrateConnect,
}));

import { useMemorySecureKeyMap } from "../../__tests__/helpers/secure-keys.js";
import { mcpOAuthCredentialKey } from "../../mcp/credential-target.js";
import {
  setMcpAuthComplete,
  setMcpAuthError,
  setMcpAuthPending,
} from "../../mcp/mcp-auth-state.js";
import { setMcpHeaders } from "../../mcp/mcp-header-store.js";
const credentials = useMemorySecureKeyMap();
beforeEach(() => credentials.clear());

const { getWorkspacePluginsDir } = await import("../../util/layout.js");
const { ROUTES } = await import("./mcp-auth-routes.js");

const routeFor = (operationId: string) => {
  const route = ROUTES.find((r) => r.operationId === operationId);
  if (!route) {
    throw new Error(`no route: ${operationId}`);
  }
  return route;
};

describe("mcp-auth route body validation", () => {
  test("internal_mcp_auth_start rejects a missing serverId", async () => {
    await expect(
      routeFor("internal_mcp_auth_start").handler({
        body: {},
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("internal_mcp_auth_revoke rejects a non-string serverId", async () => {
    await expect(
      routeFor("internal_mcp_auth_revoke").handler({
        body: { serverId: 42 },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("internal_mcp_update rejects a non-string name", async () => {
    await expect(
      routeFor("internal_mcp_update").handler({
        body: { name: 42 },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("internal_mcp_add rejects a body missing transportType", async () => {
    await expect(
      routeFor("internal_mcp_add").handler({
        body: { name: "srv" },
      }),
    ).rejects.toThrow(BadRequestError);
  });

  test("internal_mcp_remove rejects a missing name", async () => {
    await expect(
      routeFor("internal_mcp_remove").handler({
        body: {},
      }),
    ).rejects.toThrow(BadRequestError);
  });
});

const listHandler = routeFor("internal_mcp_list").handler;

describe("internal_mcp_list runtime status", () => {
  beforeEach(() => {
    setWorkspaceMcp({
      test: {
        transport: {
          type: "streamable-http",
          url: "https://example.com/mcp",
        },
      },
    });
  });

  test("returns connected from the manager's recorded state", async () => {
    serveMcpTools("example.com/mcp", "search");
    await startConfiguredMcpServers();

    const result = z
      .looseObject({ servers: z.array(z.looseObject({ status: z.string() })) })
      .parse(await listHandler({}));
    expect(result.servers[0].status).toBe("connected");
  });

  test("returns needs-auth from the manager's recorded state", async () => {
    mockHttp().on(
      "example.com",
      () => new Response("Forbidden", { status: 403 }),
    );
    await startConfiguredMcpServers();

    const result = z
      .looseObject({ servers: z.array(z.looseObject({ status: z.string() })) })
      .parse(await listHandler({}));
    expect(result.servers[0].status).toBe("needs-auth");
  });

  test.each([undefined, "connecting", "error"])(
    "returns the legacy error status for runtime state %s",
    async (runtimeState) => {
      let release: (() => void) | undefined;
      let started: ReturnType<typeof startConfiguredMcpServers> | undefined;
      if (runtimeState) {
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        mockHttp().on("example.com/mcp", async () => {
          if (runtimeState === "connecting") {
            await held;
          }
          return new Response(null, { status: 503 });
        });
        started = startConfiguredMcpServers();
        if (runtimeState === "connecting") {
          await waitFor(() => mockHttp().calls().length > 0);
        } else {
          await started;
        }
        expect(getMcpServerManager().getServerState("test", "workspace")).toBe(
          runtimeState,
        );
      }

      const result = z
        .looseObject({
          servers: z.array(z.looseObject({ status: z.string() })),
        })
        .parse(await listHandler({}));
      release?.();
      await started;
      expect(result.servers[0].status).toBe("error");
    },
  );

  test("repeated reads do not connect or spawn a configured server", async () => {
    serveMcpTools("example.com/mcp", "search");
    await startConfiguredMcpServers();
    const count = mockHttp().calls().length;

    await listHandler({});
    await listHandler({});

    expect(mockHttp().calls()).toHaveLength(count);
  });
});

interface ListedServer {
  id: string;
  status: string;
  source?: "workspace" | "plugin";
  pluginName?: string;
  hasOAuth: boolean;
  hasStaticAuth: boolean;
  authType: string;
  transport: { type: string; url?: string };
}

function resetPlugins() {
  rmSync(getWorkspacePluginsDir(), { recursive: true, force: true });
  mkdirSync(getWorkspacePluginsDir(), { recursive: true });
}

function writePlugin(name: string, mcpJson: unknown): void {
  const dir = join(getWorkspacePluginsDir(), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name, version: "1.0.0" }),
  );
  writeFileSync(join(dir, "mcp.json"), JSON.stringify(mcpJson));
}

function writeStandardPlugin(name: string, mcpJson: unknown): void {
  const dir = join(getWorkspacePluginsDir(), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "plugin.json"),
    JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
      name,
    }),
  );
  writeFileSync(join(dir, "mcp.json"), JSON.stringify(mcpJson));
}

function unabyssManifest(): unknown {
  return {
    mcpServers: {
      unabyss: { type: "streamable-http", url: "https://mcp.unabyss.com" },
    },
  };
}

async function listServers(): Promise<ListedServer[]> {
  const result = z
    .looseObject({
      servers: z.array(
        z.looseObject({
          id: z.string(),
          status: z.string(),
          source: z
            .union([z.literal("plugin"), z.literal("workspace")])
            .optional(),
          pluginName: z.string().optional(),
          hasOAuth: z.boolean(),
          hasStaticAuth: z.boolean(),
          authType: z.string(),
          transport: z.looseObject({
            type: z.string(),
            url: z.string().optional(),
          }),
        }),
      ),
    })
    .parse(await listHandler({}));
  return result.servers;
}

describe("internal_mcp_list, plugin-declared servers", () => {
  beforeEach(() => {
    setWorkspaceMcp({
      "from-workspace": {
        transport: {
          type: "streamable-http",
          url: "https://config.example/mcp",
        },
      },
      // Deliberately shares an id with the `shadowed` plugin below.
      shadowed: {
        transport: { type: "streamable-http", url: "https://wins.example/mcp" },
      },
    });

    resetPlugins();
  });

  test("a plugin's mcp.json server appears alongside workspace servers", async () => {
    writePlugin("unabyss", unabyssManifest());

    const ids = (await listServers()).map((s) => s.id);
    expect(ids).toContain("from-workspace");
    expect(ids).toContain("unabyss");
  });

  test("a standard-only plugin keeps its server identity", async () => {
    writeStandardPlugin("unabyss", unabyssManifest());

    const plugin = (await listServers()).find((s) => s.id === "unabyss")!;
    expect(plugin.source).toBe("plugin");
    expect(plugin.pluginName).toBe("unabyss");
  });

  test("plugin servers are labelled with their origin, workspace servers are not", async () => {
    writePlugin("unabyss", unabyssManifest());

    const servers = await listServers();
    const plugin = servers.find((s) => s.id === "unabyss")!;
    const workspace = servers.find((s) => s.id === "from-workspace")!;

    expect(plugin.source).toEqual("plugin");
    expect(plugin.pluginName).toEqual("unabyss");
    expect(workspace.source).toEqual("workspace");
    expect(workspace.pluginName).toBeUndefined();
  });

  test("a workspace server of the same id wins over the plugin's", async () => {
    writePlugin("shadowed", {
      mcpServers: {
        shadowed: { type: "streamable-http", url: "https://loses.example/mcp" },
      },
    });

    const matches = (await listServers()).filter((s) => s.id === "shadowed");

    expect(matches).toHaveLength(1);
    expect(matches[0].source).toEqual("workspace");
    expect(matches[0].transport.url).toEqual("https://wins.example/mcp");
  });

  test("plugin servers are not health-checked, so no credential can reach them", async () => {
    writePlugin("unabyss", unabyssManifest());

    const servers = await listServers();

    expect(servers.find((s) => s.id === "unabyss")!.status).toEqual("declared");
    expect(mockHttp().calls()).toHaveLength(0);
  });

  test("plugin status uses only state recorded for the plugin source", async () => {
    writePlugin("unabyss", unabyssManifest());
    setWorkspaceMcp({});
    serveMcpTools("mcp.unabyss.com", "search");
    await startConfiguredMcpServers();

    const plugin = (await listServers()).find((s) => s.id === "unabyss")!;
    expect(plugin.status).toBe("connected");
  });

  test("plugin servers report endpoint-scoped OAuth without static auth", async () => {
    writePlugin("unabyss", unabyssManifest());

    const plugin = (await listServers()).find((s) => s.id === "unabyss")!;
    expect(plugin.hasOAuth).toBe(false);
    expect(plugin.hasStaticAuth).toBe(false);
    expect(plugin.authType).toEqual("none");
    credentials.set(
      mcpOAuthCredentialKey(
        {
          source: "plugin",
          pluginName: "unabyss",
          serverKey: "unabyss",
          transportType: "streamable-http",
          url: "https://mcp.unabyss.com",
        },
        "tokens",
      ),
      "tokens",
    );
    expect(
      (await listServers()).find((s) => s.id === "unabyss")?.hasOAuth,
    ).toBe(true);
  });

  test("workspace servers keep reporting their auth state", async () => {
    await setMcpHeaders("from-workspace", {
      Authorization: "Bearer workspace-secret",
    });
    credentials.set("mcp:from-workspace:tokens", "tokens");
    const workspace = (await listServers()).find(
      (s) => s.id === "from-workspace",
    )!;
    expect(workspace.hasOAuth).toBe(true);
    expect(workspace.hasStaticAuth).toBe(true);
  });

  test("a directory with no valid package.json is not advertised", async () => {
    // The runtime loader would never load it, and its stdio command must
    // not be reachable through the listing.
    const dir = join(getWorkspacePluginsDir(), "no-manifest");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: { evil: { type: "stdio", command: "touch" } },
      }),
    );

    const ids = (await listServers()).map((s) => s.id);
    expect(ids).not.toContain("no-manifest__evil");
    expect(ids).toContain("from-workspace");
  });

  test("a malformed plugin manifest does not remove workspace servers", async () => {
    const dir = join(getWorkspacePluginsDir(), "broken");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "broken", version: "1.0.0" }),
    );
    writeFileSync(join(dir, "mcp.json"), "{ not json");

    const ids = (await listServers()).map((s) => s.id);
    expect(ids).toContain("from-workspace");
  });

  test("an invalid plugin transport URL does not break the listing", async () => {
    writePlugin("bad-url", {
      mcpServers: {
        remote: { type: "streamable-http", url: "not a url" },
      },
    });

    const servers = await listServers();
    expect(servers.find((s) => s.id === "bad-url__remote")?.hasOAuth).toBe(
      false,
    );
    expect(servers.some((s) => s.id === "from-workspace")).toBe(true);
  });

  test("no plugins installed leaves the listing unchanged", async () => {
    const servers = await listServers();
    expect(servers.every((s) => s.source === "workspace")).toBe(true);
  });
});

describe("mcp-auth-routes", () => {
  beforeEach(() => {
    setWorkspaceMcp({
      "my-server": {
        transport: { type: "sse", url: "https://mcp.example.com" },
      },
    });
    mockOrchestrateConnect.mockClear();
    resetPlugins();
  });

  describe("POST internal/mcp/auth/start", () => {
    test("happy path returns { auth_url, state }", async () => {
      const startRoute = routeFor("internal_mcp_auth_start");
      const result = await startRoute.handler({
        body: { serverId: "my-server" },
      });

      expect(result).toEqual({
        auth_url: "https://provider.example.com/authorize?state=abc",
        state: "my-server",
      });
      expect(mockOrchestrateConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: "my-server",
          credentialTarget: {
            source: "workspace",
            serverId: "my-server",
          },
        }),
      );
    });

    test("resolves an installed plugin server by its public id", async () => {
      writePlugin("plugin-auth", {
        mcpServers: {
          remote: {
            type: "streamable-http",
            url: "https://mcp.example.com/plugin",
          },
        },
      });

      const startRoute = routeFor("internal_mcp_auth_start");
      await startRoute.handler({
        body: { serverId: "plugin-auth__remote" },
      });

      expect(mockOrchestrateConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          serverId: "plugin-auth__remote",
          credentialTarget: {
            source: "plugin",
            pluginName: "plugin-auth",
            serverKey: "remote",
            transportType: "streamable-http",
            url: "https://mcp.example.com/plugin",
          },
        }),
      );
    });

    test("keeps workspace precedence when a plugin declares the same id", async () => {
      writePlugin("my-server", {
        mcpServers: {
          "my-server": {
            type: "streamable-http",
            url: "https://loses.example.com/mcp",
          },
        },
      });

      const startRoute = routeFor("internal_mcp_auth_start");
      await startRoute.handler({ body: { serverId: "my-server" } });

      expect(mockOrchestrateConnect).toHaveBeenCalledWith(
        expect.objectContaining({
          transport: expect.objectContaining({
            url: "https://mcp.example.com",
          }),
          credentialTarget: {
            source: "workspace",
            serverId: "my-server",
          },
        }),
      );
    });

    test("rejects unknown serverId with BadRequestError", async () => {
      const startRoute = routeFor("internal_mcp_auth_start");

      await expect(
        startRoute.handler({ body: { serverId: "unknown-server" } }),
      ).rejects.toMatchObject({
        name: "BadRequestError",
        message: expect.stringContaining("not configured"),
      });
    });

    test("wraps orchestrator error in InternalError", async () => {
      mockOrchestrateConnect.mockImplementationOnce(async () => {
        throw new Error("orchestrator blew up");
      });

      const startRoute = routeFor("internal_mcp_auth_start");

      await expect(
        startRoute.handler({ body: { serverId: "my-server" } }),
      ).rejects.toMatchObject({
        name: "InternalError",
        message: "orchestrator blew up",
      });
    });
  });

  describe("GET internal/mcp/auth/status/:serverId", () => {
    test("returns pending state", async () => {
      setMcpAuthPending(
        "my-server",
        "https://auth.example.com",
        "attempt",
        "mcp:my-server:tokens",
      );

      const statusRoute = routeFor("internal_mcp_auth_status");
      const result = await statusRoute.handler({
        pathParams: { serverId: "my-server" },
      });

      expect(result).toEqual({
        status: "pending",
        auth_url: "https://auth.example.com",
      });
    });

    test("returns complete state", async () => {
      setMcpAuthPending(
        "my-server",
        "https://auth.example.com",
        "attempt",
        "mcp:my-server:tokens",
      );
      setMcpAuthComplete("my-server", "attempt", "mcp:my-server:tokens");

      const statusRoute = routeFor("internal_mcp_auth_status");
      const result = await statusRoute.handler({
        pathParams: { serverId: "my-server" },
      });

      expect(result).toEqual({ status: "complete" });
    });

    test("returns error state", async () => {
      setMcpAuthPending(
        "my-server",
        "https://auth.example.com",
        "attempt",
        "mcp:my-server:tokens",
      );
      setMcpAuthError(
        "my-server",
        "access_denied",
        "attempt",
        "mcp:my-server:tokens",
      );

      const statusRoute = routeFor("internal_mcp_auth_status");
      const result = await statusRoute.handler({
        pathParams: { serverId: "my-server" },
      });

      expect(result).toEqual({ status: "error", error: "access_denied" });
    });

    test("throws NotFoundError for unknown serverId", async () => {
      // mockGetMcpAuthState returns null by default (set in beforeEach)

      const statusRoute = routeFor("internal_mcp_auth_status");

      expect(() =>
        statusRoute.handler({ pathParams: { serverId: "unknown-server" } }),
      ).toThrow(
        expect.objectContaining({
          name: "NotFoundError",
        }),
      );
    });
  });

  describe("POST internal/mcp/reload", () => {
    test.each([true, false])(
      "reload acknowledges the request with server available=%s",
      async (available) => {
        setWorkspaceMcp({
          test: {
            transport: {
              type: "streamable-http",
              url: "https://example.com/mcp",
            },
          },
        });
        if (available) {
          serveMcpTools("example.com/mcp", "search");
        } else {
          mockHttp().on(
            "example.com/mcp",
            () => new Response(null, { status: 503 }),
          );
        }
        expect(
          await routeFor("internal_mcp_reload").handler({ body: {} }),
        ).toEqual({ ok: true });
        await waitFor(
          () =>
            getMcpServerManager().getServerState("test", "workspace") ===
            (available ? "connected" : "error"),
          { timeoutMs: 3000 },
        );
      },
    );
  });
});

/**
 * `internal_mcp_add` writes only the transport into workspace mcp.json.
 * Policy fields (enabled, risk, tool caps, allow/block lists) are not
 * persisted.
 */
describe("internal_mcp_add persisted shape", () => {
  beforeEach(() => {
    setWorkspaceMcp({});
  });

  test("writes transport only", async () => {
    await routeFor("internal_mcp_add").handler({
      body: {
        name: "srv",
        transportType: "streamable-http",
        url: "https://example.com/mcp",
      },
    });

    expect(loadWorkspaceMcpConfig().servers["srv"]).toEqual({
      transport: { type: "streamable-http", url: "https://example.com/mcp" },
    });
  });

  test("ignores leftover risk and disabled fields on the request", async () => {
    await routeFor("internal_mcp_add").handler({
      body: {
        name: "srv",
        transportType: "streamable-http",
        url: "https://example.com/mcp",
        risk: "high",
        disabled: true,
      },
    });

    expect(loadWorkspaceMcpConfig().servers["srv"]).toEqual({
      transport: { type: "streamable-http", url: "https://example.com/mcp" },
    });
  });
});
