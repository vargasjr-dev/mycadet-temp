/**
 * Recovery, paging, and images, against a real MCP server over HTTP.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { useMemorySecureKeyMap } from "../__tests__/helpers/secure-keys.js";
import type { ResolvedMcpConfig } from "../config/schemas/mcp.js";
import { McpServerManager, type McpServerToolInfo } from "./manager.js";

useMemorySecureKeyMap();

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const PAGE_SIZE = 2;

/** A server that can be stopped, restarted on its port, and given new tools. */
class TestMcpServer {
  tools = ["echo"];
  calls: string[] = [];
  result: CallToolResult = { content: [{ type: "text", text: "ok" }] };
  private http: ReturnType<typeof Bun.serve> | undefined;
  private sessions = new Map<
    string,
    { server: Server; transport: WebStandardStreamableHTTPServerTransport }
  >();
  private port = 0;

  get url(): string {
    return `http://127.0.0.1:${this.port}/mcp`;
  }

  listen(): void {
    this.http = Bun.serve({
      port: this.port,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: this.handle,
    });
    this.port = this.http.port ?? 0;
  }

  async close(): Promise<void> {
    this.forgetSessions();
    await this.http?.stop(true);
    this.http = undefined;
  }

  /** What a restart does to clients: their session ids mean nothing. */
  forgetSessions(): void {
    this.sessions.clear();
  }

  async announceToolChange(): Promise<void> {
    for (const { server } of this.sessions.values()) {
      await server.sendToolListChanged();
    }
  }

  private handle = async (req: Request): Promise<Response> => {
    const sessionId = req.headers.get("mcp-session-id");
    if (sessionId) {
      const session = this.sessions.get(sessionId);
      return session
        ? session.transport.handleRequest(req)
        : new Response("Session not found", { status: 404 });
    }
    const server = new Server(
      { name: "test", version: "1.0.0" },
      { capabilities: { tools: { listChanged: true } } },
    );
    server.setRequestHandler(ListToolsRequestSchema, ({ params }) => {
      const start = Number(params?.cursor ?? 0);
      const end = start + PAGE_SIZE;
      return {
        tools: this.tools
          .slice(start, end)
          .map((name) => ({ name, inputSchema: { type: "object" as const } })),
        ...(end < this.tools.length ? { nextCursor: String(end) } : {}),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      this.calls.push(params.name);
      return this.result;
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { server, transport });
      },
    });
    await server.connect(transport);
    return transport.handleRequest(req);
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the condition");
    }
    await Bun.sleep(10);
  }
}

describe("MCP server recovery", () => {
  let server: TestMcpServer;
  let manager: McpServerManager;
  let changes: McpServerToolInfo[][];

  beforeEach(() => {
    server = new TestMcpServer();
    server.listen();
    manager = new McpServerManager([20]);
    changes = [];
  });

  afterEach(async () => {
    await manager.stop();
    await server.close();
  });

  function start() {
    const config: ResolvedMcpConfig = {
      servers: {
        example: {
          source: "workspace",
          transport: { type: "streamable-http", url: server.url },
        },
      },
    };
    return manager.start(config, (servers) => changes.push(servers));
  }

  const state = () => manager.getServerState("example", "workspace");
  const toolNames = (servers: McpServerToolInfo[] | undefined) =>
    servers?.flatMap(({ tools }) => tools.map(({ name }) => name));

  test("brings in a server that was down at startup once it is up", async () => {
    await server.close();
    expect((await start()).servers).toEqual([]);
    expect(state()).toBe("error");

    server.listen();
    await until(() => changes.length > 0);

    expect(state()).toBe("connected");
    expect(toolNames(changes[0])).toEqual(["echo"]);
  });

  test("repeats a call the server refused because it had restarted", async () => {
    await start();
    server.forgetSessions();

    const result = await manager.callTool("example", "echo", {});

    expect(result).toEqual({ content: "ok", isError: false });
    expect(server.calls).toEqual(["echo"]);
  });

  test("calls made together after a restart share one new connection", async () => {
    await start();
    server.forgetSessions();

    const results = await Promise.all(
      [1, 2, 3].map(() => manager.callTool("example", "echo", {})),
    );

    expect(results.every(({ content }) => content === "ok")).toBe(true);
    expect(server.calls).toHaveLength(3);
    expect(server["sessions"].size).toBe(1);
  });

  test("a call to a server that is still down fails with a clear reason", async () => {
    await start();
    server.forgetSessions();
    await manager.callTool("example", "echo", {});
    await server.close();
    await manager.getClient("example")?.disconnect();

    expect(manager.callTool("example", "echo", {})).rejects.toThrow(
      "is down and could not be reconnected",
    );
  });

  test("restarts a local server process that crashed", async () => {
    const script = `
      import { Server } from "@modelcontextprotocol/sdk/server/index.js";
      import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
      import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
      const server = new Server({ name: "t", version: "1" }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, () => ({
        tools: [{ name: "crash", inputSchema: { type: "object" } }, { name: "pid", inputSchema: { type: "object" } }],
      }));
      server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
        if (params.name === "crash") process.exit(1);
        return { content: [{ type: "text", text: String(process.pid) }] };
      });
      await server.connect(new StdioServerTransport());
    `;
    await manager.start({
      servers: {
        example: {
          source: "workspace",
          transport: {
            type: "stdio",
            command: process.execPath,
            args: ["-e", script],
          },
        },
      },
    });
    const before = await manager.callTool("example", "pid", {});

    // The crash itself is reported, not repeated: the tool may have run.
    expect(manager.callTool("example", "crash", {})).rejects.toThrow();
    await until(() => state() !== "connected");
    const after = await manager.callTool("example", "pid", {});

    expect(Number(after.content)).toBeGreaterThan(0);
    expect(after.content).not.toBe(before.content);
  });

  test("stops retrying once stopped", async () => {
    await server.close();
    await start();
    await manager.stop();
    server.listen();
    await Bun.sleep(100);

    expect(changes).toEqual([]);
    expect(state()).toBeUndefined();
  });

  test("reads every page of the tool list", async () => {
    server.tools = ["a", "b", "c", "d", "e"];
    expect(toolNames((await start()).servers)).toEqual(server.tools);
  });

  test("picks up tools the server adds and removes while connected", async () => {
    await start();
    // The notice travels on a stream the client opens after connecting.
    await Bun.sleep(100);
    server.tools = ["new-one", "new-two", "new-three"];
    await server.announceToolChange();
    await until(() => changes.length > 0);

    expect(toolNames(changes[0])).toEqual(server.tools);
  });

  test("returns images apart from the text, and never other binary data", async () => {
    server.result = {
      content: [
        { type: "text", text: "Here it is" },
        { type: "image", data: PNG, mimeType: "image/png" },
        { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      ],
    };
    await start();

    expect(await manager.callTool("example", "echo", {})).toEqual({
      content: "Here it is\n[audio: audio/wav, 1 KB, not shown]",
      isError: false,
      images: [{ data: PNG, mimeType: "image/png" }],
    });
  });
});
