import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, test } from "bun:test";

import type { TrustContext } from "../daemon/trust-context-types.js";
import type { InitContext } from "../plugin-api/types.js";
import {
  type Plugin,
  PluginExecutionError,
  type PluginManifest,
  type TurnContext,
} from "../plugins/types.js";
import { RiskLevel } from "./tool-types.js";
import type { Tool } from "./types.js";
/**
 * Shape-only tests for the plugin core types (PR 11).
 *
 * These tests don't exercise any runtime behavior — they only assert, via
 * the `satisfies` operator, that a fully-populated `Plugin` literal lines
 * up with the public interface. If a later PR changes a field name or
 * signature in a breaking way, this file fails to type-check and the
 * regression is caught at `tsc --noEmit` / `bun test` time.
 */

const sampleTrust: TrustContext = {
  sourceChannel: "cadet",
  trustClass: "guardian",
};

const sampleTurnContext: TurnContext = {
  requestId: "req-abc",
  conversationId: "conv-xyz",
  turnIndex: 0,
  trust: sampleTrust,
};

describe("plugin core types", () => {
  test("a fully-populated Plugin literal satisfies the interface", () => {
    const manifest: PluginManifest = {
      name: "sample-plugin",
      version: "0.1.0",
      config: { parse: (input: unknown) => input },
      credentialKeyPatterns: [
        { label: "Example API token", pattern: "^ex_tkn_[A-Za-z0-9]{24}$" },
      ],
    };

    const sampleTool: Tool = {
      name: "sample-tool",
      description: "Sample plugin tool",
      defaultRiskLevel: RiskLevel.Low,
      executionTarget: "sandbox",
      input_schema: { type: "object", properties: {}, required: [] },
      category: "",
      async execute() {
        return { content: "ok", isError: false };
      },
    };

    const plugin = {
      manifest,
      hooks: {
        async init(ctx: InitContext) {
          // Touch every field so refactors that rename any of them break here.
          void ctx.config;
          void ctx.logger;
          void ctx.pluginStorageDir;
          void ctx.assistantVersion;
        },
        async shutdown() {
          // no-op
        },
      },
      tools: [sampleTool],
    } satisfies Plugin;

    // Minimal runtime check so the test body is non-empty.
    expect(plugin.manifest.name).toBe("sample-plugin");
  });

  test("PluginExecutionError carries the plugin name and message", () => {
    const err = new PluginExecutionError(
      "plugin 'x' requires memoryApi@v2, assistant exposes v1",
      "x",
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("PluginExecutionError");
    expect(err.pluginName).toBe("x");
    expect(err.message).toContain("memoryApi@v2");
  });

  test("TurnContext references the canonical TrustContext", () => {
    // Assignment is the real assertion — if `TurnContext.trust` drifts from
    // `TrustContext` this fails to compile.
    const ctx: TurnContext = sampleTurnContext;
    expect(ctx.trust.trustClass).toBe("guardian");
    expect(ctx.trust.sourceChannel).toBe("cadet");
  });
});

it("trustClass is a required field in ToolContext", () => {
  const source = readFileSync(join(import.meta.dir, "types.ts"), "utf-8");

  // Extract the ToolContext interface block
  const ifaceStart = source.indexOf("export interface ToolContext");
  expect(ifaceStart).toBeGreaterThan(-1);

  const blockStart = source.indexOf("{", ifaceStart);
  let braceDepth = 0;
  let blockEnd = blockStart;
  for (let i = blockStart; i < source.length; i++) {
    if (source[i] === "{") {
      braceDepth++;
    }
    if (source[i] === "}") {
      braceDepth--;
    }
    if (braceDepth === 0) {
      blockEnd = i + 1;
      break;
    }
  }
  const block = source.slice(blockStart, blockEnd);

  const trustLine = block.split("\n").find((l) => l.includes("trustClass"));
  expect(trustLine, "Expected to find trustClass in ToolContext").toBeDefined();

  // The field must NOT have a `?` before the colon — it must be required.
  expect(
    /trustClass\s*\?/.test(trustLine!),
    "trustClass must be a required field in ToolContext (no `?`). " +
      "Explicit trust gates must not be optional — every tool execution " +
      `must carry a trust classification. Found: "${trustLine!.trim()}"`,
  ).toBe(false);
});
