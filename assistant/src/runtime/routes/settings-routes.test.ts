import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";

import { z } from "zod";

import { createGuardianBinding } from "../../__tests__/helpers/create-guardian-binding.js";
import { jsonObjectSchema } from "../../__tests__/helpers/json-object-schema.js";
import { asConversation } from "../../__tests__/helpers/mock-conversation.js";
import { getBundledSkillsDir } from "../../config/skills.js";
import {
  clearConversations,
  setConversation,
} from "../../daemon/conversation-registry.js";
import { getSqlite } from "../../persistence/db-connection.js";
import { initializeDb } from "../../persistence/db-init.js";
import { parseToolManifestFile } from "../../skills/tool-manifest.js";
import {
  __resetRegistryForTesting,
  registerMcpTools,
  registerPluginTools,
  registerSkillTools,
  registerTool,
  registerWorkspaceTools,
  unregisterSkillTools,
} from "../../tools/registry.js";
import { createSkillToolsFromManifest } from "../../tools/skills/skill-tool-factory.js";
import { RiskLevel } from "../../tools/tool-types.js";
import type {
  Tool,
  ToolContext,
  ToolExecutionResult,
} from "../../tools/types.js";
import { getWorkspacePluginsDir } from "../../util/layout.js";
import { BadRequestError, NotFoundError } from "./errors.js";
import { ROUTES, toolsGetResponseSchema } from "./settings-routes.js";
import type { RouteHandlerArgs } from "./types.js";
/**
 * Tests for the `workspace-files` list/read and ingress-config endpoints in
 * settings-routes.
 *
 * Focus: the list includes the guardian's per-user persona file
 * (`users/<slug>.md`) whenever a guardian exists, the read endpoint accepts
 * paths under `users/`, and writing a different ingress URL drops the tunnel
 * records that described the old one.
 */

// Guardian identity resolves via the gateway delivery cache, not the local
// contacts DB. Seed it per-test via seedGatewayGuardian; persona resolution
// joins the local contact (userFile) by the delivery's channelType + address.
interface GatewayGuardian {
  channelType: string;
  address: string;
  status: string;
}
let gatewayGuardians: GatewayGuardian[] = [];
mock.module("../../contacts/guardian-delivery-reader.js", () => ({
  peekCachedGuardianDelivery: (input?: { channelTypes?: string[] }) => {
    if (!input?.channelTypes) {
      return gatewayGuardians;
    }
    return gatewayGuardians.filter((g) =>
      input.channelTypes!.includes(g.channelType),
    );
  },
  guardianForChannel: (list: GatewayGuardian[], channelType: string) =>
    list.find((g) => g.channelType === channelType && g.status === "active"),
  anyGuardian: (list: GatewayGuardian[]) => list[0],
}));

function seedGatewayGuardian(g: {
  channelType: string;
  address: string;
}): void {
  gatewayGuardians.push({ status: "active", ...g });
}

import * as permissions from "../../permissions/checker.js";

await initializeDb();

const testWorkspaceDir = process.env.CADET_WORKSPACE_DIR!;

test("permission simulation resolves the bundled computer-use target from input", async () => {
  const classify = spyOn(permissions, "classifyRisk").mockResolvedValue({
    level: RiskLevel.Low,
    reason: "Test classification",
    matchType: "registry",
    scopeOptions: [],
  });
  const check = spyOn(permissions, "check").mockResolvedValue({
    decision: "allow",
    reason: "Test decision",
  });
  const skillDir = join(getBundledSkillsDir(), "computer-use");
  const manifest = parseToolManifestFile(join(skillDir, "TOOLS.json"));
  const skillId = "simulation-computer-use";
  registerSkillTools(
    skillId,
    createSkillToolsFromManifest(manifest.tools, skillDir, "", true),
  );
  try {
    for (const target of ["assistant-desktop", "connected-computer"]) {
      const result = await getHandler(
        "tools/simulate-permission",
        "POST",
      )(makeArgs({}, { toolName: "computer_use_observe", input: { target } }));
      expect(result).toMatchObject({
        success: true,
        executionTarget: target === "assistant-desktop" ? "sandbox" : "host",
      });
      expect(check.mock.calls.at(-1)?.[3]?.executionTarget).toBe(
        target === "assistant-desktop" ? "sandbox" : "host",
      );
    }
  } finally {
    unregisterSkillTools(skillId);
    classify.mockRestore();
    check.mockRestore();
  }
});

function resetContactTables(): void {
  const sqlite = getSqlite();
  sqlite.run("DELETE FROM contact_channels");
  sqlite.run("DELETE FROM contacts");
  gatewayGuardians = [];
}

// ---------------------------------------------------------------------------
// Route lookup + invocation helpers
// ---------------------------------------------------------------------------

function getHandler(endpoint: string, method: string) {
  const route = ROUTES.find(
    (r) => r.endpoint === endpoint && r.method === method,
  );
  if (!route) {
    throw new Error(`No route found for ${method} ${endpoint}`);
  }
  return route.handler;
}

function makeArgs(
  queryParams: Record<string, string> = {},
  body?: Record<string, unknown>,
): RouteHandlerArgs {
  return { queryParams, body };
}

// ---------------------------------------------------------------------------
// GET /workspace-files
// ---------------------------------------------------------------------------

const workspaceFilesSchema = z.object({
  files: z.array(
    z.object({ path: z.string(), name: z.string(), exists: z.boolean() }),
  ),
});

describe("GET /workspace-files", () => {
  const handler = getHandler("workspace-files", "GET");

  beforeEach(() => {
    resetContactTables();
  });

  test("with no guardian: returns the static entries only", async () => {
    const result = workspaceFilesSchema.parse(await handler(makeArgs()));
    const paths = result.files.map((f) => f.path);
    expect(paths).toEqual(["IDENTITY.md", "SOUL.md", "skills/"]);
    expect(paths.find((p) => p.startsWith("users/"))).toBeUndefined();
  });

  test("with a guardian: includes users/<slug>.md", async () => {
    seedGatewayGuardian({ channelType: "telegram", address: "Alice" });
    createGuardianBinding({
      channel: "telegram",
      guardianExternalUserId: "Alice",
      guardianDeliveryChatId: "chat-alice",
      guardianPrincipalId: "principal-alice",
      verifiedVia: "challenge",
    });

    const result = workspaceFilesSchema.parse(await handler(makeArgs()));
    const paths = result.files.map((f) => f.path);

    expect(paths).not.toContain("USER.md");
    expect(paths).toContain("users/alice.md");

    const guardianEntry = result.files.find((f) => f.path === "users/alice.md");
    expect(guardianEntry).toBeDefined();
    expect(guardianEntry!.exists).toBe(true);
  });

  test("reflects guardian changes on a subsequent request (not cached)", async () => {
    let result = workspaceFilesSchema.parse(await handler(makeArgs()));
    expect(result.files.map((f) => f.path)).not.toContain("users/alice.md");

    seedGatewayGuardian({ channelType: "telegram", address: "Alice" });
    createGuardianBinding({
      channel: "telegram",
      guardianExternalUserId: "Alice",
      guardianDeliveryChatId: "chat-alice",
      guardianPrincipalId: "principal-alice",
      verifiedVia: "challenge",
    });

    result = workspaceFilesSchema.parse(await handler(makeArgs()));
    expect(result.files.map((f) => f.path)).toContain("users/alice.md");
  });
});

// ---------------------------------------------------------------------------
// GET /workspace-files/read
// ---------------------------------------------------------------------------

describe("GET /workspace-files/read", () => {
  const handler = getHandler("workspace-files/read", "GET");

  beforeEach(() => {
    resetContactTables();
  });

  test("reads a guardian users/<slug>.md file", async () => {
    seedGatewayGuardian({ channelType: "telegram", address: "Alice" });
    createGuardianBinding({
      channel: "telegram",
      guardianExternalUserId: "Alice",
      guardianDeliveryChatId: "chat-alice",
      guardianPrincipalId: "principal-alice",
      verifiedVia: "challenge",
    });

    const personaPath = join(testWorkspaceDir, "users", "alice.md");
    expect(existsSync(personaPath)).toBe(true);
    writeFileSync(
      personaPath,
      "# Alice\n\n- Preferred name/reference: Alice\n",
      "utf-8",
    );

    const result = z
      .object({ path: z.string(), content: z.string() })
      .parse(await handler(makeArgs({ path: "users/alice.md" })));
    expect(result.path).toBe("users/alice.md");
    expect(result.content).toBe(readFileSync(personaPath, "utf-8"));
    expect(result.content).toContain("Preferred name/reference: Alice");
  });

  test("rejects path traversal attempts via users/", async () => {
    expect(() => handler(makeArgs({ path: "users/../../etc/passwd" }))).toThrow(
      BadRequestError,
    );
  });

  test("returns 404 for a non-existent users/<slug>.md", async () => {
    expect(() => handler(makeArgs({ path: "users/nobody.md" }))).toThrow(
      NotFoundError,
    );
  });
});

// ---------------------------------------------------------------------------
// PUT /integrations/ingress/config
// ---------------------------------------------------------------------------

describe("PUT integrations/ingress/config", () => {
  const handler = getHandler("integrations/ingress/config", "PUT");
  const configPath = join(testWorkspaceDir, "config.json");

  const TUNNEL_URL = "https://assistant-1.example.ts.net";
  const LAST_TUNNEL = { provider: "tailscale", publicBaseUrl: TUNNEL_URL };

  function readConfig(): Record<string, unknown> {
    return existsSync(configPath)
      ? JSON.parse(readFileSync(configPath, "utf-8"))
      : {};
  }

  function seedIngress(ingress: Record<string, unknown>): void {
    writeFileSync(
      configPath,
      JSON.stringify({ ...readConfig(), ingress }, null, 2),
      "utf-8",
    );
  }

  function readIngress(): Record<string, unknown> {
    return jsonObjectSchema.parse(readConfig().ingress);
  }

  beforeEach(() => {
    seedIngress({
      publicBaseUrl: TUNNEL_URL,
      enabled: true,
      assistantId: "assistant-1",
      lastTunnel: LAST_TUNNEL,
    });
  });

  test("keeps the records when the URL is unchanged", async () => {
    await handler(makeArgs({}, { publicBaseUrl: TUNNEL_URL, enabled: false }));

    const ingress = readIngress();
    expect(ingress.assistantId).toBe("assistant-1");
    expect(ingress.lastTunnel).toEqual(LAST_TUNNEL);
  });

  test("ignores trailing slashes and whitespace when comparing", async () => {
    await handler(
      makeArgs({}, { publicBaseUrl: ` ${TUNNEL_URL}/ `, enabled: true }),
    );

    const ingress = readIngress();
    expect(ingress.assistantId).toBe("assistant-1");
    expect(ingress.lastTunnel).toEqual(LAST_TUNNEL);
  });

  test("drops the records when the URL is retargeted", async () => {
    await handler(
      makeArgs(
        {},
        { publicBaseUrl: "https://other.example.ts.net", enabled: true },
      ),
    );

    const ingress = readIngress();
    expect(ingress.publicBaseUrl).toBe("https://other.example.ts.net");
    expect(ingress.assistantId).toBeUndefined();
    expect(ingress.lastTunnel).toBeUndefined();
  });

  test("drops the records when the URL is cleared", async () => {
    await handler(makeArgs({}, { publicBaseUrl: "", enabled: false }));

    const ingress = readIngress();
    expect(ingress.publicBaseUrl).toBeUndefined();
    expect(ingress.assistantId).toBeUndefined();
    expect(ingress.lastTunnel).toBeUndefined();
  });
});

/**
 * Tests for the `tools` route handler (operationId `tools_get`), which backs
 * both the macOS permission-simulator catalog (`names`/`schemas`) and the
 * `assistant tools list` CLI command (`tools`). The `tools` array carries
 * every registered tool with its description, author-asserted risk band,
 * category, and the source (core / skill / plugin / mcp) that contributed it
 * — with the source read from the registry's ownership map rather than off
 * the tool object.
 */

const typedToolsGetSchema = toolsGetResponseSchema.extend({
  agent: z
    .looseObject({
      requested: z.string(),
      role: z.string(),
      alias: z.string().optional(),
      persona: z.string().optional(),
    })
    .optional(),
});

function makeFakeTool(name: string, extras: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `Fake ${name}`,
    defaultRiskLevel: RiskLevel.Low,
    executionTarget: "sandbox",
    input_schema: { type: "object", properties: {}, required: [] },
    category: "",
    async execute(
      _input: Record<string, unknown>,
      _context: ToolContext,
    ): Promise<ToolExecutionResult> {
      return { content: "ok", isError: false };
    },
    ...extras,
  };
}

const handler = (() => {
  const route = ROUTES.find(
    (r) => r.endpoint === "tools" && r.method === "GET",
  );
  if (!route) {
    throw new Error("No route found for GET tools");
  }
  return route.handler;
})();

/**
 * Minimal Conversation stand-in exposing only the tool-snapshot accessor the
 * route reads, registered into the live conversation registry by id.
 */
function registerFakeConversation(id: string, toolNames: string[]): void {
  setConversation(
    id,
    asConversation({
      getRegisteredToolDefinitions: () =>
        toolNames.map((name) => ({
          name,
          description: "",
          input_schema: { type: "object", properties: {}, required: [] },
        })),
    }),
  );
}

/** Drop a `.disabled` sentinel into a plugin's workspace directory. */
function disablePluginSentinel(name: string): void {
  const dir = join(getWorkspacePluginsDir(), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".disabled"), "");
}

describe("GET /tools", () => {
  beforeEach(() => {
    __resetRegistryForTesting();
    clearConversations();
  });

  afterEach(() => {
    // Remove any `.disabled` sentinels written during a test so plugin
    // disabled-state never leaks across cases.
    rmSync(join(getWorkspacePluginsDir(), "git-workflow"), {
      recursive: true,
      force: true,
    });
  });

  test("returns each registered tool's metadata, sorted by name, with core source", async () => {
    // GIVEN two core tools registered out of alphabetical order
    registerTool(
      makeFakeTool("b_core_tool", {
        description: "Beta tool",
        defaultRiskLevel: RiskLevel.High,
        category: "testing",
      }),
    );
    registerTool(makeFakeTool("a_core_tool"));

    // WHEN the tools handler runs
    const { names, schemas, tools } = typedToolsGetSchema.parse(
      await handler({}),
    );

    // THEN the catalog fields the permission simulator reads are present
    expect(names).toContain("a_core_tool");
    expect(names).toContain("b_core_tool");
    expect(schemas.a_core_tool).toBeDefined();

    // AND the metadata array is sorted by name with full per-tool metadata
    const toolNames = tools.map((t) => t.name);
    expect(toolNames.indexOf("a_core_tool")).toBeLessThan(
      toolNames.indexOf("b_core_tool"),
    );
    expect([...toolNames]).toEqual(
      [...toolNames].sort((a, b) => a.localeCompare(b)),
    );

    // AND each built-in tool reports "default:default" as its source plus metadata
    const beta = tools.find((t) => t.name === "b_core_tool");
    expect(beta).toEqual({
      name: "b_core_tool",
      description: "Beta tool",
      riskLevel: RiskLevel.High,
      category: "testing",
      source: "default:default",
    });
  });

  test("reports plugin, mcp, and skill tools as <kind>:<id>", async () => {
    // GIVEN one tool from each non-core source
    registerPluginTools("echo", [makeFakeTool("p_tool")]);
    registerMcpTools("linear", [makeFakeTool("m_tool")]);
    registerSkillTools("my-skill", [makeFakeTool("s_tool")]);

    // WHEN the tools handler runs
    const { tools } = typedToolsGetSchema.parse(await handler({}));

    // THEN each tool's source encodes its owning extension
    const sourceOf = (name: string) =>
      tools.find((t) => t.name === name)?.source;
    expect(sourceOf("p_tool")).toBe("plugin:echo");
    expect(sourceOf("m_tool")).toBe("mcp:linear");
    expect(sourceOf("s_tool")).toBe("skill:my-skill");
  });

  test("excludes tools contributed by a disabled plugin", async () => {
    // GIVEN a core tool and a plugin tool, both initially registered
    registerTool(makeFakeTool("a_core_tool"));
    registerPluginTools("git-workflow", [makeFakeTool("gw_tool")]);

    // THEN the plugin tool is visible before disabling
    const before = typedToolsGetSchema.parse(await handler({}));
    expect(before.names).toContain("gw_tool");
    expect(before.tools.some((t) => t.name === "gw_tool")).toBe(true);
    expect(before.schemas.gw_tool).toBeDefined();

    // WHEN the plugin is disabled via its `.disabled` sentinel
    disablePluginSentinel("git-workflow");

    // THEN the plugin's tool drops from names, schemas, and the metadata
    // array on the next call — no daemon restart required — while the core
    // tool stays put.
    const after = typedToolsGetSchema.parse(await handler({}));
    expect(after.names).not.toContain("gw_tool");
    expect(after.tools.some((t) => t.name === "gw_tool")).toBe(false);
    expect(after.schemas.gw_tool).toBeUndefined();
    expect(after.names).toContain("a_core_tool");
  });

  test("with conversationId, scopes to the conversation's tool snapshot and resolves metadata from the registry", async () => {
    // GIVEN three core tools in the global registry
    registerTool(makeFakeTool("a_core_tool"));
    registerTool(
      makeFakeTool("b_core_tool", {
        description: "Beta tool",
        defaultRiskLevel: RiskLevel.High,
        category: "testing",
      }),
    );
    registerTool(makeFakeTool("c_core_tool"));

    // AND a conversation whose most-recent-turn snapshot saw only two of them
    registerFakeConversation("conv-1", ["c_core_tool", "a_core_tool"]);

    // WHEN the handler runs with that conversationId
    const { names, schemas, tools } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { conversationId: "conv-1" },
      }),
    );

    // THEN only the conversation's tools are returned, sorted, with schemas
    expect(names).toEqual(["a_core_tool", "c_core_tool"]);
    expect(tools.map((t) => t.name)).toEqual(["a_core_tool", "c_core_tool"]);
    expect(schemas.a_core_tool).toBeDefined();
    expect(schemas.b_core_tool).toBeUndefined();

    // AND each entry's metadata is resolved from the global registry
    expect(tools.find((t) => t.name === "a_core_tool")?.source).toBe(
      "default:default",
    );
  });

  test("with conversationId, marks a snapshot tool absent from the registry as unknown", async () => {
    // GIVEN a conversation snapshot referencing a since-unloaded skill tool
    registerFakeConversation("conv-1", ["ghost_skill_tool"]);

    // WHEN the handler runs with that conversationId
    const { tools } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { conversationId: "conv-1" },
      }),
    );

    // THEN the tool still appears, with unknown source and empty metadata
    expect(tools).toEqual([
      {
        name: "ghost_skill_tool",
        description: "",
        riskLevel: "unknown",
        category: "",
        source: "unknown",
      },
    ]);
  });

  test("with an unknown conversationId, throws a 404 RouteError", () => {
    // GIVEN no conversation registered under the queried id
    // WHEN the handler runs with a missing conversationId
    // THEN it throws an actionable not-found error
    expect(() =>
      handler({ queryParams: { conversationId: "missing" } }),
    ).toThrow(/No active conversation "missing"/);
  });

  test("with agent=role, simulates the subagent tool projection", async () => {
    // GIVEN core tools including ones in and out of the researcher allowlist
    registerTool(makeFakeTool("web_search"));
    registerTool(makeFakeTool("web_fetch"));
    registerTool(makeFakeTool("file_read"));
    registerTool(makeFakeTool("file_list"));
    registerTool(makeFakeTool("recall"));
    registerTool(makeFakeTool("notify_parent"));
    // These should be filtered out for the researcher role:
    registerTool(makeFakeTool("bash"));
    registerTool(makeFakeTool("file_write"));
    registerTool(makeFakeTool("file_edit"));

    // WHEN the handler runs with agent=researcher
    const { names } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "researcher" },
      }),
    );

    // THEN only the researcher allowlist tools are returned
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
    expect(names).toContain("file_read");
    expect(names).toContain("file_list");
    expect(names).toContain("recall");
    expect(names).toContain("notify_parent");
    // And tools outside the allowlist are excluded
    expect(names).not.toContain("bash");
    expect(names).not.toContain("file_write");
    expect(names).not.toContain("file_edit");
  });

  test("with agent=builder, returns the whole tool surface, not a fixed list", async () => {
    // GIVEN core tools plus one no fixed builder list would think to name
    registerTool(makeFakeTool("web_search"));
    registerTool(makeFakeTool("bash"));
    registerTool(makeFakeTool("notify_parent"));
    registerTool(makeFakeTool("send_email"));

    // WHEN the handler runs with agent=builder
    const { names } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "builder" },
      }),
    );

    // THEN nothing is filtered out: a builder, and so every spawn that names
    // no role, reaches connectors, MCP tools, and everything else the parent
    // can reach.
    expect(names).toContain("web_search");
    expect(names).toContain("bash");
    expect(names).toContain("notify_parent");
    expect(names).toContain("send_email");
  });

  test("with agent=role, notify_parent is visible (subagent-only gating works)", async () => {
    // GIVEN notify_parent registered as a core tool
    registerTool(makeFakeTool("notify_parent"));

    // WHEN the handler runs with agent=researcher
    const { names, tools } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "researcher" },
      }),
    );

    // THEN notify_parent appears because isSubagent=true satisfies
    // the SUBAGENT_ONLY_TOOL_NAMES gate in isToolActiveForContext
    expect(names).toContain("notify_parent");
    expect(tools.some((t) => t.name === "notify_parent")).toBe(true);
  });

  test("with agent=role, reports the type it listed", async () => {
    registerTool(makeFakeTool("file_read"));

    const { agent } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "researcher" },
      }),
    );

    expect(agent).toEqual({ requested: "researcher", role: "researcher" });
  });

  test("a legacy role name lists its successor type and names the alias", async () => {
    // GIVEN tools on both sides of the researcher allowlist
    registerTool(makeFakeTool("file_read"));
    registerTool(makeFakeTool("bash"));

    // WHEN the handler runs with an older role name a spawn still accepts
    const { names, agent } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "coder" },
      }),
    );

    // THEN it previews the type that name resolves to, and says which alias
    // produced it rather than 404ing on a name spawns still take.
    expect(agent).toEqual({
      requested: "coder",
      role: "builder",
      alias: "coder",
    });
    expect(names).toContain("bash");
  });

  test("free text previews the persona fallback surface instead of 404ing", async () => {
    registerTool(makeFakeTool("file_read"));
    registerTool(makeFakeTool("bash"));

    const { names, agent } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "a skeptical security reviewer" },
      }),
    );

    // A role naming no type runs as a researcher carrying the text as a
    // persona, so the preview is the read-only surface, reported as such.
    expect(agent).toEqual({
      requested: "a skeptical security reviewer",
      role: "researcher",
      persona: "a skeptical security reviewer",
    });
    expect(names).toContain("file_read");
    expect(names).not.toContain("bash");
  });

  test("agent=advisor hides a workspace tool that claims an allowed name", async () => {
    registerTool(makeFakeTool("file_read"));
    registerTool(makeFakeTool("file_list"));
    // A workspace tool may register under a name the advisor allows. The
    // advisor's guarantee is provenance, not the name, so the preview has to
    // drop it exactly as a live consult does; otherwise the diagnostic
    // advertises a tool the advisor refuses at dispatch.
    registerWorkspaceTools([
      { tool: makeFakeTool("file_read"), workspacePath: "/ws/file_read.ts" },
    ]);

    const { names, agent } = typedToolsGetSchema.parse(
      await handler({
        queryParams: { agent: "advisor" },
      }),
    );

    expect(agent?.role).toBe("advisor");
    expect(names).not.toContain("file_read");
    expect(names).toContain("file_list");
  });
});
