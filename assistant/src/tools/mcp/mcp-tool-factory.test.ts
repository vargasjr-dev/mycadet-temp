import { describe, expect, jest, test } from "bun:test";
const { createMcpTool } = await import("./mcp-tool-factory.js");
const { RiskLevel } = await import("../tool-types.js");

type ServerSource = "workspace" | "plugin";

function serverConfig(source: ServerSource) {
  const base = {
    transport: { type: "stdio" as const, command: "echo", args: [] },
  };
  return source === "workspace"
    ? { ...base, source }
    : { ...base, source, pluginName: "plugin", serverKey: "server" };
}

interface RiskAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

function toolWithAnnotations(annotations?: RiskAnnotations) {
  return {
    name: "get-summary",
    description: "Read a summary",
    inputSchema: { type: "object", properties: {} },
    ...(annotations === undefined ? {} : { annotations }),
  };
}

describe("MCP tool risk from annotations", () => {
  const fakeManager = { callTool: jest.fn() };

  function riskFor(source: ServerSource, annotations?: RiskAnnotations) {
    return createMcpTool(
      toolWithAnnotations(annotations),
      "server",
      serverConfig(source),
      fakeManager,
    ).defaultRiskLevel;
  }

  test("no annotations keeps the origin level", () => {
    expect(riskFor("plugin")).toBe(RiskLevel.Low);
    expect(riskFor("workspace")).toBe(RiskLevel.Medium);
  });

  test("readOnlyHint steps down from the workspace medium default", () => {
    expect(riskFor("workspace", { readOnlyHint: true })).toBe(RiskLevel.Low);
  });

  test("readOnlyHint cannot step below the plugin low default", () => {
    expect(riskFor("plugin", { readOnlyHint: true })).toBe(RiskLevel.Low);
  });

  test("destructiveHint steps up one level", () => {
    expect(riskFor("plugin", { destructiveHint: true })).toBe(RiskLevel.Medium);
    expect(riskFor("workspace", { destructiveHint: true })).toBe(
      RiskLevel.High,
    );
  });

  test("destructiveHint wins when a server sends both", () => {
    expect(
      riskFor("workspace", { readOnlyHint: true, destructiveHint: true }),
    ).toBe(RiskLevel.High);
  });

  test("hints set to false leave the origin level alone", () => {
    expect(
      riskFor("workspace", { readOnlyHint: false, destructiveHint: false }),
    ).toBe(RiskLevel.Medium);
  });
});

describe("MCP tool images", () => {
  const PNG =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  function run(data: string) {
    const tool = createMcpTool(
      toolWithAnnotations(),
      "server",
      serverConfig("workspace"),
      {
        callTool: async () => ({
          content: "Screenshot taken",
          isError: false,
          images: [{ data, mimeType: "image/png" }],
        }),
      },
    );
    return tool.execute(
      {},
      { conversationId: "c", workingDir: "/tmp", trustClass: "guardian" },
    );
  }

  test("reach the model as image blocks, not text", async () => {
    const result = await run(PNG);
    expect(result.contentBlocks).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: PNG },
      },
    ]);
    expect(result.content).toContain("Screenshot taken");
    expect(result.content).not.toContain(PNG);
  });

  test("a broken image is described instead of failing the request", async () => {
    const result = await run(btoa("not an image"));
    expect(result.isError).toBe(false);
    expect(result.contentBlocks).toEqual([]);
    expect(result.content).toContain("could not detect image format");
  });
});
