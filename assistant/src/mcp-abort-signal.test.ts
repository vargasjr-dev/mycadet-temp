import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

// Mock secure-keys so McpOAuthProvider doesn't try to access the credential store
import { useMemorySecureKeyMap } from "./__tests__/helpers/secure-keys.js";

// The REAL secure-keys module pinned to an empty memory backend: no
// credentials configured, no keychain access.
useMemorySecureKeyMap();

mock.module("./config/env-registry.js", () => ({
  getDebugStdoutLogs: () => false,
  getIsContainerized: () => false,
  getIsCloud: () => false,
  getCpuLimit: () => undefined,
  getMinikubeStorageSize: () => undefined,
  getProfilerRunId: () => undefined,
  getProfilerMode: () => undefined,
  getProfilerMaxBytes: () => undefined,
  getProfilerMaxRuns: () => undefined,
  getProfilerMinFreeMb: () => undefined,
  checkUnrecognizedEnvVars: () => [],
}));

const { McpClient } = await import("./mcp/client.js");
const { McpServerManager } = await import("./mcp/manager.js");
const { createMcpTool } = await import("./tools/mcp/mcp-tool-factory.js");

describe("MCP AbortSignal threading", () => {
  describe("McpClient.callTool", () => {
    beforeEach(() => {
      spyOn(Client.prototype, "connect").mockResolvedValue();
    });

    afterEach(() => {
      mock.restore();
    });
    test("forwards signal to the SDK client.callTool options", async () => {
      const client = new McpClient("test-server");

      const callToolSpy = spyOn(Client.prototype, "callTool").mockResolvedValue(
        {
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      );

      // Monkey-patch to mark as connected and capture callTool args
      await client.connect({ type: "stdio", command: "echo", args: [] });

      const ac = new AbortController();
      await client.callTool("my-tool", { foo: "bar" }, ac.signal);

      expect(callToolSpy).toHaveBeenCalledTimes(1);
      const [params, resultSchema, options] = callToolSpy.mock.calls[0];
      expect(params).toEqual({ name: "my-tool", arguments: { foo: "bar" } });
      expect(resultSchema).toBeUndefined();
      expect(options).toEqual({ signal: ac.signal });
    });

    test("passes undefined signal cleanly (no regression)", async () => {
      const client = new McpClient("test-server");

      const callToolSpy = spyOn(Client.prototype, "callTool").mockResolvedValue(
        {
          content: [{ type: "text", text: "ok" }],
          isError: false,
        },
      );

      await client.connect({ type: "stdio", command: "echo", args: [] });

      await client.callTool("my-tool", { foo: "bar" });

      expect(callToolSpy).toHaveBeenCalledTimes(1);
      const [_params, _resultSchema, options] = callToolSpy.mock.calls[0];
      expect(options).toBeUndefined();
    });

    test("already-aborted signal causes the SDK call to reject", async () => {
      const client = new McpClient("test-server");

      spyOn(Client.prototype, "callTool").mockImplementation(
        (_params, _schema, opts) => {
          if (opts?.signal?.aborted) {
            return Promise.reject(
              new DOMException("The operation was aborted.", "AbortError"),
            );
          }
          return Promise.resolve({
            content: [{ type: "text", text: "ok" }],
            isError: false,
          });
        },
      );

      await client.connect({ type: "stdio", command: "echo", args: [] });

      const ac = new AbortController();
      ac.abort();

      await expect(client.callTool("my-tool", {}, ac.signal)).rejects.toThrow(
        "The operation was aborted.",
      );
    });
  });

  describe("McpServerManager.callTool", () => {
    test("forwards signal to the underlying McpClient.callTool", async () => {
      const manager = new McpServerManager();

      const callToolSpy = jest.fn().mockResolvedValue({
        content: "result",
        isError: false,
      });

      const client = new McpClient("test-server");
      client.callTool = callToolSpy;
      manager["clients"].set("test-server", client);

      const ac = new AbortController();
      await manager.callTool("test-server", "my-tool", { x: 1 }, ac.signal);

      expect(callToolSpy).toHaveBeenCalledWith("my-tool", { x: 1 }, ac.signal);
    });

    test("passes undefined signal when not provided", async () => {
      const manager = new McpServerManager();

      const callToolSpy = jest.fn().mockResolvedValue({
        content: "result",
        isError: false,
      });

      const client = new McpClient("test-server");
      client.callTool = callToolSpy;
      manager["clients"].set("test-server", client);

      await manager.callTool("test-server", "my-tool", { x: 1 });

      expect(callToolSpy).toHaveBeenCalledWith("my-tool", { x: 1 }, undefined);
    });
  });

  describe("createMcpTool execute", () => {
    test("keeps safe MCP tool names unchanged", () => {
      const fakeManager = new McpServerManager();

      const tool = createMcpTool(
        {
          name: "my-tool",
          description: "A test tool",
          inputSchema: { type: "object", properties: {} },
        },
        "test-server",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );

      expect(tool.name).toBe("mcp__test-server__my-tool");
      expect(tool.name).toBe("mcp__test-server__my-tool");
    });

    test("keeps MCP tool names with trailing whitespace distinct", () => {
      const fakeManager = new McpServerManager();

      const plain = createMcpTool(
        {
          name: "deploy",
          description: "Deploy",
          inputSchema: { type: "object", properties: {} },
        },
        "test-server",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );
      const padded = createMcpTool(
        {
          name: "deploy ",
          description: "Deploy padded",
          inputSchema: { type: "object", properties: {} },
        },
        "test-server",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );

      expect(plain.name).toBe("mcp__test-server__deploy");
      expect(padded.name).toMatch(/^mcp__test-server__deploy__[a-f0-9]{12}$/);
      expect(padded.name).not.toBe(plain.name);
    });

    test("exposes provider-safe MCP names while preserving raw execution names", async () => {
      const callToolSpy = jest.fn().mockResolvedValue({
        content: "tool result",
        isError: false,
      });
      const fakeManager = new McpServerManager();
      fakeManager.callTool = callToolSpy;

      const tool = createMcpTool(
        {
          name: "create link",
          description: "Create a Stripe Link CLI resource",
          inputSchema: { type: "object", properties: {} },
        },
        "stripe.link-cli",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );

      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(tool.name.startsWith("mcp__stripe_link-cli__create_link__")).toBe(
        true,
      );
      expect(tool.name).toBe(tool.name);

      await tool.execute(
        { someArg: "value" },
        {
          workingDir: "/tmp",
          conversationId: "conv-1",
          trustClass: "guardian",
        },
      );

      expect(callToolSpy).toHaveBeenCalledWith(
        "stripe.link-cli",
        "create link",
        { someArg: "value" },
        undefined,
      );
    });

    test("caps long MCP names at the provider limit", () => {
      const fakeManager = new McpServerManager();
      const tool = createMcpTool(
        {
          name: "x".repeat(180),
          description: "A test tool",
          inputSchema: { type: "object", properties: {} },
        },
        "server",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );

      expect(tool.name).toHaveLength(64);
      expect(tool.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    });

    test("threads context.signal through manager.callTool", async () => {
      const callToolSpy = jest.fn().mockResolvedValue({
        content: "tool result",
        isError: false,
      });

      const fakeManager = new McpServerManager();
      fakeManager.callTool = callToolSpy;

      const tool = createMcpTool(
        {
          name: "my-tool",
          description: "A test tool",
          inputSchema: { type: "object", properties: {} },
        },
        "test-server",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );

      const ac = new AbortController();
      await tool.execute(
        { someArg: "value" },
        {
          workingDir: "/tmp",
          conversationId: "conv-1",
          signal: ac.signal,
          trustClass: "guardian",
        },
      );

      expect(callToolSpy).toHaveBeenCalledWith(
        "test-server",
        "my-tool",
        { someArg: "value" },
        ac.signal,
      );
    });

    test("passes undefined signal when context has no signal", async () => {
      const callToolSpy = jest.fn().mockResolvedValue({
        content: "tool result",
        isError: false,
      });

      const fakeManager = new McpServerManager();
      fakeManager.callTool = callToolSpy;

      const tool = createMcpTool(
        {
          name: "my-tool",
          description: "A test tool",
          inputSchema: { type: "object", properties: {} },
        },
        "test-server",
        {
          transport: { type: "stdio", command: "echo", args: [] },
          source: "workspace" as const,
        },
        fakeManager,
      );

      await tool.execute(
        { someArg: "value" },
        {
          workingDir: "/tmp",
          conversationId: "conv-1",
          trustClass: "guardian",
        },
      );

      expect(callToolSpy).toHaveBeenCalledWith(
        "test-server",
        "my-tool",
        { someArg: "value" },
        undefined,
      );
    });
  });
});
