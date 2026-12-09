import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import type { ToolContext, ToolExecutionResult } from "../types.js";

describe("forwardComputerUseProxyTool", () => {
  test("returns error when proxyToolResolver is missing", async () => {
    const context: ToolContext = {
      conversationId: "conv-test",
      workingDir: "/tmp",
      trustClass: "guardian",
    };
    const result = await forwardComputerUseProxyTool(
      "computer_use_click",
      { x: 100, y: 200 },
      context,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "The Cadet desktop app is needed to view or control your screen",
    );
    expect(result.content).toContain("https://mycadet.ai/downloads");
    expect(result.content).not.toContain("computer_use_click");
  });

  test("forwards to proxyToolResolver when present", async () => {
    const expectedResult: ToolExecutionResult = {
      content: "Clicked at (100, 200)",
      isError: false,
    };

    let capturedName = "";
    let capturedInput: Record<string, unknown> = {};

    const context: ToolContext = {
      conversationId: "conv-test",
      workingDir: "/tmp",
      trustClass: "guardian",
      proxyToolResolver: async (
        name: string,
        input: Record<string, unknown>,
      ) => {
        capturedName = name;
        capturedInput = input;
        return expectedResult;
      },
    };

    const result = await forwardComputerUseProxyTool(
      "computer_use_click",
      { x: 100, y: 200 },
      context,
    );

    expect(result).toBe(expectedResult);
    expect(capturedName).toBe("computer_use_click");
    expect(capturedInput).toEqual({ x: 100, y: 200 });
  });

  test("passes through isError from resolver result", async () => {
    const errorResult: ToolExecutionResult = {
      content: "Element not found",
      isError: true,
    };

    const context: ToolContext = {
      conversationId: "conv-test",
      workingDir: "/tmp",
      trustClass: "guardian",
      proxyToolResolver: async () => errorResult,
    };

    const result = await forwardComputerUseProxyTool(
      "computer_use_click",
      {},
      context,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toBe("Element not found");
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  COMPUTER_USE_TOOL_COUNT,
  COMPUTER_USE_TOOL_NAMES,
} from "../../__tests__/test-support/computer-use-skill-harness.js";
import { resetPluginCacheForTests } from "../../plugins/mtime-cache.js";
import {
  __resetRegistryForTesting,
  getTool,
  initializeTools,
  registerSkillTools,
  unregisterSkillTools,
} from "../registry.js";
import { RiskLevel } from "../tool-types.js";
import type { Tool } from "../types.js";
import { forwardComputerUseProxyTool } from "./skill-proxy-bridge.js";

describe("computer-use skill manifest regression", () => {
  beforeEach(() => {
    __resetRegistryForTesting();
    resetPluginCacheForTests();
  });

  afterAll(() => {
    __resetRegistryForTesting();
  });

  // Load the TOOLS.json manifest
  const manifestPath = resolve(
    import.meta.dirname,
    "../../config/bundled-skills/computer-use/TOOLS.json",
  );
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8"));

  describe("computer-use skill manifest regression", () => {
    test("manifest has exactly 14 tools", () => {
      expect(manifest.tools).toHaveLength(COMPUTER_USE_TOOL_COUNT);
    });

    test("manifest version is 1", () => {
      expect(manifest.version).toBe(1);
    });

    test("manifest tool names match harness constants", () => {
      const manifestNames = manifest.tools.map((t: { name: string }) => t.name);
      for (const name of COMPUTER_USE_TOOL_NAMES) {
        expect(manifestNames).toContain(name);
      }
      // No extra tools
      expect(manifestNames).toHaveLength(COMPUTER_USE_TOOL_COUNT);
    });

    test("all manifest tools have execution_target: host", () => {
      for (const tool of manifest.tools) {
        expect(tool.execution_target).toBe("host");
      }
    });

    test("read-only tools have risk: low, side-effect tools have risk: medium", () => {
      const readOnlyTools = new Set([
        "computer_use_observe",
        "computer_use_wait",
        "computer_use_done",
        "computer_use_respond",
        "computer_use_point_at",
        "computer_use_clear_marks",
      ]);
      for (const tool of manifest.tools) {
        if (readOnlyTools.has(tool.name)) {
          expect(tool.risk).toBe("low");
        } else {
          expect(tool.risk).toBe("medium");
        }
      }
    });

    test("all manifest tools have category: computer-use", () => {
      for (const tool of manifest.tools) {
        expect(tool.category).toBe("computer-use");
      }
    });

    test("CU action tools are not registered as core tools after initializeTools()", async () => {
      await initializeTools();

      // The 12 computer_use_* action tools must NOT be in the global registry
      // after initializeTools(). If they were, registerSkillTools() would skip
      // them as core tool collisions when the computer-use skill is activated.
      for (const name of COMPUTER_USE_TOOL_NAMES) {
        expect(getTool(name)).toBeUndefined();
      }
    });

    test("registerSkillTools succeeds for manifest tool names after initializeTools()", async () => {
      await initializeTools();

      // Simulate what projectSkillTools() does when the computer-use skill is
      // activated: create Tool objects matching the manifest names and register
      // them through `registerSkillTools(skillId, tools)`, which records
      // ownership in the registry's `ownersByName` map. This must not throw.
      const skillTools: Tool[] = manifest.tools.map(
        (entry: { name: string; description: string }) => ({
          name: entry.name,
          description: entry.description,
          input_schema: { type: "object" as const, properties: {} },
          category: "computer-use",
          defaultRiskLevel: RiskLevel.Low,
          execute: async () => ({ content: "stub", isError: false }),
        }),
      );

      // Owner flows in through `registerSkillTools(skillId, tools)` and lands
      // in the registry's `ownersByName` map — the tools themselves carry no
      // per-tool owner field.
      expect(() =>
        registerSkillTools("computer-use", skillTools),
      ).not.toThrow();

      // Clean up
      unregisterSkillTools("computer-use");
    });
  });
});

const ctx: ToolContext = {
  workingDir: "/tmp",
  conversationId: "conv-123",
  trustClass: "guardian",
};

describe("forwardComputerUseProxyTool", () => {
  test("returns error when no proxy resolver available", async () => {
    const result = await forwardComputerUseProxyTool(
      "computer_use_click",
      {},
      ctx,
    );

    expect(result.isError).toBe(true);
    expect(result.content).toContain(
      "The Cadet desktop app is needed to view or control your screen",
    );
    expect(result.content).toContain("https://mycadet.ai/downloads");
    expect(result.content).not.toContain("computer_use_click");
  });

  test("delegates to proxy resolver when available", async () => {
    const ctxWithProxy: ToolContext = {
      ...ctx,
      proxyToolResolver: async (
        name: string,
        input: Record<string, unknown>,
      ) => ({
        content: `Forwarded ${name} with ${JSON.stringify(input)}`,
        isError: false,
      }),
    };

    const result = await forwardComputerUseProxyTool(
      "computer_use_screenshot",
      { reasoning: "test" },
      ctxWithProxy,
    );

    expect(result.isError).toBe(false);
    expect(result.content).toContain("Forwarded computer_use_screenshot");
    expect(result.content).toContain("test");
  });
});
