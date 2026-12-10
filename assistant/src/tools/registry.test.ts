/**
 * Guard test: always-loaded tool count
 *
 * This test asserts the exact set of tools that are active when no client is
 * connected, no host proxy is available, and no special channel capabilities
 * exist. This represents the minimal "always-loaded"
 * baseline that is sent to the LLM on every turn.
 *
 * Adding a tool to this set increases token cost for every request. If this test
 * fails because a new tool was added, update the assertion below and justify
 * the token cost increase in the PR description.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { beforeAll } from "bun:test";
import { beforeEach } from "bun:test";

import { asConversation } from "../__tests__/helpers/mock-conversation.js";
import { isToolActiveForContext } from "../daemon/conversation-tool-setup.js";
import {
  __resetRegistryForTesting,
  getAllToolDefinitions,
  initializeTools,
} from "./registry.js";
import { getAllTools } from "./registry.js";
import { __clearRegistryForTesting, getTool } from "./registry.js";

afterAll(() => {
  __resetRegistryForTesting();
});

describe("always-loaded tool count", () => {
  test("should be exactly 19 with recall occupying the existing slot", async () => {
    await initializeTools();
    const allDefs = getAllToolDefinitions();

    // Minimal context: no client, no capabilities
    const minimalContext = asConversation({
      skillProjectionState: new Map(),
      skillProjectionCache: {},
      toolsDisabledDepth: 0,
      hasNoClient: true,
      channelCapabilities: undefined,
    });

    const activeTools = allDefs.filter((def) =>
      isToolActiveForContext(def.name, minimalContext),
    );
    const activeNames = activeTools.map((t) => t.name).sort();

    // `watch_retro_report` survives this baseline because a watch
    // retrospective runs clientless and can only report through a tool that
    // stays on this baseline. The ui_* tools stay here because background
    // surfaces persist and return instead of awaiting action, so a connected
    // client is not required for the definitions to be present.
    // Host tool definitions stay on the wire for background turns: schemas
    // are cache-stable, and the shared execution gate rejects host tools on
    // explicitly non-interactive turns before any proxy dispatch.
    const expectedNames = [
      "bash",
      "file_edit",
      "file_read",
      "file_write",
      "host_bash",
      "host_file_edit",
      "host_file_read",
      "host_file_transfer",
      "host_file_write",
      "recall",
      "remember",
      "skill_execute",
      "skill_load",
      "ui_dismiss",
      "ui_show",
      "ui_update",
      "watch_retro_report",
      "web_fetch",
      "web_search",
    ].sort();

    expect(activeNames).toEqual(expectedNames);
    expect(activeNames.filter((name) => name === "recall")).toHaveLength(1);
    expect(activeTools.length).toBe(19);
  });
});

/**
 * Startup tool payload characterization test — verifies that browser
 * operations are not exposed as tools in the startup registry.
 *
 * Browser automation is provided exclusively through the `assistant browser`
 * CLI commands. No `browser_*` tools exist in the tool registry.
 */

afterAll(() => {
  __resetRegistryForTesting();
});

beforeAll(async () => {
  // Reset first to clear any tools registered via ESM side-effect
  // imports from other test files running in the same process.
  __resetRegistryForTesting();
  await initializeTools();
});

describe("startup tool payload — no browser tools", () => {
  test("no browser_* tools are present in the global registry at startup", () => {
    const registeredNames = getAllTools().map((t) => t.name);
    const browserTools = registeredNames.filter((n) =>
      n.startsWith("browser_"),
    );
    expect(browserTools).toHaveLength(0);
  });

  test("no browser_* tools appear in getAllToolDefinitions at startup", () => {
    const definitionNames = getAllToolDefinitions().map((d) => d.name);
    const browserDefs = definitionNames.filter((n) => n.startsWith("browser_"));
    expect(browserDefs).toHaveLength(0);
  });

  test("total tool definition count is within expected range", () => {
    const definitions = getAllToolDefinitions();
    // Startup has ~20 definitions after moving scaffold/settings/skill-management
    // tools to bundled skills.
    // Allow wider drift for unrelated tool additions while still failing if
    // a large batch of tools is reintroduced at startup.
    expect(definitions.length).toBeGreaterThanOrEqual(15);
    expect(definitions.length).toBeLessThanOrEqual(50);
  });

  test("serialized tool definitions payload is within expected size range", () => {
    const definitions = getAllToolDefinitions();
    const serialized = JSON.stringify(definitions);
    // Startup payload is ~36 000 chars.
    // Floor at 14 000 catches accidental wholesale removal; ceiling at 45 000
    // gives headroom while still catching unexpected tool leakage. This is the
    // whole startup registry, not the per-turn tool list the model receives:
    // per-turn availability is filtered by `isToolActiveForContext`, so a
    // flag-gated tool counts here even on installs that never see it.
    expect(serialized.length).toBeGreaterThan(14_000);
    expect(serialized.length).toBeLessThan(45_000);
  });
});

describe("set_permission_mode removal", () => {
  beforeEach(() => {
    __clearRegistryForTesting();
  });

  test("tool is not registered by initializeTools", async () => {
    await initializeTools();

    expect(getTool("set_permission_mode")).toBeUndefined();
  });
});
